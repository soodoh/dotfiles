"""Data models for the local finances archive freshness audit."""

from __future__ import annotations

import datetime as dt
from dataclasses import dataclass, field
from typing import Literal

LayoutMode = Literal["auto", "multi", "single"]


@dataclass(frozen=True)
class ParsedFileDate:
    period_end: dt.date
    precision: Literal["day", "month"]
    is_partial: bool
    rel_path: str


@dataclass(frozen=True)
class SeriesAudit:
    account: str
    kind: Literal["Statements", "Exports"]
    status: Literal["due", "closing_soon", "current", "dormant", "irregular"]
    cadence: str  # "monthly-eom" | "monthly-day-NN" | "quarterly" | "irregular"
    latest_period: str
    next_expected: str | None
    missing_periods: list[str]
    latest_file: str
    has_newer_partial: str | None
    missing_truncated: bool = False


@dataclass(frozen=True)
class RollupAudit:
    folder: str
    latest_dated_file: str | None
    latest_date: str | None
    latest_mtime: str
    age_days: int


@dataclass(frozen=True)
class TaxCheck:
    account: str
    tax_year: int
    latest_tax_year: int | None


@dataclass(frozen=True)
class AuditReport:
    today: str
    root: str
    grace_days: int
    dormant_days: int
    due: list[SeriesAudit]
    closing_soon: list[SeriesAudit]
    irregular: list[SeriesAudit]
    current: list[SeriesAudit]
    dormant: list[SeriesAudit]
    tax_checks: list[TaxCheck]
    rollups: list[RollupAudit]
    taxes_root: str | None = None
    warnings: list[str] = field(default_factory=list)
