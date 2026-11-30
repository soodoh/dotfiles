# Employer & Benefit Reimbursements

Read when unapproved employer direct-pay or payroll-embedded reimbursement rows appear in YNAB, OR when reimbursement portal rollups in the archive audit are stale/due. Pair with the portal paths, rollup schemas, and category mappings in `finance-review-profile.md`.

## 1. Archive New Portal Reports / Payouts (When Due)

If a reimbursement transaction cannot be matched to an already-archived report/payout or the portal rollup is due for refresh:

1. Open the reimbursement/benefit portal in `terminal-browser open <url> --split right` and let the user sign in.
2. Archive newly available reports/exports using the folder layout and rolling CSV/JSON schemas in `finance-review-profile.md` (see [`references/archive-and-reconciliation.md`](archive-and-reconciliation.md) for on-disk SHA-256 deduplication).
3. Run `terminal-browser action done` when finished with the portal.

If the user deferred portal logins during Discovery for a newly landed reimbursement, ask for the split breakdown or leave the transaction explicitly flagged for the next portal sweep rather than guessing.

## 2. Categorize & Split Matching YNAB Transactions

1. **Direct work-expense reimbursements (travel, offsites, team meals)**:
   - Categorize both the underlying outflows and the matching reimbursement inflow to the work-expenses category (include the report number and name in the inflow memo) so the category nets to `$0`.
2. **Allowance / stipend reimbursements spanning existing personal/home categories**:
   - **Split** the matching reimbursement inflow across the exact original expense categories per the report's per-line reimbursed amounts, recording the report number and short vendor/description in each split memo.
   - If a category's balance rises above its goal after reimbursement, leave the budgeting cleanup for `budget-and-goals.md` rather than mis-categorizing the inflow as general income.
3. **Payroll-embedded benefit reimbursements (e.g., wellness stipends)**:
   - Confirm the exact payout amount and `paycheck_date` / `through_date` against the benefit portal or archive before splitting.
   - Split the payroll deposit transaction into:
     - The matching expense category for the exact reimbursement payout amount (with period/activity memo).
     - `Inflow: Ready to Assign` for the remaining net paycheck amount.
