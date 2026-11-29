# Upstream Portals, Archive & Account Reconciliation

Consult during Step 3 (Monthly mode, or when explicitly asked to reconcile an upstream account or archive documents). Pair these conventions with the archive root and account-specific notes in the local untracked profile (`finance-review-profile.md`).

## 1. Browser Workflow (`terminal-browser`)

1. Open the portal beside the conversation:
   ```bash
   terminal-browser open <url> --split right
   ```
2. Let the human sign in, complete 2FA/passkeys, and solve CAPTCHAs. Wait for confirmation that the session is authenticated before driving the page with `terminal-browser action -- ...`.
3. Prefer native PDF statements and official CSV/QFX/QIF exports from each provider's Documents / Statements / Activity pages. Use print-to-PDF only when a provider offers no downloadable PDF statement.
4. When finished with browser actions (or pausing for the human to log in to the next portal), run:
   ```bash
   terminal-browser action done
   ```

---

## 2. Building the Monthly Checklist Dynamically

Do not rely on a hardcoded account list. At the start of Step 3, combine live sources of truth:

1. **YNAB open accounts** (`list_accounts`, excluding `closed: true` and `deleted: true`):
   - **On-budget accounts** (`on_budget: true`): checking, savings, credit cards, wallets (note which ones have zero recent activity vs active balances, and prioritize any with `direct_import_in_error: true`).
   - **Tracking / investment accounts** (`on_budget: false`): retirement, brokerage, and other open off-budget assets/liabilities.
2. **Local archive tree & household profile**:
   - Inspect existing institution/account subdirectories under the archive root and check the latest dated file in each `Statements/`, `Exports/`, `Notices/`, and `Tax Documents/` folder to know exactly which periods are missing.
   - Include any employer/benefit reimbursement folders or non-YNAB institutional folders noted in the local household profile.

Present the concise checklist of portals with pending new statements or balance checks so the user can step through logins smoothly (grouping by institution so each login covers all accounts under that portal).

---

## 3. Archive & Index Conventions

### Folder & filename conventions
- Always inspect the target account's existing subdirectories and latest filenames before saving so new files match that account's established convention verbatim.
- Common folder layout per account:
  - `Statements/YYYY/` — monthly/quarterly PDF statements (typically `YYYY-MM-DD_<Institution>_<Account>_Statement.pdf` or `YYYY-MM_<Institution>_<Account>_Statement.pdf`, matching existing siblings).
  - `Exports/` — transaction/activity CSV, QFX, or QIF exports.
  - `Notices/` or `Notices and Letters/YYYY/` — account notices, fee/credit letters, policy changes.
  - `Tax Documents/YYYY/` — 1099s, 5498s, W-2/tax statements (especially Jan–May).
  - `Spending Reports/YYYY/` or `Annual Summaries/YYYY/` — year-end summaries.
- Follow any rolling CSV/JSON report schemas defined in the local household profile or existing files in the target folder.

### Deduplication & `_Index/documents.csv`
- Each person's `_Index/documents.csv` uses columns:
  ```csv
  organized_path,original_source,sha256,bytes,document_form
  ```
- Before filing a downloaded document:
  1. Compute its SHA-256 (`shasum -a 256`) and byte size.
  2. Check `{Person}/_Index/documents.csv` for an existing row with the same `sha256` or `organized_path`—skip if already archived identically; if a rolling export (CSV/JSON) was updated in place, update its `sha256` and `bytes` row rather than creating duplicate rows.
  3. Preserve the raw downloaded copy under `{Person}/_Index/Original Downloads/<Institution>/Collected-YYYY-MM-DDUTC/` if that institution follows the protected-original pattern, then place the normalized file at `organized_path` (relative to `{Person}/`).
  4. Append/update the row in `{Person}/_Index/documents.csv` with `organized_path`, `original_source`, `sha256`, `bytes`, and `document_form` (e.g., `PROVIDER_DOCUMENT_OR_EXPORT`).

---

## 4. Reconciling On-Budget Accounts Against Upstream

For each checked bank, credit card, or wallet account:

1. Compare the upstream portal's **cleared/posted balance** and recent posted transactions against YNAB (`get_account`, `audit_account_reconciliation`, `get_transactions`).
2. Check for:
   - **Duplicates**: Same date/amount/merchant imported twice (especially around manual entries, transfers, or broken bank links).
   - **Missing transactions**: Posted upstream charges, interest credits, cash-back redemptions, fees, or payments absent from YNAB.
   - **Cleared status mismatches**: Transactions already posted upstream still marked `uncleared` in YNAB, or pending upstream items accidentally marked `cleared`.
3. Preview and apply fixes (`create_transactions`, `update_transactions`, `delete_transaction`) with explicit user confirmation.
4. Verify YNAB's cleared balance equals the upstream posted balance (and working balance accounts accurately for pending transactions).
5. Note any accounts ready for the user to click **Reconcile** in the YNAB web UI (the YNAB API does not set account reconciliation timestamps directly).

---

## 5. Updating Tracking / Investment Accounts

For every open `on_budget: false` tracking account:

1. Archive any newly available statements, trade/conversion confirmations, notices, or tax forms not already archived and update `_Index/documents.csv`.
2. Read the latest statement ending value (or current upstream portfolio valuation if mid-month and no newer statement exists yet) and compare it to the YNAB account's current `balance`.
3. Check the account's recent YNAB transaction history (`get_transactions`) to match its convention:
   - If the account records explicit statement contributions separately, log any missing contribution transactions first (omit `payeeId`/`payeeName` or reuse the matching historical payee, matching historical memo format).
   - Compute `delta = upstream_value - current_ynab_balance_after_contributions`.
   - If `delta != 0`, preview and create a cleared, approved adjustment transaction:
     - `payeeName`: `Market Value Adjustment` (reuse existing payee ID via `search_payees`)
     - `date`: statement ending date (or today's date for a mid-month valuation check)
     - `amount`: `delta` (positive for gains, negative for losses)
     - `cleared`: `cleared`, `approved`: `true`
     - `memo`: `YYYY-MM-DD <Provider> statement ending value $X,XXX.XX` (or `YYYY-MM-DD <Provider> valuation $X,XXX.XX` if mid-month)
4. Verify the post-adjustment YNAB balance equals the exact upstream value to the cent.
