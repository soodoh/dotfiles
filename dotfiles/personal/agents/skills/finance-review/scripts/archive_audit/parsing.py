"""Statement and export filename date parsing and classification."""

from __future__ import annotations

import calendar
import datetime as dt
import os
import re

from .models import ParsedFileDate

COLLECTED_RE = re.compile(r"Collected[-_]\d{4}-\d{2}-\d{2}(?:UTC)?", re.IGNORECASE)
FULL_DATE_RE = re.compile(r"(?<!\d)(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?!\d)")
YEAR_MONTH_RE = re.compile(r"(?<!\d)(20\d{2})-(0[1-9]|1[0-2])(?!\d|-\d)")
YEAR_RE = re.compile(r"(?<!\d)(20\d{2})(?!\d)")
DATE_RANGE_RE = re.compile(
    r"(?<!\d)(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[_\-\s]+to[_\-\s]+"
    r"(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?!\d)",
    re.IGNORECASE,
)
YEAR_MONTH_RANGE_RE = re.compile(
    r"(?<!\d)(20\d{2})-(0[1-9]|1[0-2])[_\-\s]+to[_\-\s]+(20\d{2})-(0[1-9]|1[0-2])(?!\d|-\d)",
    re.IGNORECASE,
)
PARTIAL_RE = re.compile(
    r"(?:^|[_\-\s])(?:mtd|month[_\-\s]?to[_\-\s]?date)(?:$|[_\-\s.])",
    re.IGNORECASE,
)
REQUESTED_EXPORT_RE = re.compile(
    r"(?:^|[_\-\s])requested(?:$|[_\-\s.])",
    re.IGNORECASE,
)
COLLECTED_TAG_RE = re.compile(
    r"(?:^|[_\-\s])collected(?:$|[_\-\s.])",
    re.IGNORECASE,
)

MAX_PERIODIC_EXPORT_SPAN_DAYS = 100
MAX_PERIODIC_EXPORT_MONTH_SPAN = 2


def month_end(year: int, month: int) -> dt.date:
    return dt.date(year, month, calendar.monthrange(year, month)[1])


def extract_valid_dates(text: str) -> list[dt.date]:
    dates: list[dt.date] = []
    for y_s, m_s, d_s in FULL_DATE_RE.findall(text):
        try:
            dates.append(dt.date(int(y_s), int(m_s), int(d_s)))
        except ValueError:
            continue
    return dates


def parse_filename_date(rel_path: str) -> ParsedFileDate | None:
    """Extract period end date and precision from a filename.

    Strips `Collected-YYYY-MM-DD[UTC]` metadata timestamps before matching so
    collection dates are never mistaken for statement period dates. When a range
    like `2026-09-10_to_2026-10-18` appears, uses the later (end) date.
    """
    name = os.path.basename(rel_path)
    cleaned = COLLECTED_RE.sub(" ", name)
    is_partial = bool(PARTIAL_RE.search(cleaned))

    dates = extract_valid_dates(cleaned)
    if dates:
        return ParsedFileDate(
            period_end=max(dates),
            precision="day",
            is_partial=is_partial,
            rel_path=rel_path,
        )

    ym_matches = YEAR_MONTH_RE.findall(cleaned)
    if ym_matches:
        dates = [month_end(int(y_s), int(m_s)) for y_s, m_s in ym_matches]
        return ParsedFileDate(
            period_end=max(dates),
            precision="month",
            is_partial=is_partial,
            rel_path=rel_path,
        )

    return None


def is_adhoc_export(filename: str) -> bool:
    """Return True for cumulative/ad-hoc exports rather than periodic monthly/quarterly exports."""
    cleaned = COLLECTED_RE.sub(" ", filename)
    if REQUESTED_EXPORT_RE.search(cleaned):
        return True
    has_date_range = False
    for match in DATE_RANGE_RE.finditer(cleaned):
        try:
            start = dt.date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
            end = dt.date(int(match.group(4)), int(match.group(5)), int(match.group(6)))
        except ValueError:
            continue
        has_date_range = True
        if abs((end - start).days) > MAX_PERIODIC_EXPORT_SPAN_DAYS:
            return True
    for match in YEAR_MONTH_RANGE_RE.finditer(DATE_RANGE_RE.sub(" ", cleaned)):
        start_months = int(match.group(1)) * 12 + int(match.group(2))
        end_months = int(match.group(3)) * 12 + int(match.group(4))
        if abs(end_months - start_months) > MAX_PERIODIC_EXPORT_MONTH_SPAN:
            return True
    # A bare `_Collected` tag on a full-date snapshot (e.g. `2026-10-19_..._Collected.csv`)
    # or undated file marks a point-in-time ad-hoc export; a single-month `YYYY-MM_...` or
    # short period-range export carrying `_Collected` stays periodic.
    return bool(
        COLLECTED_TAG_RE.search(cleaned)
        and not has_date_range
        and (FULL_DATE_RE.search(cleaned) or not YEAR_MONTH_RE.search(cleaned))
    )
