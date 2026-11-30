"""Tax filename parsing, activity hierarchy indexing, and tax-document auditors."""

from __future__ import annotations

import datetime as dt
import os
import re
from dataclasses import dataclass
from pathlib import Path

from .fs import (
    ErrorTracker,
    WarningRecorder,
    has_any_file_or_error,
    is_dir_entry,
    is_regular_file,
)
from .models import LayoutMode, RollupAudit, SeriesAudit, TaxCheck
from .parsing import COLLECTED_RE, FULL_DATE_RE, YEAR_MONTH_RE, YEAR_RE, extract_valid_dates

TAX_SEASON_MONTHS = frozenset({1, 2, 3, 4, 5})

ACCOUNT_TOKEN_RE = re.compile(
    r"(?:^|[_\-\s])(?:(?:acct|account|ending)[_\-#\s]*\d+|x{2,4}\d{4})(?=$|[_\-\s.])",
    re.IGNORECASE,
)
HYPHENATED_NUMERIC_RE = re.compile(r"(?<!\d)\d+(?:-\d+){2,}(?!\d)")
_TAX_FORM_ISSUER_RE = re.compile(
    r"^20\d{2}(?:-\d{2}(?:-\d{2})?)?_([^\W\d_](?:[^\W\d_-]|-(?=[^\W\d_]))*)_([^_]+)_(.+)\.[^.]+$"
)
_PROPERTY_TAX_FORM_RE = re.compile(r"(?<![A-Za-z0-9])(?:Form[-_]?)?109[89](?!\d)", re.IGNORECASE)
_IGNORED_TAX_SOURCES = {"irs-transcript"}


def _tax_year_from_date(year: int, month: int) -> int:
    # Jan-May issue dates on annual tax forms almost always cover the prior tax year.
    return year - 1 if month <= 5 else year


def parse_tax_years(filename: str, max_year: int | None = None) -> set[int]:
    """Extract candidate tax years from a top-level tax document filename.

    Strips `Collected-YYYY-MM-DD[UTC]` timestamps and prefers standalone 4-digit
    years over full ISO (`YYYY-MM-DD`) or year-month (`YYYY-MM`) issue dates
    (so e.g. `2026-01-20_1099-INT_2025.pdf` or `2026-02_1099-INT_2025.pdf`
    resolves to tax year 2025 rather than issue year 2026). When only a full
    date or year-month appears, Jan-May dates map to `year - 1` (issue dates for
    the prior tax year). When `max_year` is provided, out-of-range future `20xx`
    tokens (such as last-4 account suffixes like `Acct-2055`) are ignored.
    """
    cleaned = COLLECTED_RE.sub(" ", filename)
    without_dates = ACCOUNT_TOKEN_RE.sub(
        " ",
        HYPHENATED_NUMERIC_RE.sub(" ", YEAR_MONTH_RE.sub(" ", FULL_DATE_RE.sub(" ", cleaned))),
    )
    standalone_years = {
        y for y in (int(raw) for raw in YEAR_RE.findall(without_dates)) if max_year is None or y <= max_year
    }
    if standalone_years:
        return standalone_years
    full_date_years = {
        y
        for y in (_tax_year_from_date(d.year, d.month) for d in extract_valid_dates(cleaned))
        if max_year is None or y <= max_year
    }
    if full_date_years:
        return full_date_years
    return {
        y
        for y in (_tax_year_from_date(int(y_s), int(m_s)) for y_s, m_s in YEAR_MONTH_RE.findall(cleaned))
        if max_year is None or y <= max_year
    }


def parse_tax_form_issuer(
    filename: str,
    *,
    require_property_form: bool = False,
) -> tuple[str, str] | None:
    """Extract `(person, source)` from a structured `<Taxes>/<year>` form filename."""
    match = _TAX_FORM_ISSUER_RE.match(filename)
    if not match:
        return None
    person, source, doc_type = match.group(1), match.group(2), match.group(3)
    if require_property_form and not _PROPERTY_TAX_FORM_RE.search(doc_type):
        return None
    if source.casefold() in _IGNORED_TAX_SOURCES:
        return None
    return person, source


@dataclass(frozen=True)
class ActivityIndex:
    active_accounts: set[str]
    active_ancestors: set[str]
    active_institution_parents: set[str]
    dormant_accounts: set[str]
    dormant_only_ancestors: set[str]


def _parse_year_dir_name(name: str) -> int | None:
    if len(name) == 4 and name.isascii() and name.isdigit():
        return int(name)
    return None


def _ancestor_prefixes(account: str) -> set[str]:
    prefixes: set[str] = set()
    parts = account.split("/")
    for idx in range(1, len(parts)):
        prefixes.add("/".join(parts[:idx]))
    return prefixes


def build_activity_index(
    series_results: list[SeriesAudit],
    rollups: list[RollupAudit],
    indexed_roots: set[str],
    *,
    root_is_indexed: bool = False,
    layout: LayoutMode = "auto",
) -> ActivityIndex:
    active_accounts: set[str] = set()
    active_ancestors: set[str] = set()
    raw_series_parents: set[str] = set()
    nested_roots: set[str] = set()
    direct_statement_roots: set[str] = set()
    direct_export_only_roots: set[str] = set()
    dormant_accounts: set[str] = set()
    all_dormant_ancestors: set[str] = set()

    def _record_depth(path: str) -> None:
        parts = path.split("/")
        if len(parts) >= 3:
            nested_roots.add(parts[0])

    for s in series_results:
        _record_depth(s.account)
        if s.status == "dormant":
            dormant_accounts.add(s.account)
            all_dormant_ancestors.update(_ancestor_prefixes(s.account))
        else:
            parts = s.account.split("/")
            if len(parts) == 2:
                if s.kind == "Statements":
                    direct_statement_roots.add(parts[0])
                else:
                    direct_export_only_roots.add(parts[0])
            active_accounts.add(s.account)
            active_ancestors.update(_ancestor_prefixes(s.account))
            if "/" in s.account:
                raw_series_parents.add(s.account.rsplit("/", 1)[0])

    for r in rollups:
        _record_depth(r.folder)
        active_accounts.add(r.folder)
        active_ancestors.update(_ancestor_prefixes(r.folder))

    if layout == "single":
        person_roots: set[str] = set()
    elif layout == "multi":
        person_roots = {parent.split("/", 1)[0] for parent in raw_series_parents}
    else:
        # Auto mode: a root-level `_Index/` signals a legacy single-person archive where
        # top-level folders are institutions. Otherwise, infer person roots from nested
        # subtrees (excluding 2-level direct-statement institutions), legacy per-person
        # `_Index/` folders, and 2-level-only export roots when other person roots already
        # establish a multi-person archive.
        person_roots = set()
        if not root_is_indexed:
            person_roots.update(indexed_roots)
            person_roots.update(nested_roots - direct_statement_roots)
            if person_roots:
                person_roots.update(direct_export_only_roots - direct_statement_roots)

    return ActivityIndex(
        active_accounts=active_accounts,
        active_ancestors=active_ancestors,
        active_institution_parents=raw_series_parents - person_roots,
        dormant_accounts=dormant_accounts - active_accounts,
        dormant_only_ancestors=all_dormant_ancestors - active_ancestors - active_accounts,
    )


def _scan_tax_doc_dir(
    current: Path,
    target_year: int,
    on_error: WarningRecorder | None = None,
) -> tuple[set[int], bool] | None:
    if not is_dir_entry(current, on_error=on_error):
        return None
    try:
        children = sorted(current.iterdir())
    except OSError as exc:
        if on_error is not None:
            on_error(current, exc)
        return None

    years_present: set[int] = set()
    target_year_unreadable = False
    for child in children:
        if child.name.startswith("."):
            continue
        child_errors = ErrorTracker(on_error)
        year_val = _parse_year_dir_name(child.name)
        if year_val is not None and is_dir_entry(child, on_error=child_errors):
            if 2000 <= year_val <= target_year:
                found, had_error = has_any_file_or_error(child, on_error=on_error)
                if found:
                    years_present.add(year_val)
                elif had_error and year_val == target_year:
                    target_year_unreadable = True
        elif child_errors.had_error:
            if year_val == target_year:
                target_year_unreadable = True
        elif is_regular_file(child, on_error=child_errors):
            years_present.update(parse_tax_years(child.name, max_year=target_year))
        elif child_errors.had_error and target_year in parse_tax_years(
            child.name, max_year=target_year
        ):
            target_year_unreadable = True

    return years_present, target_year_unreadable


def audit_tax_docs(
    tax_doc_dirs: list[Path],
    root: Path,
    today: dt.date,
    activity: ActivityIndex,
    on_error: WarningRecorder | None = None,
) -> list[TaxCheck]:
    if today.month not in TAX_SEASON_MONTHS:
        return []

    target_year = today.year - 1
    checks: list[TaxCheck] = []

    for current in sorted(tax_doc_dirs):
        account = current.parent.relative_to(root).as_posix()
        if account in activity.dormant_accounts or account in activity.dormant_only_ancestors:
            continue
        # Check accounts that are active themselves, are an ancestor of active
        # accounts/rollups (e.g., person-level or employer tax folders), or are
        # sibling sub-accounts under an active institution (e.g., Roth IRA under
        # a brokerage that uses Combined Accounts/Statements).
        parent = account.rsplit("/", 1)[0] if "/" in account else ""
        is_direct_active = (
            account in activity.active_accounts
            or account in activity.active_ancestors
            or (account == "." and bool(activity.active_accounts))
        )
        is_sibling_active = parent != "" and parent in activity.active_institution_parents
        if not is_direct_active and not is_sibling_active:
            continue

        scanned = _scan_tax_doc_dir(current, target_year, on_error=on_error)
        if scanned is None:
            continue
        years_present, target_year_unreadable = scanned

        latest_year = max(years_present) if years_present else None
        if target_year not in years_present and not target_year_unreadable:
            # Skip sibling accounts whose tax folder has been idle for >= 3 years.
            if latest_year is not None and (target_year - latest_year) >= 3 and not is_direct_active:
                continue
            checks.append(TaxCheck(account=account, tax_year=target_year, latest_tax_year=latest_year))

    return sorted(checks, key=lambda t: t.account)


@dataclass(frozen=True)
class _YearIssuerScan:
    issuers: dict[tuple[str, str, str], tuple[str, str]]
    unreadable_subdirs: frozenset[str] = frozenset()
    year_unreadable: bool = False


def _scan_taxes_year_issuers(
    year_dir: Path,
    on_error: WarningRecorder | None = None,
) -> _YearIssuerScan:
    """Scan `<year>/Forms` and `<year>/Property` for structured tax-form issuers.

    Grouping by `(subdir, person, source)` (rather than exact doc type)
    intentionally avoids false positives across `_Corrected`, `_Final`, or
    consolidated renames while keeping `Forms/` and `Property/` separate for
    institutions that issue both.
    """
    year_errors = ErrorTracker(on_error)
    if not is_dir_entry(year_dir, on_error=year_errors):
        return _YearIssuerScan(issuers={}, year_unreadable=year_errors.had_error)

    try:
        with os.scandir(year_dir):
            pass
        os.stat(os.path.join(year_dir, "."))
    except OSError as exc:
        if on_error is not None:
            on_error(year_dir, exc)
        return _YearIssuerScan(issuers={}, year_unreadable=True)

    issuers: dict[tuple[str, str, str], tuple[str, str]] = {}
    unreadable_subdirs: set[str] = set()
    for subdir_name, require_property_form in (("Forms", False), ("Property", True)):
        subdir = year_dir / subdir_name
        subdir_errors = ErrorTracker(on_error)
        if not is_dir_entry(subdir, on_error=subdir_errors):
            if subdir_errors.had_error:
                unreadable_subdirs.add(subdir_name)
            continue
        try:
            entries = sorted(subdir.iterdir())
        except OSError as exc:
            if on_error is not None:
                on_error(subdir, exc)
            unreadable_subdirs.add(subdir_name)
            continue
        for entry in entries:
            if entry.name.startswith("."):
                continue
            if not is_regular_file(entry, on_error=subdir_errors):
                if subdir_errors.had_error:
                    unreadable_subdirs.add(subdir_name)
                continue
            parsed_issuer = parse_tax_form_issuer(
                entry.name, require_property_form=require_property_form
            )
            if parsed_issuer is None:
                continue
            person, source = parsed_issuer
            key = (subdir_name, person.casefold(), source.casefold())
            issuers.setdefault(key, (person, source))
    return _YearIssuerScan(issuers=issuers, unreadable_subdirs=frozenset(unreadable_subdirs))


def _diff_structured_issuers(
    taxes_label: str,
    target_year: int,
    prev_year: int,
    target_scan: _YearIssuerScan,
    prev_scan: _YearIssuerScan,
) -> list[TaxCheck]:
    if target_scan.year_unreadable:
        return []
    prev_forms_pairs = {
        (person_key, source_key)
        for subdir_name, person_key, source_key in prev_scan.issuers
        if subdir_name == "Forms"
    }
    checks: list[TaxCheck] = []
    for key in prev_scan.issuers.keys() - target_scan.issuers.keys():
        subdir_name, person_key, source_key = key
        if subdir_name in target_scan.unreadable_subdirs:
            continue
        person, source = prev_scan.issuers[key]
        if subdir_name == "Property" and (person_key, source_key) in prev_forms_pairs:
            account = f"{taxes_label}/{person}/{source} (Property)"
        else:
            account = f"{taxes_label}/{person}/{source}"
        checks.append(TaxCheck(account=account, tax_year=target_year, latest_tax_year=prev_year))
    return sorted(checks, key=lambda t: t.account)


def _audit_unstructured_taxes_root(
    taxes_root: Path,
    taxes_label: str,
    target_year: int,
    on_error: WarningRecorder | None = None,
) -> list[TaxCheck]:
    target_dir = taxes_root / str(target_year)
    if is_dir_entry(target_dir, on_error=on_error):
        found, had_error = has_any_file_or_error(target_dir, on_error=on_error)
        if found or had_error:
            return []

    try:
        children = sorted(taxes_root.iterdir())
    except OSError as exc:
        if on_error is not None:
            on_error(taxes_root, exc)
        return []

    prior_years: list[int] = []
    unreadable_prior_years: list[int] = []
    for child in children:
        year_val = _parse_year_dir_name(child.name)
        if year_val is None or not (2000 <= year_val < target_year):
            continue
        dir_errors = ErrorTracker(on_error)
        if not is_dir_entry(child, on_error=dir_errors):
            if dir_errors.had_error:
                unreadable_prior_years.append(year_val)
            continue
        found, had_error = has_any_file_or_error(child, on_error=on_error)
        if found:
            prior_years.append(year_val)
        elif had_error:
            unreadable_prior_years.append(year_val)

    if not prior_years:
        return []
    latest_prior_year = max(prior_years)
    if any(year > latest_prior_year for year in unreadable_prior_years):
        return []
    return [TaxCheck(account=taxes_label, tax_year=target_year, latest_tax_year=latest_prior_year)]


def audit_taxes_root(
    taxes_root: Path,
    today: dt.date,
    *,
    taxes_label: str | None = None,
    on_error: WarningRecorder | None = None,
) -> list[TaxCheck]:
    """During Jan-May, compare prior-year issuers in a dedicated Taxes/ tree against target_year."""
    if today.month not in TAX_SEASON_MONTHS:
        return []
    if not is_dir_entry(taxes_root, allow_symlink=True, on_error=on_error):
        return []

    label = taxes_label or taxes_root.name or "Taxes"
    target_year = today.year - 1
    prev_year = target_year - 1
    target_scan = _scan_taxes_year_issuers(taxes_root / str(target_year), on_error=on_error)
    prev_scan = _scan_taxes_year_issuers(taxes_root / str(prev_year), on_error=on_error)

    if prev_scan.issuers:
        return _diff_structured_issuers(label, target_year, prev_year, target_scan, prev_scan)

    # Fallback when prev_year has no structured Forms/ issuers: check whether target_year has any files.
    if prev_scan.year_unreadable or prev_scan.unreadable_subdirs:
        return []
    if target_scan.year_unreadable or target_scan.unreadable_subdirs:
        return []
    return _audit_unstructured_taxes_root(taxes_root, label, target_year, on_error=on_error)
