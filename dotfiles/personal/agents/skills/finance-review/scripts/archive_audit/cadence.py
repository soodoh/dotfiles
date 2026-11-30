"""Statement cadence inference and period stepping math."""

from __future__ import annotations

import calendar
import datetime as dt
import statistics

from .models import ParsedFileDate
from .parsing import month_end

MAX_MISSING_PERIODS = 12


def add_months(year: int, month: int, delta: int) -> tuple[int, int]:
    total = (year * 12 + (month - 1)) + delta
    return total // 12, (total % 12) + 1


def is_month_end(d: dt.date) -> bool:
    return d.day == calendar.monthrange(d.year, d.month)[1]


def _median_close_day(sample: list[ParsedFileDate]) -> int:
    days = [item.period_end.day for item in sample]
    if max(days) - min(days) > 15:
        # Handle cycles straddling month boundaries (e.g., 30/31 vs 1/2).
        wrapped = [d + 31 if d <= 15 else d for d in days]
        median_day = round(statistics.median(wrapped))
        return median_day - 31 if median_day > 31 else median_day
    return round(statistics.median(days))


def infer_cadence(recent: list[ParsedFileDate]) -> tuple[str, int | None]:
    """Infer cadence from sorted distinct completed periods (oldest -> newest).

    Returns `(cadence_label, close_day)` where `close_day` is `None` for
    month-end / irregular series, or an int `1..31` for a fixed closing day.
    """
    tail = recent[-4:]
    sample = tail[-3:]
    all_month_end = all(item.precision == "month" or is_month_end(item.period_end) for item in sample)

    if len(tail) >= 2:
        month_gaps = [
            (b.period_end.year - a.period_end.year) * 12
            + (b.period_end.month - a.period_end.month)
            + (b.period_end.day - a.period_end.day) / 30.0
            for a, b in zip(tail, tail[1:])
        ]
        median_gap = statistics.median(month_gaps)
        if 2.5 <= median_gap <= 3.5:
            return "quarterly", None if all_month_end else _median_close_day(sample)
        if median_gap < 0.5 or median_gap > 1.75:
            return "irregular", None

    # Monthly (or single recent statement assumed monthly)
    if all_month_end:
        return "monthly-eom", None

    median_day = _median_close_day(sample)
    return f"monthly-day-{median_day:02d}", median_day


def _date_for_month(year: int, month: int, close_day: int | None) -> dt.date:
    if close_day is None:
        return month_end(year, month)
    return dt.date(year, month, min(close_day, calendar.monthrange(year, month)[1]))


def advance_period(current: dt.date, cadence: str, close_day: int | None) -> dt.date:
    step_months = 3 if cadence == "quarterly" else 1
    ny, nm = add_months(current.year, current.month, step_months)
    if cadence == "monthly-eom" or close_day is None:
        return month_end(ny, nm)

    candidate = _date_for_month(ny, nm, close_day)
    delta_days = (candidate - current).days
    min_days, max_days = (75, 105) if step_months == 3 else (15, 45)
    if delta_days < min_days:
        ny, nm = add_months(ny, nm, 1)
        return _date_for_month(ny, nm, close_day)
    if delta_days > max_days:
        ny, nm = add_months(ny, nm, -1)
        return _date_for_month(ny, nm, close_day)
    return candidate


def compute_missing_periods(
    next_due: dt.date,
    cadence: str,
    close_day: int | None,
    today: dt.date,
    grace_days: int,
) -> tuple[list[str], bool]:
    cutoff = (
        dt.date.min
        if grace_days >= (today - dt.date.min).days
        else today - dt.timedelta(days=grace_days)
    )
    missing: list[str] = []
    cursor = next_due
    while cursor <= cutoff and len(missing) < MAX_MISSING_PERIODS:
        missing.append(cursor.isoformat())
        cursor = advance_period(cursor, cadence, close_day)
    return missing, cursor <= cutoff
