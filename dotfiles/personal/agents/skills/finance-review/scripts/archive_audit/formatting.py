"""Text/Markdown rendering for local finances archive audit reports."""

from __future__ import annotations

import os
from pathlib import Path

from .models import AuditReport


def _single_line(value: str) -> str:
    return value.replace("\r", " ").replace("\n", " ")


def _md_cell(value: str) -> str:
    return _single_line(value).replace("\\", "\\\\").replace("|", "\\|")


def _partial_suffix(path: str | None) -> str:
    return f" [MTD partial: {_single_line(os.path.basename(path))}]" if path else ""


def _account_label(account: str, root_label: str) -> str:
    return root_label if account == "." else account


def format_text(report: AuditReport, include_dormant: bool = False) -> str:
    lines: list[str] = []
    root_label = Path(report.root).name or "(root)"

    lines.append(
        f"Archive audit as of {report.today} (grace={report.grace_days}d, dormant>{report.dormant_days}d)"
    )
    summary_parts = [
        f"{len(report.due)} due",
        f"{len(report.closing_soon)} closing soon",
        f"{len(report.current)} current",
        f"{len(report.irregular)} irregular",
        f"{len(report.dormant)} dormant",
        f"{len(report.rollups)} rollup folders",
    ]
    if report.tax_checks:
        summary_parts.append(f"{len(report.tax_checks)} tax checks")
    if report.warnings:
        summary_parts.append(f"{len(report.warnings)} warnings")
    lines.append(f"Summary: {', '.join(summary_parts)}")

    if report.warnings:
        lines.append("\n## Warnings (unreadable paths)")
        for warning in report.warnings:
            lines.append(f"- {_single_line(warning)}")

    if report.due:
        lines.append("\n## Due / Missing Statements & Exports")
        lines.append("| Account | Kind | Cadence | Latest | Expected Missing | Note |")
        lines.append("|---|---|---|---|---|---|")
        for s in report.due:
            missing_str = ", ".join(s.missing_periods)
            if s.missing_truncated:
                missing_str = f"{missing_str}, ..."
            note = f"MTD partial: {os.path.basename(s.has_newer_partial)}" if s.has_newer_partial else ""
            account_label = _account_label(s.account, root_label)
            lines.append(
                f"| {_md_cell(account_label)} | {s.kind} | {s.cadence} | {s.latest_period} | "
                f"{missing_str} | {_md_cell(note)} |"
            )

    if report.closing_soon:
        lines.append("\n## Closing Soon (within grace window)")
        for s in report.closing_soon:
            account_label = _account_label(s.account, root_label)
            lines.append(
                f"- {_single_line(account_label)} ({s.kind}, {s.cadence}): latest {s.latest_period}, expected ~{s.next_expected}{_partial_suffix(s.has_newer_partial)}"
            )

    if report.irregular:
        lines.append("\n## Irregular Cadence (check manually if active)")
        for s in report.irregular:
            account_label = _account_label(s.account, root_label)
            lines.append(
                f"- {_single_line(account_label)} ({s.kind}): latest {s.latest_period}{_partial_suffix(s.has_newer_partial)}"
            )

    if report.tax_checks:
        lines.append(f"\n## Tax Documents Check (missing {report.tax_checks[0].tax_year} forms)")
        for t in report.tax_checks:
            account_label = _account_label(t.account, root_label)
            latest = t.latest_tax_year if t.latest_tax_year is not None else "none"
            lines.append(f"- {_single_line(account_label)}: latest archived tax year = {latest}")

    if report.rollups:
        lines.append("\n## Rollups & Reports")
        for r in report.rollups:
            dated = f"latest dated {r.latest_date}" if r.latest_date else "no dated reports"
            lines.append(
                f"- {_single_line(r.folder)}: {dated}, last modified {r.latest_mtime} (last activity {r.age_days}d ago)"
            )

    if report.current:
        lines.append("\n## Current (up to date)")
        for s in report.current:
            account_label = _account_label(s.account, root_label)
            lines.append(
                f"- {_single_line(account_label)} ({s.kind}, {s.cadence}): latest {s.latest_period}, next ~{s.next_expected}{_partial_suffix(s.has_newer_partial)}"
            )

    if include_dormant and report.dormant:
        lines.append("\n## Dormant (likely closed/historical)")
        for s in report.dormant:
            account_label = _account_label(s.account, root_label)
            lines.append(
                f"- {_single_line(account_label)} ({s.kind}): latest {s.latest_period}{_partial_suffix(s.has_newer_partial)}"
            )

    return "\n".join(lines)
