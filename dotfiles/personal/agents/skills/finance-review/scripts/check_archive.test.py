"""Unit tests for the finance-review archive freshness audit script."""

from __future__ import annotations

import datetime as dt
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import check_archive
from archive_audit.parsing import is_adhoc_export, parse_filename_date
from archive_audit.tax import parse_tax_years


def touch(root: Path, rel_path: str, mtime: dt.date | None = None) -> Path:
    target = root / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("", encoding="utf-8")
    if mtime is not None:
        ts = dt.datetime(mtime.year, mtime.month, mtime.day, 12, 0).astimezone().timestamp()
        os.utime(target, (ts, ts))
    return target


class CheckArchiveTest(unittest.TestCase):
    def test_parses_iso_month_ranges_and_ignores_collected_timestamp(self) -> None:
        collected_mtd = parse_filename_date(
            "Alice/Wallet/Exports/2026-11_Wallet_Month-to-Date_Collected-2026-11-13UTC.csv"
        )
        self.assertIsNotNone(collected_mtd)
        assert collected_mtd is not None
        self.assertEqual(collected_mtd.period_end, dt.date(2026, 11, 30))
        self.assertEqual(collected_mtd.precision, "month")
        self.assertTrue(collected_mtd.is_partial)

        date_range = parse_filename_date(
            "Alice/Bank/Statements/2026-09-10_to_2026-10-18_Statement.pdf"
        )
        self.assertIsNotNone(date_range)
        assert date_range is not None
        self.assertEqual(date_range.period_end, dt.date(2026, 10, 18))
        self.assertEqual(date_range.precision, "day")
        self.assertFalse(date_range.is_partial)

        underscore_collected = parse_filename_date(
            "Alice/Wallet/Exports/2026-10_Wallet_Collected_2026-11-13UTC.csv"
        )
        self.assertIsNotNone(underscore_collected)
        assert underscore_collected is not None
        self.assertEqual(underscore_collected.period_end, dt.date(2026, 10, 31))
        self.assertEqual(underscore_collected.precision, "month")

        # Invalid calendar dates, glued tokens around Collected timestamps, and hyphenated numeric codes
        # must not fall through to spurious YYYY-MM matches.
        self.assertIsNone(parse_filename_date("Alice/Bank/Statements/2026-02-31_Statement.pdf"))
        self.assertIsNone(parse_filename_date("Alice/Bank/Statements/Invoice_2026-02-99123.pdf"))
        self.assertIsNone(parse_filename_date("Alice/Bank/Statements/2026Collected-2026-10-15-01.pdf"))
        self.assertTrue(is_adhoc_export("2026-02-31_to_2026-03-01_Collected.csv"))
        self.assertFalse(is_adhoc_export("2026-01_to_2026-03_Activity.csv"))
        self.assertTrue(is_adhoc_export("2026-01_to_2026-04_Activity.csv"))
        self.assertEqual(parse_tax_years("Form-1099_Ref-2026-02-99123.pdf"), set())
        self.assertEqual(parse_tax_years("2026-02-31_1099-INT.pdf"), set())

    def test_cadence_grace_window_and_missing_periods(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Mid-month closing on the 14th (current on 2026-11-30)
            touch(root, "Alice/BankA/Checking/Statements/2026/2026-09-14_Statement.pdf")
            touch(root, "Alice/BankA/Checking/Statements/2026/2026-10-14_Statement.pdf")
            touch(root, "Alice/BankA/Checking/Statements/2026/2026-11-14_Statement.pdf")

            # Mid-month closing on the 16th, missing Nov 16 (>3d grace on 2026-11-30)
            touch(root, "Alice/BankB/Card/Statements/2026/2026-09-16_Statement.pdf")
            touch(root, "Alice/BankB/Card/Statements/2026/2026-10-16_Statement.pdf")

            # End-of-month closing on Nov 30 (within 3-day grace window on 2026-11-30)
            touch(root, "Alice/CardC/Main/Statements/2026/2026-09_Statement.pdf")
            touch(root, "Alice/CardC/Main/Statements/2026/2026-10_Statement.pdf")

            # Quarterly plan (Q3 present -> Q4 not due yet on 2026-11-30, due on 2027-01-05)
            touch(root, "Alice/Retire/Plan/Statements/2026/2026-03-31_Statement.pdf")
            touch(root, "Alice/Retire/Plan/Statements/2026/2026-06-30_Statement.pdf")
            touch(root, "Alice/Retire/Plan/Statements/2026/2026-09-30_Statement.pdf")

            nov_report = check_archive.run_audit(root, dt.date(2026, 11, 30), grace_days=3)
            self.assertEqual([s.account for s in nov_report.due], ["Alice/BankB/Card"])
            self.assertEqual(nov_report.due[0].missing_periods, ["2026-11-16"])
            self.assertEqual([s.account for s in nov_report.closing_soon], ["Alice/CardC/Main"])
            self.assertEqual(
                {s.account for s in nov_report.current},
                {"Alice/BankA/Checking", "Alice/Retire/Plan"},
            )

            jan_report = check_archive.run_audit(root, dt.date(2027, 1, 5), grace_days=3)
            retire = next(s for s in jan_report.due if s.account == "Alice/Retire/Plan")
            self.assertEqual(retire.cadence, "quarterly")
            self.assertEqual(retire.missing_periods, ["2026-12-31"])

    def test_month_boundary_shifts_and_non_calendar_quarters(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Cycle shifting backward from 1st to Oct 31 must advance to Dec 1, not Nov 1
            touch(root, "Alice/Card1/Main/Statements/2026/2026-09-01_Statement.pdf")
            touch(root, "Alice/Card1/Main/Statements/2026/2026-10-01_Statement.pdf")
            touch(root, "Alice/Card1/Main/Statements/2026/2026-10-31_Statement.pdf")

            # Cycle shifting forward from 30th to Nov 1 must expect Nov 30, not Dec 30
            touch(root, "Alice/Card2/Main/Statements/2026/2026-08-30_Statement.pdf")
            touch(root, "Alice/Card2/Main/Statements/2026/2026-09-30_Statement.pdf")
            touch(root, "Alice/Card2/Main/Statements/2026/2026-11-01_Statement.pdf")

            # Fiscal quarterly (Jan/Apr/Jul/Oct) and mid-month quarterly (2nd)
            touch(root, "Alice/Broker/FiscalQ/Statements/2026/2026-01-31_Statement.pdf")
            touch(root, "Alice/Broker/FiscalQ/Statements/2026/2026-04-30_Statement.pdf")
            touch(root, "Alice/Broker/FiscalQ/Statements/2026/2026-07-31_Statement.pdf")

            touch(root, "Alice/Broker/MidQ/Statements/2026/2026-04-02_Statement.pdf")
            touch(root, "Alice/Broker/MidQ/Statements/2026/2026-07-02_Statement.pdf")

            # Quarterly month-boundary shifts:
            # - backward from 1st to Sep 30 must advance to Jan 1, not Dec 1
            touch(root, "Alice/Broker/QBack/Statements/2026/2026-04-01_Statement.pdf")
            touch(root, "Alice/Broker/QBack/Statements/2026/2026-07-01_Statement.pdf")
            touch(root, "Alice/Broker/QBack/Statements/2026/2026-09-30_Statement.pdf")

            # - forward from 31st to Feb 1 must advance to Apr 30, not May 31
            touch(root, "Alice/Broker/QFwd/Statements/2025/2025-07-31_Statement.pdf")
            touch(root, "Alice/Broker/QFwd/Statements/2025/2025-10-31_Statement.pdf")
            touch(root, "Alice/Broker/QFwd/Statements/2026/2026-02-01_Statement.pdf")

            nov_report = check_archive.run_audit(root, dt.date(2026, 11, 5), grace_days=3)
            by_account = {
                s.account: s
                for s in (nov_report.due + nov_report.closing_soon + nov_report.current)
            }
            self.assertEqual(by_account["Alice/Card1/Main"].status, "current")
            self.assertEqual(by_account["Alice/Card1/Main"].next_expected, "2026-12-01")
            self.assertEqual(by_account["Alice/Card2/Main"].status, "current")
            self.assertEqual(by_account["Alice/Card2/Main"].next_expected, "2026-11-30")
            self.assertEqual(by_account["Alice/Broker/FiscalQ"].status, "due")
            self.assertEqual(by_account["Alice/Broker/FiscalQ"].missing_periods, ["2026-10-31"])
            self.assertEqual(by_account["Alice/Broker/MidQ"].status, "due")
            self.assertEqual(by_account["Alice/Broker/MidQ"].missing_periods, ["2026-10-02"])
            self.assertEqual(by_account["Alice/Broker/QBack"].status, "current")
            self.assertEqual(by_account["Alice/Broker/QBack"].next_expected, "2027-01-01")

            may_report = check_archive.run_audit(root, dt.date(2026, 5, 5), grace_days=3)
            q_fwd = next(s for s in may_report.due if s.account == "Alice/Broker/QFwd")
            self.assertEqual(q_fwd.missing_periods, ["2026-04-30"])

    def test_mtd_partial_and_exports_fallback_and_range_filtering(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Recurring monthly Exports series with multiple Oct MTD partials + empty Statements/
            (root / "Alice/Wallet/Main/Statements").mkdir(parents=True)
            touch(root, "Alice/Wallet/Main/Exports/2026/2026-08_Wallet.csv")
            touch(root, "Alice/Wallet/Main/Exports/2026/2026-09_Wallet.csv")
            touch(root, "Alice/Wallet/Main/Exports/2026/2026-10_MTD_Collected-2026-10-10UTC_Wallet.csv")
            touch(root, "Alice/Wallet/Main/Exports/2026/2026-10_MTD_Collected-2026-10-20UTC_Wallet.csv")

            # Periodic monthly and quarterly exports named with start/end date ranges should still be audited
            touch(root, "Alice/Wallet/Ranges/Exports/2026/2026-08-01_to_2026-08-31_Activity.csv")
            touch(root, "Alice/Wallet/Ranges/Exports/2026/2026-09-01_to_2026-09-30_Activity.csv")
            touch(root, "Alice/Wallet/Quarterly/Exports/2026/2026-01-01_to_2026-03-31_Activity.csv")
            touch(root, "Alice/Wallet/Quarterly/Exports/2026/2026-04-01_to_2026-06-30_Activity.csv")
            touch(root, "Alice/Wallet/Quarterly/Exports/2026/2026-07-01_to_2026-09-30_Activity.csv")

            # Dormant historical Statements/ must NOT hide an active periodic Exports/ series
            touch(root, "Alice/Wallet/Migrated/Statements/2024/2024-12-31_Statement.pdf")
            touch(root, "Alice/Wallet/Migrated/Exports/2026/2026-08_Activity.csv")
            touch(root, "Alice/Wallet/Migrated/Exports/2026/2026-09_Activity.csv")

            # One-off cumulative multi-year exports and full-date `_Collected` rolling snapshots
            # must not be flagged as periodic, while `YYYY-MM_..._Collected` and 1 completed +
            # 1 newer MTD partial still qualify as periodic monthly exports.
            touch(root, "Alice/Loan/Federal/Exports/2020-01-01_to_2026-10-18_Transactions.csv")
            touch(root, "Alice/Loan/Private/Exports/2020-01_to_2026-09_Transactions.csv")
            touch(root, "Alice/Loan/Private/Exports/2020-01_to_2026-10_Transactions.csv")
            touch(root, "Alice/Retire/Combined/Exports/2026-09-08_18-Month-Export_Collected.csv")
            touch(root, "Alice/Retire/Combined/Exports/2026-10-19_18-Month-Export_Collected.csv")
            touch(root, "Alice/Wallet/Tagged/Exports/2026/2026-08_Wallet_Collected.csv")
            touch(root, "Alice/Wallet/Tagged/Exports/2026/2026-09_Wallet_Collected_2026-10-02.csv")
            touch(root, "Alice/Wallet/NewSeries/Exports/2026/2026-09_Wallet.csv")
            touch(root, "Alice/Wallet/NewSeries/Exports/2026/2026-10_MTD_Collected-2026-10-15UTC_Wallet.csv")
            touch(root, "Alice/Wallet/PriorPartial/Exports/2026/2026-08_MTD_Wallet.csv")
            touch(root, "Alice/Wallet/PriorPartial/Exports/2026/2026-09_Wallet.csv")

            report = check_archive.run_audit(root, dt.date(2026, 11, 10), grace_days=3)
            self.assertEqual(
                [s.account for s in report.due],
                [
                    "Alice/Wallet/Main",
                    "Alice/Wallet/Migrated",
                    "Alice/Wallet/NewSeries",
                    "Alice/Wallet/PriorPartial",
                    "Alice/Wallet/Ranges",
                    "Alice/Wallet/Tagged",
                ],
            )
            self.assertEqual(report.due[0].missing_periods, ["2026-10-31"])
            assert report.due[0].has_newer_partial is not None
            self.assertIn("Collected-2026-10-20UTC", report.due[0].has_newer_partial)
            self.assertEqual(report.due[1].kind, "Exports")
            for due_series in report.due[1:]:
                self.assertEqual(due_series.missing_periods, ["2026-10-31"])
            quarterly = next(s for s in report.current if s.account == "Alice/Wallet/Quarterly")
            self.assertEqual(quarterly.cadence, "quarterly")
            self.assertEqual(quarterly.next_expected, "2026-12-31")

    def test_dormant_accounts_and_issue_dated_tax_docs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Active institution with combined statements + active sub-account tax docs
            # plus a 4-level sub-account that must NOT suppress sibling Roth tax checks
            touch(root, "Alice/Broker/Combined/Statements/2026/2026-11-30_Statement.pdf")
            touch(root, "Alice/Broker/Combined/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "Alice/Broker/Workplace/401k/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "Alice/Broker/Roth/Tax Documents/2025/2025_Form-5498.pdf")

            # Top-level tax docs with YYYY-MM-DD or YYYY-MM issue dates + digits in account id
            touch(root, "Alice/Broker/Taxable/Tax Documents/2026-01-20_1099-DIV_TaxYear2025.pdf")
            touch(root, "Alice/Broker/Taxable/Tax Documents/2026-02_1099-INT_2025.pdf")
            touch(root, "Alice/Broker/Taxable/Tax Documents/Form-5498_Acct-1202678.pdf")

            # Issue-date-only tax docs (no standalone tax year):
            # - Jan 2026 issue date covers tax year 2025 -> still missing 2026 in Feb 2027
            # - Jan 2027 issue date covers tax year 2026 -> satisfies 2026 check
            touch(root, "Alice/Broker/IssueOld/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "Alice/Broker/IssueOld/Tax Documents/2026-01-20_1099-INT.pdf")
            touch(root, "Alice/Broker/IssueNew/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "Alice/Broker/IssueNew/Tax Documents/2027-01-20_1099-INT.pdf")

            # 4-digit 20xx account suffixes must NOT mask a valid tax form or satisfy a missing year
            touch(root, "Alice/Broker/Checking/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "Alice/Broker/Checking/Tax Documents/2026_1099-INT_Acct-2055.pdf")
            touch(root, "Alice/Broker/AcctMatch/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "Alice/Broker/AcctMatch/Tax Documents/2026-01-20_1099-INT_Acct-2026.pdf")
            touch(root, "Alice/Broker/AcctOld/Tax Documents/2026-01-20_1099-INT_Acct-2019.pdf")

            # Person root with only 2-level Exports (even without `_Index/`) must NOT flag
            # unrelated 2-level tax folders in a multi-person archive.
            touch(root, "Bob/Venmo/Exports/2026/2026-11_Venmo.csv")
            touch(root, "Bob/Venmo/Exports/2026/2026-12_Venmo.csv")
            touch(root, "Bob/OldEmployer/Tax Documents/2025/2025_W2.pdf")

            # Hidden metadata folder inside 2026/ and future-year 2027/ folder must NOT
            # satisfy 2026 or pollute latest_tax_year / idle-sibling suppression.
            touch(root, "Alice/Broker/Roth/Tax Documents/2026/.Spotlight-V100/Store")
            touch(root, "Alice/Broker/Roth/Tax Documents/2027/2027_Estimated.pdf")
            touch(root, "Alice/Broker/IdleSibling/Tax Documents/2020/2020_1099-INT.pdf")
            touch(root, "Alice/Broker/IdleSibling/Tax Documents/2027/2027_Estimated.pdf")

            # Person-level, employer-rollup, and 2-level archive tax folders (even with
            # multiple 3-level sub-accounts under the same institution) must all be checked
            touch(root, "Alice/Tax Documents/2025/2025_Return.pdf")
            touch(root, "Alice/Employer/Reimburse/All.csv", mtime=dt.date(2027, 2, 1))
            touch(root, "Alice/Employer/Tax Documents/2025/2025_W2.pdf")
            touch(root, "SoloBroker/Combined/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "SoloBroker/Workplace/401k/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "SoloBroker/IRA/Simple/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "SoloBroker/Roth/Tax Documents/2025/2025_Form-5498.pdf")

            # Active 2-level rollup, 2-level exports, and dormant 2-level Statements under
            # Alice must NOT make unrelated inactive 2-level folders look like active siblings
            touch(root, "Alice/Amazon/All-Orders.csv", mtime=dt.date(2027, 2, 1))
            touch(root, "Alice/OldWallet/Statements/2022/2022-12-31_Statement.pdf")
            touch(root, "Alice/Venmo/Exports/2026/2026-11_Venmo.csv")
            touch(root, "Alice/Venmo/Exports/2026/2026-12_Venmo.csv")
            touch(root, "Alice/OldEmployer/Tax Documents/2025/2025_W2.pdf")

            # Dormant account (and institution/sibling under a dormant bank) must NOT trigger tax checks
            touch(root, "Alice/Broker/OldPlan/Statements/2025/2025-03-31_Statement.pdf")
            touch(root, "Alice/Broker/OldPlan/Tax Documents/2025/2025_1099-R.pdf")
            touch(root, "Alice/OldBank/Checking/Statements/2025/2025-03-31_Statement.pdf")
            touch(root, "Alice/OldBank/Tax Documents/2025/2025_1099-INT.pdf")
            touch(root, "Alice/OldBank/Roth/Tax Documents/2025/2025_Form-5498.pdf")

            # Broken symlink inside Tax Documents/2026/ must NOT suppress the 2026 tax check
            (root / "Alice/Broker/Roth/Tax Documents/2026/2026_Form-5498.pdf").symlink_to(
                root / "missing-tax.pdf"
            )

            feb_report = check_archive.run_audit(root, dt.date(2027, 2, 10), grace_days=3)
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in feb_report.tax_checks],
                [
                    ("Alice", 2026, 2025),
                    ("Alice/Broker/AcctMatch", 2026, 2025),
                    ("Alice/Broker/AcctOld", 2026, 2025),
                    ("Alice/Broker/IssueOld", 2026, 2025),
                    ("Alice/Broker/Roth", 2026, 2025),
                    ("Alice/Broker/Taxable", 2026, 2025),
                    ("Alice/Employer", 2026, 2025),
                    ("SoloBroker/Roth", 2026, 2025),
                ],
            )
            self.assertIn("8 tax checks", check_archive.format_text(feb_report))

            # Outside Jan-May, no tax checks run
            jun_report = check_archive.run_audit(root, dt.date(2027, 6, 10), grace_days=3)
            self.assertEqual(jun_report.tax_checks, [])

    def test_rollups_handle_fresh_csv_with_old_report_and_broken_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Recently updated rolling CSV alongside an old (>240d) dated report
            touch(root, "Alice/Work/Reimburse/All-Expenses.csv", mtime=dt.date(2026, 11, 28))
            touch(
                root,
                "Alice/Work/Reimburse/Reports/2026-01-10_RPT1_Lunch.json",
                mtime=dt.date(2026, 1, 10),
            )
            # Broken symlink in the same rollup folder must be skipped without crashing
            (root / "Alice/Work/Reimburse/broken.csv").symlink_to(
                root / "Alice/Work/Reimburse/does-not-exist.csv"
            )
            # Current-month YYYY-MM report must clamp age_days at 0 (never negative)
            touch(
                root,
                "Alice/Work/Stipend/Reports/2026-11_Stipend.json",
                mtime=dt.date(2026, 11, 10),
            )
            # Auxiliary JSON/CSV subfolder under a statement-bearing account is not a rollup
            touch(root, "Alice/Bank/Checking/Statements/2026/2026-11-30_Statement.pdf")
            touch(
                root,
                "Alice/Bank/Checking/Account Snapshots/2026-11-30_Snapshot.json",
                mtime=dt.date(2026, 11, 30),
            )
            # Agreements/ and Plan Documents/ under non-statement accounts must not be rollups
            touch(root, "Alice/Benefits/Health/Plan Documents/2026_Summary.json", mtime=dt.date(2026, 11, 30))
            touch(root, "Alice/Benefits/Health/Agreements/2026_Terms.csv", mtime=dt.date(2026, 11, 30))
            # Ad-hoc Exports/ folder alongside a rolling CSV must NOT suppress the rollup
            touch(root, "Alice/Retailer/Exports/2020-01-01_to_2026-10-18_Requested.csv")
            touch(root, "Alice/Retailer/All-Orders.csv", mtime=dt.date(2026, 11, 25))
            # Dormant historical Statements/ alongside an active rollup must NOT suppress the rollup
            # or mark the account dormant for tax checks
            touch(root, "Alice/Migrated/Statements/2024/2024-12-31_Statement.pdf")
            touch(root, "Alice/Migrated/All-Activity.csv", mtime=dt.date(2026, 11, 25))
            touch(root, "Alice/Migrated/Tax Documents/2025/2025_1099-K.pdf")

            report = check_archive.run_audit(root, dt.date(2026, 11, 30), dormant_days=240)
            self.assertEqual(
                [r.folder for r in report.rollups],
                ["Alice/Migrated", "Alice/Retailer", "Alice/Work/Reimburse", "Alice/Work/Stipend"],
            )
            reimburse = next(r for r in report.rollups if r.folder == "Alice/Work/Reimburse")
            self.assertEqual(reimburse.latest_date, "2026-01-10")
            self.assertEqual(reimburse.latest_mtime, "2026-11-28")
            self.assertEqual(reimburse.age_days, 2)

            tax_report = check_archive.run_audit(root, dt.date(2027, 2, 10), dormant_days=240)
            self.assertIn("Alice/Migrated", [t.account for t in tax_report.tax_checks])

            mid_month_report = check_archive.run_audit(root, dt.date(2026, 11, 10), dormant_days=240)
            stipend = next(r for r in mid_month_report.rollups if r.folder == "Alice/Work/Stipend")
            self.assertEqual(stipend.age_days, 0)

            rendered = check_archive.format_text(report)
            self.assertIn("last activity 2d ago", rendered)

    def test_broken_statement_symlinks_and_truncation_formatting(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Broken symlink for Nov 30 must NOT count as an archived statement
            touch(root, r"Alice/Bank\|Main/Checking/Statements/2025/2025-10-31_Statement.pdf")
            (
                root / r"Alice/Bank\|Main/Checking/Statements/2025/2025-11-30_Statement.pdf"
            ).symlink_to(root / "missing-statement.pdf")

            # Exactly 12 missing periods (Nov 2025 .. Oct 2026): not truncated
            exact_report = check_archive.run_audit(
                root, dt.date(2026, 11, 5), grace_days=3, dormant_days=500
            )
            self.assertEqual(len(exact_report.due[0].missing_periods), 12)
            self.assertFalse(exact_report.due[0].missing_truncated)
            exact_text = check_archive.format_text(exact_report)
            self.assertIn(r"| Alice/Bank\\\|Main/Checking |", exact_text)
            self.assertNotIn(", ... |", exact_text)

            # 13 missing periods (Nov 2025 .. Nov 2026): truncated with ellipsis
            trunc_report = check_archive.run_audit(
                root, dt.date(2026, 12, 5), grace_days=3, dormant_days=500
            )
            self.assertEqual(len(trunc_report.due[0].missing_periods), 12)
            self.assertTrue(trunc_report.due[0].missing_truncated)
            self.assertIn(", ... |", check_archive.format_text(trunc_report))

    def test_symlinked_entries_are_not_traversed_or_trusted(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as external:
            root = Path(tmp)
            ext = Path(external)
            ext_stmt = touch(ext, "2026-12-31_Statement.pdf")
            ext_tax = touch(ext, "2026_Form-5498.pdf")
            ext_rollup = touch(ext, "All-Orders.csv", mtime=dt.date(2027, 2, 1))

            # Active account whose Tax Documents/2026 is a symlink dir and top-level 2026 form is a symlink file
            touch(root, "Alice/Broker/Checking/Statements/2026/2026-11-30_Statement.pdf")
            (root / "Alice/Broker/Checking/Statements/2026/2026-12-31_Statement.pdf").symlink_to(ext_stmt)
            tax_dir = root / "Alice/Broker/Checking/Tax Documents"
            tax_dir.mkdir(parents=True)
            (tax_dir / "2026").symlink_to(ext)
            (tax_dir / "2026_1099-INT.pdf").symlink_to(ext_tax)

            # Symlinked Statements/ directory and symlinked rollup CSV pointing outside root must be ignored
            linked_acct = root / "Alice/Broker/Linked"
            linked_acct.mkdir(parents=True)
            (linked_acct / "Statements").symlink_to(ext)
            linked_rollup = root / "Alice/LinkedRollup"
            linked_rollup.mkdir(parents=True)
            (linked_rollup / "All-Orders.csv").symlink_to(ext_rollup)

            report = check_archive.run_audit(root, dt.date(2027, 2, 10), grace_days=3)
            self.assertEqual([s.account for s in report.due + report.current], ["Alice/Broker/Checking"])
            # Symlinked Dec statement must NOT advance latest_period past Nov 30
            self.assertEqual(report.due[0].latest_period, "2026-11-30")
            self.assertEqual(report.rollups, [])
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in report.tax_checks],
                [("Alice/Broker/Checking", 2026, None)],
            )

    def test_explicit_layout_modes_and_root_tax_label_without_index(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_multi, tempfile.TemporaryDirectory() as tmp_single:
            # Multi-person without _Index/: 2-level Statements/ under Alice must NOT make Alice
            # an institution parent or flag Alice/OldEmployer.
            multi = Path(tmp_multi)
            touch(multi, "Alice/Wallet/Statements/2026/2026-12-31_Statement.pdf")
            touch(multi, "Alice/Broker/Combined/Statements/2026/2026-12-31_Statement.pdf")
            touch(multi, "Alice/Broker/Roth/Tax Documents/2025/2025_Form-5498.pdf")
            touch(multi, "Alice/OldEmployer/Tax Documents/2025/2025_W2.pdf")

            multi_report = check_archive.run_audit(multi, dt.date(2027, 2, 10), layout="multi")
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in multi_report.tax_checks],
                [("Alice/Broker/Roth", 2026, 2025)],
            )

            # Single-person without _Index/: 2-level Exports + 3-level Statements still checks
            # sibling TaxOnly, and root Tax Documents renders using root folder name rather than `.`.
            single = Path(tmp_single) / "Finances"
            touch(single, "SoloWallet/Main/Exports/2026/2026-11_Wallet.csv")
            touch(single, "SoloWallet/Main/Exports/2026/2026-12_Wallet.csv")
            touch(single, "SoloWallet/Sub/Card/Statements/2026/2026-12-31_Statement.pdf")
            touch(single, "SoloWallet/TaxOnly/Tax Documents/2025/2025_1099-K.pdf")
            touch(single, "Tax Documents/2025/2025_Return.pdf")

            single_report = check_archive.run_audit(single, dt.date(2027, 2, 10), layout="single")
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in single_report.tax_checks],
                [(".", 2026, 2025), ("SoloWallet/TaxOnly", 2026, 2025)],
            )
            rendered = check_archive.format_text(single_report)
            self.assertIn("- Finances: latest archived tax year = 2025", rendered)
            self.assertNotIn("- .: latest archived tax year", rendered)

    def test_root_indexed_single_person_and_partial_only_series(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Single-person archive with _Index/ at root and 2-level Exports/ + 3-level Statements/
            touch(root, "_Index/documents.csv")
            touch(root, "SoloWallet/Main/Exports/2026/2026-11_Wallet.csv")
            touch(root, "SoloWallet/Main/Exports/2026/2026-12_Wallet.csv")
            touch(root, "SoloWallet/Sub/Card/Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "SoloWallet/TaxOnly/Tax Documents/2025/2025_1099-K.pdf")

            # Statements/ at root must NOT hide rollups under root and must render using root name
            touch(root, "Statements/2026/2026-12-31_Statement.pdf")
            touch(root, "Retailer/All-Orders.csv", mtime=dt.date(2027, 2, 1))

            # Partial-only Statements/ surfaces as irregular; closing_soon shows MTD partial note
            touch(root, "NewBank/Checking/Statements/2027/2027-01_MTD_Statement.pdf")
            touch(root, "CardCo/Main/Statements/2026/2026-11_Statement.pdf")
            touch(root, "CardCo/Main/Statements/2026/2026-12_Statement.pdf")
            touch(root, "CardCo/Main/Statements/2027/2027-01_MTD_Statement.pdf")

            report = check_archive.run_audit(root, dt.date(2027, 2, 2), grace_days=3)
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in report.tax_checks],
                [("SoloWallet/TaxOnly", 2026, 2025)],
            )
            self.assertEqual([r.folder for r in report.rollups], ["Retailer"])
            self.assertEqual([s.account for s in report.irregular], ["NewBank/Checking"])
            self.assertIn("CardCo/Main", [s.account for s in report.closing_soon])
            rendered = check_archive.format_text(report)
            self.assertIn(f"- {root.name} (Statements, monthly-eom):", rendered)
            self.assertNotIn("- . (Statements,", rendered)
            self.assertIn("2027-01_MTD_Statement.pdf", rendered)
            self.assertIn("CardCo/Main (Statements, monthly-eom): latest 2026-12-31, expected ~2027-01-31 [MTD partial: 2027-01_MTD_Statement.pdf]", rendered)

    def test_cli_validation_and_json_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            touch(root, "Alice/Bank/Checking/Statements/2026/2026-10-31_Statement.pdf")
            touch(root, "Alice/Bank/Checking/Statements/2026/2026-11-30_Statement.pdf")
            not_a_dir = touch(root, "not-a-dir.txt")

            stdout = io.StringIO()
            with redirect_stdout(stdout):
                rc = check_archive.main(
                    ["--root", str(root), "--today", "2026-11-30", "--layout", "multi", "--json"]
                )
            self.assertEqual(rc, 0)
            payload = json.loads(stdout.getvalue())
            self.assertEqual(payload["today"], "2026-11-30")
            self.assertEqual(payload["current"][0]["account"], "Alice/Bank/Checking")

            stderr = io.StringIO()
            with redirect_stderr(stderr):
                rc_file = check_archive.main(["--root", str(not_a_dir)])
            self.assertEqual(rc_file, 2)
            self.assertIn("not a directory", stderr.getvalue())

            stderr = io.StringIO()
            with redirect_stderr(stderr), self.assertRaises(SystemExit) as ctx:
                check_archive.main(["--root", str(root), "--today", "not-a-date"])
            self.assertEqual(ctx.exception.code, 2)

            stderr = io.StringIO()
            with redirect_stderr(stderr), self.assertRaises(SystemExit) as ctx:
                check_archive.main(["--root", str(root), "--grace-days", "-1"])
            self.assertEqual(ctx.exception.code, 2)

            stderr = io.StringIO()
            with redirect_stderr(stderr), self.assertRaises(SystemExit) as ctx:
                check_archive.main(["--root", str(root), "--grace-days", "9999999"])
            self.assertEqual(ctx.exception.code, 2)

            stderr = io.StringIO()
            with redirect_stderr(stderr):
                rc_bad_taxes = check_archive.main(["--root", str(root), "--taxes-root", str(not_a_dir)])
            self.assertEqual(rc_bad_taxes, 2)
            self.assertIn("taxes root is not a directory", stderr.getvalue())

            stderr = io.StringIO()
            with redirect_stderr(stderr):
                rc_missing_taxes = check_archive.main(
                    ["--root", str(root), "--taxes-root", str(root / "does-not-exist")]
                )
            self.assertEqual(rc_missing_taxes, 2)
            self.assertIn("taxes root does not exist", stderr.getvalue())

            stderr = io.StringIO()
            with redirect_stderr(stderr):
                rc_empty_root = check_archive.main(["--root", ""])
            self.assertEqual(rc_empty_root, 2)
            self.assertIn("archive root path must not be empty", stderr.getvalue())

            stderr = io.StringIO()
            with redirect_stderr(stderr):
                rc_empty_taxes = check_archive.main(["--root", str(root), "--taxes-root", "   "])
            self.assertEqual(rc_empty_taxes, 2)
            self.assertIn("taxes root path must not be empty", stderr.getvalue())

    def test_dedicated_taxes_root_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as taxes_tmp:
            root = Path(tmp)
            taxes = Path(taxes_tmp) / "Taxes"
            taxes.mkdir()
            touch(root, "Alice/Bank/Checking/Statements/2026/2026-12-31_Statement.pdf")

            # Prior year (2025) has W-2, brokerage 1099, case-variant issuer, Unicode person name,
            # IRS transcript (ignored), mortgage 1098 (without literal Form- prefix),
            # same bank in both Forms/ and Property/, and a regular property tax bill (ignored).
            touch(taxes, "2025/Forms/2025_Alice_Employer_Form-W-2.pdf")
            touch(taxes, "2025/Forms/2025_Alice_ETrade_Form-1099-Consolidated.pdf")
            touch(taxes, "2025/Forms/2025_Alice_Broker_Form-1099-Consolidated.pdf")
            touch(taxes, "2025/Forms/2025_José_CreditUnion_Form-1099-INT.pdf")
            touch(taxes, "2025/Forms/2025_Mary-Jane_Bank-of-America_Form-1099-INT.pdf")
            touch(taxes, "2025/Forms/2025_Alice_IRS-Transcript_Bank_Form-1099-INT.pdf")
            touch(taxes, "2025/Forms/2025_Joint_DualBank_Form-1099-INT.pdf")
            touch(taxes, "2025/Property/2025_Joint_DualBank_Form-1098.pdf")
            touch(taxes, "2025/Property/2025_Joint_Lender_1098.pdf")
            touch(taxes, "2025/Property/2025_Joint_Property-Tax_Bill.pdf")

            # Target year (2026) has Employer W-2, case-variant Etrade, and DualBank's 1099-INT
            # (which must NOT mask DualBank's missing Property 1098).
            # A symlinked form file inside 2026/Forms must NOT satisfy Broker.
            touch(taxes, "2026/Forms/2026_Alice_Employer_Form-W-2.pdf")
            touch(taxes, "2026/Forms/2026_Alice_Etrade_Form-1099-Consolidated.pdf")
            touch(taxes, "2026/Forms/2026_Joint_DualBank_Form-1099-INT.pdf")
            (taxes / "2026/Forms/2026_Alice_Broker_Form-1099-Consolidated.pdf").symlink_to(
                taxes / "2025/Forms/2025_Alice_Broker_Form-1099-Consolidated.pdf"
            )

            expected = [
                ("Taxes/Alice/Broker", 2026, 2025),
                ("Taxes/Joint/DualBank (Property)", 2026, 2025),
                ("Taxes/Joint/Lender", 2026, 2025),
                ("Taxes/José/CreditUnion", 2026, 2025),
                ("Taxes/Mary-Jane/Bank-of-America", 2026, 2025),
            ]
            jan_report = check_archive.run_audit(root, dt.date(2027, 2, 15), taxes_root=taxes)
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in jan_report.tax_checks],
                expected,
            )
            self.assertEqual(jan_report.taxes_root, str(taxes))

            # Top-level symlinked --taxes-root must work (matching --root), using its own folder label
            # while child symlinks remain ignored.
            taxes_link = root / "TaxArchive"
            taxes_link.symlink_to(taxes)
            expected_link = [
                ("TaxArchive/Alice/Broker", 2026, 2025),
                ("TaxArchive/Joint/DualBank (Property)", 2026, 2025),
                ("TaxArchive/Joint/Lender", 2026, 2025),
                ("TaxArchive/José/CreditUnion", 2026, 2025),
                ("TaxArchive/Mary-Jane/Bank-of-America", 2026, 2025),
            ]
            link_report = check_archive.run_audit(root, dt.date(2027, 2, 15), taxes_root=taxes_link)
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in link_report.tax_checks],
                expected_link,
            )

            # Outside Jan-May: no tax checks emitted.
            nov_report = check_archive.run_audit(root, dt.date(2027, 11, 30), taxes_root=taxes)
            self.assertEqual(nov_report.tax_checks, [])

            # CLI flag wires through cleanly and exposes taxes_root in JSON.
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                rc = check_archive.main(
                    ["--root", str(root), "--taxes-root", str(taxes_link), "--today", "2027-02-15", "--json"]
                )
            self.assertEqual(rc, 0)
            payload = json.loads(stdout.getvalue())
            self.assertEqual(payload["taxes_root"], str(taxes_link))
            self.assertEqual(
                [t["account"] for t in payload["tax_checks"]],
                [account for account, _, _ in expected_link],
            )

    def test_dedicated_taxes_root_unstructured_fallback_and_symlinks(self) -> None:
        with (
            tempfile.TemporaryDirectory() as tmp,
            tempfile.TemporaryDirectory() as taxes_tmp,
            tempfile.TemporaryDirectory() as external_tmp,
        ):
            root = Path(tmp)
            taxes = Path(taxes_tmp) / "Taxes"
            taxes.mkdir()
            ext = Path(external_tmp)
            touch(root, "Alice/Bank/Checking/Statements/2026/2026-12-31_Statement.pdf")
            touch(ext, "2026_Return.pdf")

            # Empty taxes root (or non-year 4-digit directory like 1099/ or Unicode superscripts) emits no tax checks.
            touch(taxes, "1099/notes.txt")
            touch(taxes, "²²²²/notes.txt")
            touch(root, "Alice/Bank/Checking/Tax Documents/²²²²/notes.txt")
            touch(root, "Alice/Bank/Checking/Tax Documents/2026/2026_1099-INT.pdf")
            empty_report = check_archive.run_audit(root, dt.date(2027, 2, 15), taxes_root=taxes)
            self.assertEqual(empty_report.tax_checks, [])

            # Unstructured prior year (2024) without structured prev_year (2025) triggers fallback,
            # and a symlinked target year directory must NOT suppress it.
            touch(taxes, "2024/2024_Federal_Return.pdf")
            (taxes / "2026").symlink_to(ext)
            fallback_report = check_archive.run_audit(root, dt.date(2027, 2, 15), taxes_root=taxes)
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in fallback_report.tax_checks],
                [("Taxes", 2026, 2024)],
            )

            # A symlinked file inside target_year must NOT satisfy the fallback.
            (taxes / "2026").unlink()
            (taxes / "2026").mkdir()
            (taxes / "2026/2026_Federal_Return.pdf").symlink_to(ext / "2026_Return.pdf")
            symlink_file_report = check_archive.run_audit(root, dt.date(2027, 2, 15), taxes_root=taxes)
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in symlink_file_report.tax_checks],
                [("Taxes", 2026, 2024)],
            )

            # A real file inside target_year satisfies the fallback.
            (taxes / "2026/2026_Federal_Return.pdf").unlink()
            touch(taxes, "2026/2026_Federal_Return.pdf")
            satisfied_report = check_archive.run_audit(root, dt.date(2027, 2, 15), taxes_root=taxes)
            self.assertEqual(satisfied_report.tax_checks, [])

    def test_root_reports_rollup_dedup_and_current_mtd_partial_formatting(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Root-level Reports/ with nested year folder must aggregate into one "Reports" rollup
            touch(root, "Reports/2026-10-01_RPT1.json", mtime=dt.date(2026, 10, 1))
            touch(root, "Reports/2026/2026-11-01_RPT2.json", mtime=dt.date(2026, 11, 1))

            # Current account with a newer mid-month MTD partial must display it in text output
            touch(root, "Alice/Bank/Checking/Statements/2026/2026-10_Statement.pdf")
            touch(root, "Alice/Bank/Checking/Statements/2026/2026-11_MTD_Statement.pdf")

            # Stale completed statement (> dormant_days) with a fresh MTD partial must stay due, not dormant
            touch(root, "Alice/Bank/Revived/Statements/2025/2025-11-30_Statement.pdf")
            touch(root, "Alice/Bank/Revived/Statements/2025/2025-12-31_Statement.pdf")
            touch(root, "Alice/Bank/Revived/Statements/2026/2026-11_MTD_Statement.pdf")

            # Dormant series with an older MTD partial must also display it when include_dormant=True
            touch(root, "Alice/Bank/Closed/Statements/2024/2024-10_Statement.pdf")
            touch(root, "Alice/Bank/Closed/Statements/2024/2024-11_MTD_Statement.pdf")

            report = check_archive.run_audit(root, dt.date(2026, 11, 15), grace_days=3, dormant_days=240)
            self.assertEqual([(r.folder, r.latest_date) for r in report.rollups], [("Reports", "2026-11-01")])
            self.assertEqual([s.account for s in report.current], ["Alice/Bank/Checking"])
            self.assertEqual([s.account for s in report.due], ["Alice/Bank/Revived"])
            self.assertEqual([s.account for s in report.dormant], ["Alice/Bank/Closed"])
            self.assertEqual(
                report.due[0].has_newer_partial,
                "Alice/Bank/Revived/Statements/2026/2026-11_MTD_Statement.pdf",
            )
            rendered = check_archive.format_text(report, include_dormant=True)
            self.assertIn(
                "- Alice/Bank/Checking (Statements, monthly-eom): latest 2026-10-31, next ~2026-11-30 [MTD partial: 2026-11_MTD_Statement.pdf]",
                rendered,
            )
            self.assertIn(
                "- Alice/Bank/Closed (Statements): latest 2024-10-31 [MTD partial: 2024-11_MTD_Statement.pdf]",
                rendered,
            )

    def test_nested_taxes_root_is_excluded_from_archive_scan(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "Finances"
            # Single-person archive with 2-level Exports + nested Taxes/ containing CSVs under Supporting/.
            # Nested Taxes/ must NOT be scanned as a rollup or flip auto layout into multi-person mode.
            touch(root, "Wallet/Main/Exports/2026/2026-11_Wallet.csv")
            touch(root, "Wallet/Main/Exports/2026/2026-12_Wallet.csv")
            touch(root, "Wallet/TaxOnly/Tax Documents/2025/2025_1099-K.pdf")
            nested_taxes = root / "Shared/Taxes"
            touch(nested_taxes, "2025/Forms/2025_Alice_Employer_Form-W-2.pdf")
            touch(nested_taxes, "2026/Supporting/2026_Crypto_Transactions.csv", mtime=dt.date(2027, 2, 1))

            report = check_archive.run_audit(root, dt.date(2027, 2, 15), taxes_root=nested_taxes)
            self.assertEqual(report.rollups, [])
            self.assertEqual(
                [(t.account, t.tax_year, t.latest_tax_year) for t in report.tax_checks],
                [("Taxes/Alice/Employer", 2026, 2025), ("Wallet/TaxOnly", 2026, 2025)],
            )

            # Unreadable directory inside nested taxes_root must warn once (under Taxes/...) and not duplicate.
            if os.geteuid() != 0:
                locked_dir = nested_taxes / "2026/Forms"
                locked_dir.mkdir(parents=True)
                locked_dir.chmod(0o000)
                try:
                    locked_report = check_archive.run_audit(
                        root, dt.date(2027, 2, 15), taxes_root=nested_taxes
                    )
                    self.assertEqual(
                        [w for w in locked_report.warnings if "Forms" in w],
                        ["unreadable path 'Taxes/2026/Forms': Permission denied"],
                    )
                finally:
                    locked_dir.chmod(0o700)

    def _skip_if_root(self) -> None:
        if os.geteuid() == 0:
            self.skipTest("root bypasses POSIX chmod 000 permission checks")

    def test_unreadable_cli_roots_and_archive_subdirs_surface_errors_and_warnings(self) -> None:
        self._skip_if_root()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            locked_root = root / "locked-root"
            locked_root.mkdir()
            locked_taxes = root / "locked-taxes"
            locked_taxes.mkdir()

            archive = root / "archive"
            touch(archive, "Alice/Bank/Checking/Statements/2026/2026-11-30_Statement.pdf")
            locked_stmt = archive / "Alice/LockedBank/Checking/Statements"
            locked_stmt.mkdir(parents=True)
            locked_tax = archive / "Alice/Bank/Checking/Tax Documents"
            locked_tax.mkdir(parents=True)

            locked_parent = root / "locked-parent"
            (locked_parent / "Finances").mkdir(parents=True)
            no_exec_root = root / "no-exec-root"
            no_exec_root.mkdir()
            no_exec_taxes = root / "no-exec-taxes"
            no_exec_taxes.mkdir()
            locked_root.chmod(0o000)
            locked_parent.chmod(0o000)
            locked_taxes.chmod(0o000)
            no_exec_root.chmod(0o400)
            no_exec_taxes.chmod(0o400)
            locked_stmt.chmod(0o000)
            locked_tax.chmod(0o000)
            try:
                for label, argv, expected_msg in (
                    ("0o000 root", ["--root", str(locked_root)], "archive root is not readable"),
                    (
                        "0o000 parent",
                        ["--root", str(locked_parent / "Finances")],
                        "archive root is not readable",
                    ),
                    (
                        "0o000 taxes root",
                        ["--root", str(archive), "--taxes-root", str(locked_taxes)],
                        "taxes root is not readable",
                    ),
                    ("0o400 root", ["--root", str(no_exec_root)], "archive root is not readable"),
                    (
                        "0o400 taxes root",
                        ["--root", str(archive), "--taxes-root", str(no_exec_taxes)],
                        "taxes root is not readable",
                    ),
                ):
                    with self.subTest(case=label):
                        stderr = io.StringIO()
                        with redirect_stderr(stderr):
                            rc = check_archive.main(argv)
                        self.assertEqual(rc, 2)
                        self.assertIn(expected_msg, stderr.getvalue())

                report = check_archive.run_audit(archive, dt.date(2027, 2, 10), grace_days=3)
                self.assertTrue(
                    any("Alice/LockedBank/Checking/Statements" in w for w in report.warnings),
                    report.warnings,
                )
                self.assertTrue(
                    any("Alice/Bank/Checking/Tax Documents" in w for w in report.warnings),
                    report.warnings,
                )
                rendered = check_archive.format_text(report)
                self.assertIn("## Warnings (unreadable paths)", rendered)
                self.assertIn("warnings", rendered)
            finally:
                locked_root.chmod(0o700)
                locked_parent.chmod(0o700)
                locked_taxes.chmod(0o700)
                no_exec_root.chmod(0o700)
                no_exec_taxes.chmod(0o700)
                locked_stmt.chmod(0o700)
                locked_tax.chmod(0o700)

    def test_unreadable_structured_taxes_root_and_tax_documents(self) -> None:
        self._skip_if_root()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "archive"
            touch(archive, "Alice/Bank/Checking/Statements/2026/2026-11-30_Statement.pdf")

            # Unreadable year/subdir folders inside taxes_root must emit Taxes/-prefixed warnings
            # without fabricating false-positive missing-issuer checks or silently skipping diffs.
            taxes = root / "Taxes"
            touch(taxes, "2025/Forms/2025_Alice_Employer_Form-W-2.pdf")
            touch(taxes, "2025/Property/2025_Joint_Lender_Form-1098.pdf")
            touch(taxes, "2026/Forms/2026_Alice_Employer_Form-W-2.pdf")

            for label, target_dir, expected_checks, expected_warning in (
                ("locked target year", taxes / "2026", [], "Taxes/2026'"),
                (
                    "locked target Forms",
                    taxes / "2026/Forms",
                    [("Taxes/Joint/Lender", 2026, 2025)],
                    "Taxes/2026/Forms'",
                ),
                ("locked prev year", taxes / "2025", [], "Taxes/2025'"),
            ):
                with self.subTest(case=label):
                    target_dir.chmod(0o000)
                    try:
                        report = check_archive.run_audit(
                            archive, dt.date(2027, 2, 10), grace_days=3, taxes_root=taxes
                        )
                        self.assertEqual(
                            [
                                (t.account, t.tax_year, t.latest_tax_year)
                                for t in report.tax_checks
                                if t.account.startswith("Taxes")
                            ],
                            expected_checks,
                        )
                        self.assertTrue(
                            any(expected_warning in w for w in report.warnings),
                            report.warnings,
                        )
                    finally:
                        target_dir.chmod(0o700)

            # Unreadable target-year subdir inside Tax Documents/ must warn without a false-positive TaxCheck
            with self.subTest(case="locked Tax Documents target year"):
                touch(archive, "Alice/Bank/Checking/Tax Documents/2025/2025_1099-INT.pdf")
                locked_tax_year = archive / "Alice/Bank/Checking/Tax Documents/2026"
                locked_tax_year.mkdir(parents=True)
                locked_tax_year.chmod(0o000)
                try:
                    tax_year_report = check_archive.run_audit(archive, dt.date(2027, 2, 10), grace_days=3)
                    self.assertEqual(
                        [t for t in tax_year_report.tax_checks if t.account == "Alice/Bank/Checking"],
                        [],
                    )
                    self.assertTrue(
                        any("Alice/Bank/Checking/Tax Documents/2026'" in w for w in tax_year_report.warnings),
                        tax_year_report.warnings,
                    )
                finally:
                    locked_tax_year.chmod(0o700)

    def test_unreadable_unstructured_taxes_root_fallback(self) -> None:
        self._skip_if_root()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "archive"
            touch(archive, "Alice/Bank/Checking/Statements/2026/2026-11-30_Statement.pdf")

            # Unstructured taxes_root fallback with unreadable target-year subdir, unreadable prev_year,
            # or unreadable nested prev_year subdir must warn without fabricating false-positive or stale-year TaxChecks.
            unstructured_taxes = root / "UnstructuredTaxes"
            touch(unstructured_taxes, "2024/2024_Return.pdf")
            touch(unstructured_taxes, "2025/2025_Return.pdf")
            locked_returns = unstructured_taxes / "2026/Returns"
            locked_returns.mkdir(parents=True)

            with self.subTest(case="locked target Returns"):
                locked_returns.chmod(0o000)
                try:
                    locked_fallback = check_archive.run_audit(
                        archive, dt.date(2027, 2, 10), grace_days=3, taxes_root=unstructured_taxes
                    )
                    self.assertEqual(
                        [t for t in locked_fallback.tax_checks if t.account.startswith("UnstructuredTaxes")],
                        [],
                    )
                    self.assertTrue(
                        any("UnstructuredTaxes/2026/Returns'" in w for w in locked_fallback.warnings),
                        locked_fallback.warnings,
                    )
                finally:
                    locked_returns.chmod(0o700)

            with self.subTest(case="locked prev year"):
                unstructured_prev = unstructured_taxes / "2025"
                unstructured_prev.chmod(0o000)
                try:
                    locked_unstructured_prev = check_archive.run_audit(
                        archive, dt.date(2027, 2, 10), grace_days=3, taxes_root=unstructured_taxes
                    )
                    self.assertEqual(
                        [t for t in locked_unstructured_prev.tax_checks if t.account.startswith("UnstructuredTaxes")],
                        [],
                    )
                    self.assertTrue(
                        any("UnstructuredTaxes/2025'" in w for w in locked_unstructured_prev.warnings),
                        locked_unstructured_prev.warnings,
                    )
                finally:
                    unstructured_prev.chmod(0o700)

            with self.subTest(case="locked nested prev Returns"):
                # Nested unreadable subdir inside an otherwise-empty 2025/ must not fall back to a stale 2024 check.
                (unstructured_taxes / "2025/2025_Return.pdf").unlink()
                locked_prev_returns = unstructured_taxes / "2025/Returns"
                locked_prev_returns.mkdir(parents=True)
                locked_prev_returns.chmod(0o000)
                try:
                    nested_prev_report = check_archive.run_audit(
                        archive, dt.date(2027, 2, 10), grace_days=3, taxes_root=unstructured_taxes
                    )
                    self.assertEqual(
                        [t for t in nested_prev_report.tax_checks if t.account.startswith("UnstructuredTaxes")],
                        [],
                    )
                    self.assertTrue(
                        any("UnstructuredTaxes/2025/Returns'" in w for w in nested_prev_report.warnings),
                        nested_prev_report.warnings,
                    )
                finally:
                    locked_prev_returns.chmod(0o700)

    def test_no_exec_directories_surface_warnings_without_false_tax_checks(self) -> None:
        self._skip_if_root()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "archive"
            taxes = root / "Taxes"
            touch(taxes, "2025/Forms/2025_Alice_Employer_Form-W-2.pdf")
            touch(taxes, "2025/Property/2025_Joint_Lender_Form-1098.pdf")
            touch(taxes, "2026/Forms/2026_Alice_Employer_Form-W-2.pdf")
            target_year_dir = taxes / "2026"
            target_forms_dir = taxes / "2026/Forms"

            # Read-only (0o400, no execute bit) dirs containing subdirs, statement/rollup files,
            # Tax Documents/, and Taxes/<year>/Forms must surface EACCES warnings without silently
            # dropping entries or fabricating false-positive TaxChecks.
            no_exec_dir = archive / "Alice/NoExecBank"
            (no_exec_dir / "Checking").mkdir(parents=True)
            no_exec_stmt_files = archive / "Alice/NoExecStmt/Checking/Statements/2026"
            touch(archive, "Alice/NoExecStmt/Checking/Statements/2026/2026-11-30_Statement.pdf")
            no_exec_rollup = archive / "Alice/NoExecRollup"
            touch(archive, "Alice/NoExecRollup/All-Orders.csv", mtime=dt.date(2027, 2, 1))
            no_exec_tax_files = archive / "Alice/NoExecTaxFile/Checking/Tax Documents"
            touch(archive, "Alice/NoExecTaxFile/Checking/Statements/2026/2026-12-31_Statement.pdf")
            touch(archive, "Alice/NoExecTaxFile/Checking/Tax Documents/2026_1099-INT.pdf")
            no_exec_tax_dir = archive / "Alice/NoExecTaxDir/Checking/Tax Documents"
            touch(archive, "Alice/NoExecTaxDir/Checking/Statements/2026/2026-12-31_Statement.pdf")
            touch(archive, "Alice/NoExecTaxDir/Checking/Tax Documents/2026/2026_1099-INT.pdf")

            no_exec_dir.chmod(0o400)
            no_exec_stmt_files.chmod(0o400)
            no_exec_rollup.chmod(0o400)
            no_exec_tax_files.chmod(0o400)
            no_exec_tax_dir.chmod(0o400)
            target_forms_dir.chmod(0o400)
            try:
                no_exec_report = check_archive.run_audit(
                    archive, dt.date(2027, 2, 10), grace_days=3, taxes_root=taxes
                )
                self.assertTrue(
                    any("Alice/NoExecBank" in w for w in no_exec_report.warnings),
                    no_exec_report.warnings,
                )
                self.assertTrue(
                    any("Alice/NoExecStmt/Checking/Statements/2026/2026-11-30_Statement.pdf" in w for w in no_exec_report.warnings),
                    no_exec_report.warnings,
                )
                self.assertTrue(
                    any("Alice/NoExecRollup/All-Orders.csv" in w for w in no_exec_report.warnings),
                    no_exec_report.warnings,
                )
                self.assertTrue(
                    any("Alice/NoExecTaxFile/Checking/Tax Documents/2026_1099-INT.pdf" in w for w in no_exec_report.warnings),
                    no_exec_report.warnings,
                )
                self.assertTrue(
                    any("Alice/NoExecTaxDir/Checking/Tax Documents/2026" in w for w in no_exec_report.warnings),
                    no_exec_report.warnings,
                )
                self.assertTrue(
                    any("Taxes/2026/Forms/2026_Alice_Employer_Form-W-2.pdf" in w for w in no_exec_report.warnings),
                    no_exec_report.warnings,
                )
                self.assertNotIn("Alice/NoExecTaxFile/Checking", [t.account for t in no_exec_report.tax_checks])
                self.assertNotIn("Alice/NoExecTaxDir/Checking", [t.account for t in no_exec_report.tax_checks])
                self.assertEqual(
                    [(t.account, t.tax_year, t.latest_tax_year) for t in no_exec_report.tax_checks if t.account.startswith("Taxes")],
                    [("Taxes/Joint/Lender", 2026, 2025)],
                )
            finally:
                no_exec_dir.chmod(0o700)
                no_exec_stmt_files.chmod(0o700)
                no_exec_rollup.chmod(0o700)
                no_exec_tax_files.chmod(0o700)
                no_exec_tax_dir.chmod(0o700)
                target_forms_dir.chmod(0o700)

            target_year_dir.chmod(0o400)
            try:
                no_exec_year_report = check_archive.run_audit(
                    archive, dt.date(2027, 2, 10), grace_days=3, taxes_root=taxes
                )
                self.assertEqual(
                    [t for t in no_exec_year_report.tax_checks if t.account.startswith("Taxes")],
                    [],
                )
                self.assertEqual(
                    [w for w in no_exec_year_report.warnings if "Taxes/2026" in w],
                    ["unreadable path 'Taxes/2026': Permission denied"],
                )
            finally:
                target_year_dir.chmod(0o700)


if __name__ == "__main__":
    unittest.main()
