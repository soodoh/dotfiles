"""Series, rollup, and top-level orchestration for the finances archive audit."""

from __future__ import annotations

import datetime as dt
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from .cadence import advance_period, compute_missing_periods, infer_cadence
from .fs import (
    WarningRecorder,
    is_dir_entry,
    iter_files,
    make_walk_error_handler,
    make_warning_recorder,
    stat_regular_file,
    visible_subdirs,
    walk_visible_paths,
)
from .models import AuditReport, LayoutMode, ParsedFileDate, RollupAudit, SeriesAudit
from .parsing import is_adhoc_export, parse_filename_date
from .tax import audit_tax_docs, audit_taxes_root, build_activity_index

ROLLUP_EXTENSIONS = {".csv", ".json"}
NON_ROLLUP_CONTAINERS = {
    "Statements",
    "Exports",
    "Tax Documents",
    "Notices",
    "Notices and Letters",
    "General Notices",
    "IRA Notices",
    "Billing",
    "Spending Reports",
    "Annual Summaries",
    "Year-End Investment Reports",
    "Account Records",
    "Activity Reports",
    "Agreements",
    "Loan Agreements",
    "Plan Documents",
    "Policy Documents",
    "Trade Confirmations",
    "Trade Reports",
    "Conversion Confirmations",
}


def _partition_series_files(
    parsed: list[ParsedFileDate],
) -> tuple[list[ParsedFileDate], ParsedFileDate | None]:
    """Split parsed series files into sorted distinct completed periods and latest relevant partial."""
    completed_by_date: dict[dt.date, ParsedFileDate] = {}
    partials: list[ParsedFileDate] = []
    for item in parsed:
        if item.is_partial:
            partials.append(item)
            continue
        # Keep the first sorted path for deterministic output when e.g. .pdf + .txt
        # share a date (preferring day precision over month precision).
        existing = completed_by_date.get(item.period_end)
        if existing is None or (existing.precision == "month" and item.precision == "day"):
            completed_by_date[item.period_end] = item

    if not completed_by_date:
        latest_partial = (
            max(partials, key=lambda p: (p.period_end, p.rel_path)) if partials else None
        )
        return [], latest_partial

    distinct_completed = [completed_by_date[d] for d in sorted(completed_by_date)]
    latest = distinct_completed[-1]
    newer_partials = [p for p in partials if p.period_end > latest.period_end]
    latest_newer_partial = (
        max(newer_partials, key=lambda p: (p.period_end, p.rel_path))
        if newer_partials
        else None
    )
    return distinct_completed, latest_newer_partial


def _audit_partial_only_series(
    account: str,
    kind: Literal["Statements", "Exports"],
    parsed: list[ParsedFileDate],
    latest_partial: ParsedFileDate | None,
    today: dt.date,
    dormant_days: int,
) -> SeriesAudit | None:
    if latest_partial is None:
        return None
    if kind == "Exports" and len({p.period_end for p in parsed if p.is_partial}) < 2:
        return None
    status_partial: Literal["dormant", "irregular"] = (
        "dormant" if (today - latest_partial.period_end).days > dormant_days else "irregular"
    )
    return SeriesAudit(
        account=account,
        kind=kind,
        status=status_partial,
        cadence="irregular",
        latest_period=latest_partial.period_end.isoformat(),
        next_expected=None,
        missing_periods=[],
        latest_file=latest_partial.rel_path,
        has_newer_partial=latest_partial.rel_path,
    )


def audit_series_dir(
    series_dir: Path,
    root: Path,
    today: dt.date,
    grace_days: int,
    dormant_days: int,
    on_error: WarningRecorder | None = None,
) -> SeriesAudit | None:
    rel_files = iter_files(series_dir, root, on_error=on_error)
    if not rel_files:
        return None

    kind: Literal["Statements", "Exports"] = (
        "Exports" if series_dir.name == "Exports" else "Statements"
    )
    if kind == "Exports":
        # Only treat an Exports/ folder (when no Statements/ exists) as a recurring
        # periodic statement series if it has periodic non-cumulative files.
        rel_files = [f for f in rel_files if not is_adhoc_export(os.path.basename(f))]
        if not rel_files:
            return None

    parsed = [p for f in rel_files if (p := parse_filename_date(f)) is not None]
    if not parsed:
        return None

    distinct_completed, latest_partial = _partition_series_files(parsed)
    account = series_dir.parent.relative_to(root).as_posix()
    if not distinct_completed:
        return _audit_partial_only_series(
            account, kind, parsed, latest_partial, today, dormant_days
        )

    if kind == "Exports" and len({p.period_end for p in parsed}) < 2:
        return None

    newer_partial_path = latest_partial.rel_path if latest_partial is not None else None
    latest = distinct_completed[-1]
    cadence, close_day = infer_cadence(distinct_completed)

    latest_activity = latest_partial.period_end if latest_partial is not None else latest.period_end
    is_dormant = (today - latest_activity).days > dormant_days
    if is_dormant or cadence == "irregular":
        inactive_status: Literal["dormant", "irregular"] = "dormant" if is_dormant else "irregular"
        return SeriesAudit(
            account=account,
            kind=kind,
            status=inactive_status,
            cadence=cadence,
            latest_period=latest.period_end.isoformat(),
            next_expected=None,
            missing_periods=[],
            latest_file=latest.rel_path,
            has_newer_partial=newer_partial_path,
        )

    next_due = advance_period(latest.period_end, cadence, close_day)
    missing, missing_truncated = compute_missing_periods(
        next_due, cadence, close_day, today, grace_days
    )
    status: Literal["due", "closing_soon", "current"] = (
        "due" if missing else ("closing_soon" if next_due <= today else "current")
    )

    return SeriesAudit(
        account=account,
        kind=kind,
        status=status,
        cadence=cadence,
        latest_period=latest.period_end.isoformat(),
        next_expected=next_due.isoformat(),
        missing_periods=missing,
        latest_file=latest.rel_path,
        has_newer_partial=newer_partial_path,
        missing_truncated=missing_truncated,
    )


def _audit_rollup_candidates(
    folder: Path,
    root: Path,
    candidate_files: list[Path],
    today: dt.date,
    dormant_days: int,
    on_error: WarningRecorder | None = None,
) -> RollupAudit | None:
    if not candidate_files:
        return None

    readable_files: list[tuple[Path, dt.date]] = []
    for f in candidate_files:
        st = stat_regular_file(f, on_error=on_error)
        if st is None:
            continue
        try:
            mtime_date = dt.date.fromtimestamp(st.st_mtime)
        except (OSError, OverflowError, ValueError):
            continue
        readable_files.append((f, mtime_date))

    if not readable_files:
        return None

    dated_items = [
        p
        for f, _ in readable_files
        if (p := parse_filename_date(f.relative_to(root).as_posix())) is not None
    ]
    latest_dated = (
        max(dated_items, key=lambda p: (p.period_end, p.rel_path)) if dated_items else None
    )
    latest_mtime_dt = max(mtime_date for _, mtime_date in readable_files)
    latest_activity = max(latest_dated.period_end, latest_mtime_dt) if latest_dated else latest_mtime_dt
    age_days = max(0, (today - latest_activity).days)
    if age_days > dormant_days:
        return None

    return RollupAudit(
        folder=folder.relative_to(root).as_posix(),
        latest_dated_file=latest_dated.rel_path if latest_dated else None,
        latest_date=latest_dated.period_end.isoformat() if latest_dated else None,
        latest_mtime=latest_mtime_dt.isoformat(),
        age_days=age_days,
    )


@dataclass(frozen=True)
class _AuditContext:
    root: Path
    today: dt.date
    grace_days: int
    dormant_days: int
    on_error: WarningRecorder
    excluded_taxes_dir: Path | None = None


def _excluded_taxes_path(root: Path, taxes_root: Path | None) -> Path | None:
    if taxes_root is None:
        return None
    try:
        resolved_root = root.resolve()
        resolved_taxes = taxes_root.resolve()
    except OSError:
        return None
    if resolved_taxes == resolved_root or not resolved_taxes.is_relative_to(resolved_root):
        return None
    return root / resolved_taxes.relative_to(resolved_root)


def _audit_account_series(
    current: Path,
    dirnames: list[str],
    ctx: _AuditContext,
) -> SeriesAudit | None:
    res: SeriesAudit | None = None
    if "Statements" in dirnames:
        res = audit_series_dir(
            current / "Statements",
            ctx.root,
            ctx.today,
            ctx.grace_days,
            ctx.dormant_days,
            on_error=ctx.on_error,
        )
    if "Exports" in dirnames and (res is None or res.status == "dormant"):
        exports_res = audit_series_dir(
            current / "Exports",
            ctx.root,
            ctx.today,
            ctx.grace_days,
            ctx.dormant_days,
            on_error=ctx.on_error,
        )
        if exports_res is not None and (res is None or exports_res.status != "dormant"):
            res = exports_res
    return res


def _collect_rollup(
    current: Path,
    has_reports_dir: bool,
    filenames: list[str],
    ctx: _AuditContext,
) -> RollupAudit | None:
    candidate_files = [
        current / f
        for f in sorted(filenames)
        if not f.startswith(".") and Path(f).suffix.lower() in ROLLUP_EXTENSIONS
    ]
    if has_reports_dir:
        candidate_files.extend(walk_visible_paths(current / "Reports", on_error=ctx.on_error))
    if not candidate_files:
        return None
    return _audit_rollup_candidates(
        current, ctx.root, candidate_files, ctx.today, ctx.dormant_days, on_error=ctx.on_error
    )


@dataclass(frozen=True)
class _ArchiveScan:
    series_results: list[SeriesAudit]
    tax_doc_dirs: list[Path]
    rollups: list[RollupAudit]
    indexed_roots: set[str]
    root_is_indexed: bool


def _scan_archive_tree(ctx: _AuditContext) -> _ArchiveScan:
    series_results: list[SeriesAudit] = []
    tax_doc_dirs: list[Path] = []
    rollups: list[RollupAudit] = []
    series_account_dirs: set[Path] = set()
    indexed_roots: set[str] = set()
    root_is_indexed = False

    for dirpath, dirnames, filenames in os.walk(
        ctx.root, onerror=make_walk_error_handler(ctx.root, ctx.on_error)
    ):
        current = Path(dirpath)
        if "_Index" in dirnames and is_dir_entry(current / "_Index", on_error=ctx.on_error):
            if current == ctx.root:
                root_is_indexed = True
            else:
                rel_parts = current.relative_to(ctx.root).parts
                if len(rel_parts) == 1:
                    indexed_roots.add(rel_parts[0])
        dirnames[:] = visible_subdirs(current, dirnames, on_error=ctx.on_error)
        if (
            ctx.excluded_taxes_dir is not None
            and current == ctx.excluded_taxes_dir.parent
            and ctx.excluded_taxes_dir.name in dirnames
        ):
            dirnames.remove(ctx.excluded_taxes_dir.name)

        res = _audit_account_series(current, dirnames, ctx)
        if res is not None:
            series_results.append(res)
            if current != ctx.root and res.status != "dormant":
                series_account_dirs.add(current)

        if "Tax Documents" in dirnames:
            tax_doc_dirs.append(current / "Tax Documents")

        has_reports_dir = "Reports" in dirnames
        in_series_account = current in series_account_dirs or any(
            parent in series_account_dirs for parent in current.parents
        )
        if current == ctx.root and has_reports_dir:
            reports_dir = current / "Reports"
            root_rollup = _audit_rollup_candidates(
                reports_dir,
                ctx.root,
                list(walk_visible_paths(reports_dir, on_error=ctx.on_error)),
                ctx.today,
                ctx.dormant_days,
                on_error=ctx.on_error,
            )
            if root_rollup is not None:
                rollups.append(root_rollup)
        elif current != ctx.root and not in_series_account:
            rollup = _collect_rollup(current, has_reports_dir, filenames, ctx)
            if rollup is not None:
                rollups.append(rollup)
        if has_reports_dir:
            dirnames.remove("Reports")

        # Prune already-audited and non-rollup subtrees so os.walk visits each folder once.
        dirnames[:] = [d for d in dirnames if d not in NON_ROLLUP_CONTAINERS]

    series_results.sort(key=lambda s: (s.account, s.kind))
    rollups.sort(key=lambda r: r.folder)
    return _ArchiveScan(
        series_results=series_results,
        tax_doc_dirs=tax_doc_dirs,
        rollups=rollups,
        indexed_roots=indexed_roots,
        root_is_indexed=root_is_indexed,
    )


def run_audit(
    root: Path,
    today: dt.date,
    grace_days: int = 3,
    dormant_days: int = 240,
    taxes_root: Path | None = None,
    layout: LayoutMode = "auto",
) -> AuditReport:
    warnings: set[str] = set()
    record_root_error = make_warning_recorder(root, warnings)
    ctx = _AuditContext(
        root=root,
        today=today,
        grace_days=grace_days,
        dormant_days=dormant_days,
        on_error=record_root_error,
        excluded_taxes_dir=_excluded_taxes_path(root, taxes_root),
    )
    scan = _scan_archive_tree(ctx)

    activity = build_activity_index(
        scan.series_results,
        scan.rollups,
        scan.indexed_roots,
        root_is_indexed=scan.root_is_indexed,
        layout=layout,
    )
    tax_checks = audit_tax_docs(scan.tax_doc_dirs, root, today, activity, on_error=record_root_error)
    if taxes_root is not None:
        taxes_label = taxes_root.name or "Taxes"
        record_taxes_error = make_warning_recorder(taxes_root, warnings, prefix=taxes_label)
        tax_checks = sorted(
            tax_checks
            + audit_taxes_root(
                taxes_root, today, taxes_label=taxes_label, on_error=record_taxes_error
            ),
            key=lambda t: t.account,
        )

    return AuditReport(
        today=today.isoformat(),
        root=str(root),
        grace_days=grace_days,
        dormant_days=dormant_days,
        due=[s for s in scan.series_results if s.status == "due"],
        closing_soon=[s for s in scan.series_results if s.status == "closing_soon"],
        irregular=[s for s in scan.series_results if s.status == "irregular"],
        current=[s for s in scan.series_results if s.status == "current"],
        dormant=[s for s in scan.series_results if s.status == "dormant"],
        tax_checks=tax_checks,
        rollups=scan.rollups,
        taxes_root=str(taxes_root) if taxes_root is not None else None,
        warnings=sorted(warnings),
    )
