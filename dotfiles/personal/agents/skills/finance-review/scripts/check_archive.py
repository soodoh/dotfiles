"""Read-only freshness audit CLI for a local finances archive directory.

Scans statement/export series, tax document folders, and rolling report folders
against a reference date, infers statement cadence and closing day from recent
filenames, and reports what appears overdue, closing soon, current, or dormant.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from dataclasses import asdict
from pathlib import Path

from archive_audit import format_text, run_audit

MAX_CLI_DAYS = 36500

__all__ = [
    "format_text",
    "main",
    "parse_args",
    "run_audit",
]


def _parse_iso_date(value: str) -> dt.date:
    try:
        return dt.date.fromisoformat(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid ISO date '{value}' (expected YYYY-MM-DD)") from exc


def _parse_non_negative_int(value: str) -> int:
    try:
        parsed = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid integer value: '{value}'") from exc
    if parsed < 0 or parsed > MAX_CLI_DAYS:
        raise argparse.ArgumentTypeError(f"must be between 0 and {MAX_CLI_DAYS} (got {parsed})")
    return parsed


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Audit local finances archive freshness.")
    parser.add_argument(
        "--root",
        default="~/Nextcloud/Documents/Shared/Finances",
        help="Path to finances archive root.",
    )
    parser.add_argument(
        "--taxes-root",
        default=None,
        help="Optional path to dedicated taxes archive root (checked Jan-May for prior-year forms).",
    )
    parser.add_argument(
        "--today",
        type=_parse_iso_date,
        default=None,
        help="Reference date YYYY-MM-DD (default: local today).",
    )
    parser.add_argument(
        "--grace-days",
        type=_parse_non_negative_int,
        default=3,
        help="Days after expected close before flagging as due (default: 3).",
    )
    parser.add_argument(
        "--dormant-days",
        type=_parse_non_negative_int,
        default=240,
        help="Days since latest statement before classifying as dormant (default: 240).",
    )
    parser.add_argument(
        "--layout",
        choices=("auto", "multi", "single"),
        default="auto",
        help=(
            "Archive hierarchy: multi (<Person>/<Institution>/<Account>), "
            "single (<Institution>/<Account>), or auto (default; pass multi/single "
            "explicitly for archives without legacy _Index/ folders)."
        ),
    )
    parser.add_argument(
        "--include-dormant",
        action="store_true",
        help="Include dormant/historical folders in text output.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Output machine-readable JSON.",
    )
    return parser.parse_args(argv)


def _resolve_dir_arg(raw: str, label: str) -> Path | None:
    if not raw.strip():
        print(f"error: {label} path must not be empty", file=sys.stderr)
        return None
    path = Path(os.path.expanduser(raw))
    try:
        with os.scandir(path):
            pass
        os.stat(os.path.join(path, "."))
    except FileNotFoundError:
        print(f"error: {label} does not exist: {path}", file=sys.stderr)
        return None
    except NotADirectoryError:
        print(f"error: {label} is not a directory: {path}", file=sys.stderr)
        return None
    except OSError as exc:
        detail = exc.strerror or str(exc)
        print(f"error: {label} is not readable: {path} ({detail})", file=sys.stderr)
        return None
    return path


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    root = _resolve_dir_arg(args.root, "archive root")
    if root is None:
        return 2

    taxes_root: Path | None = None
    if args.taxes_root is not None:
        taxes_root = _resolve_dir_arg(args.taxes_root, "taxes root")
        if taxes_root is None:
            return 2

    today = args.today if args.today is not None else dt.date.today()
    report = run_audit(
        root,
        today,
        grace_days=args.grace_days,
        dormant_days=args.dormant_days,
        taxes_root=taxes_root,
        layout=args.layout,
    )
    if args.json:
        print(json.dumps(asdict(report), indent=2))
    else:
        print(format_text(report, include_dormant=args.include_dormant))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
