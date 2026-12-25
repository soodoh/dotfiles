# Upstream Portals, Archive Conventions & On-Budget Reconciliation

Read when `check_archive.py` reports due/irregular statements/exports or missing tax documents for active accounts, OR when an open on-budget account has `direct_import_in_error: true`, balance drift, or requested upstream reconciliation. Pair with `finance-review-profile.md`.

## 1. Browser Workflow (`terminal-browser`)

Group work by institution so each login covers all accounts under that portal:

1. Open the portal beside the conversation:
   ```bash
   terminal-browser open <url> --split right
   ```
2. Let the user sign in, complete 2FA/passkeys, and solve CAPTCHAs. Wait for confirmation that the session is authenticated before driving the page with `terminal-browser action -- ...`.
3. Prefer native PDF statements and official CSV/QFX/QIF exports from Documents / Statements / Activity pages. Use print-to-PDF only when a provider offers no downloadable PDF statement.
4. Run `terminal-browser action done` when finished with browser actions (or pausing for the next portal).

## 2. Archive Folder & Filename Conventions

- Always inspect the target account's existing subdirectories and latest filenames before saving so new files match that account's established convention verbatim.
- Put the ISO date first in filenames (`YYYY-MM-DD_...` or `YYYY-MM_...`), placing provenance tags at the end so files sort chronologically: `_Listed` on listed confirmations/notices/statements, `_Collected` on point-in-time agreements and ad-hoc/rolling exports (whose leading date is the collection date), `_Requested` on requested historical exports, and `Collected-YYYY-MM-DD[UTC]` on MTD partial exports.
- Common folder layout per account under `Finances/`:
  - `Statements/YYYY/` — monthly/quarterly PDF statements (e.g., `YYYY-MM-DD_<Institution>_<Account>_Statement.pdf` or `YYYY-MM_<Institution>_<Account>_Statement.pdf`).
  - `Exports/` — flat for rolling/ad-hoc transaction CSV/QFX/QIF exports, and `Exports/YYYY/` for monthly wallet exports (`YYYY-MM_...`, without bare `_Requested` or full-date `_Collected` snapshot tags).
  - `Billing/YYYY/`, `Notices/YYYY/`, `Spending Reports/YYYY/`, `Activity Reports/YYYY/`, `Account Records/YYYY/`, `Trade Confirmations/YYYY/`, `Trade Reports/YYYY/` — year-grouped periodic or high-volume documents.
  - `Agreements/`, `Plan Documents/`, `Policy Documents/` — flat (no year subfolder).
- **IRS tax forms** (`W-2`, `1099-*`, `1098`, `1095-*`, `5498`, etc., checked Jan–May for the prior tax year): if `finance-review-profile.md` defines a dedicated `Taxes` archive root, file them directly under `<taxes_root>/<TaxYear>/Forms/` (or `Property/` for Form 1098 / property tax docs, alongside `Payments/`, `Returns/`, and `Supporting/`) using `<YYYY[-MM[-DD]]>_<Person>_<Source>_<DocType>[_<Variant>].<ext>` (hyphenating multi-word `<Person>`/`<Source>` tokens rather than using underscores, e.g., `Bank-of-America`, `IRS-Transcript`) rather than duplicating them under `Finances/`. Because `check_archive.py` audits both trees independently, migrate or remove legacy `Tax Documents/` folders under `Finances/` once a dedicated `Taxes` root is adopted.
- Follow any rolling CSV/JSON schemas defined in `finance-review-profile.md` or existing files in the target folder.

## 3. On-Disk Deduplication

Before saving any downloaded statement, notice, export, or tax form:

1. Compute SHA-256 (`shasum -a 256`) of the newly downloaded file.
2. Compare against existing files in the target folder (same filename or identical SHA-256 among sibling files):
   - Skip if an identical copy is already archived there.
   - If a rolling export (CSV/JSON) has newer rows, replace/update it in place.
   - If an issuer released a corrected/updated version of an existing tax form, keep both with explicit suffixes (e.g., `_Original` / `_Corrected` or `_Preliminary-YYYY-MM-DD` / `_Final-YYYY-MM-DD`).
3. Save the file directly at its normalized destination path (no separate `_Index/` manifest or duplicate `Original Downloads/` copy needed).

## 4. Reconciling On-Budget Accounts Against Upstream

For each checked bank, credit card, or wallet account:

1. Compare the upstream portal's **cleared/posted balance** and recent posted transactions against YNAB (`ynab_list_accounts`, `ynab_reconcile_account` in its default dry-run mode, `ynab_get_transactions`).
2. Check for:
   - **Duplicates**: same date/amount/merchant imported twice (common around manual entries, transfers, or broken bank links).
   - **Missing transactions**: posted upstream charges, interest credits, cash-back redemptions, fees, or payments absent from YNAB.
   - **Cleared status mismatches**: transactions already posted upstream still marked `uncleared` in YNAB, or pending upstream items marked `cleared`.
3. Present and apply fixes (`ynab_create_transaction`, `ynab_bulk_update_transactions`, `ynab_update_transaction`, `ynab_delete_transaction`) with explicit user confirmation.
4. Verify YNAB's cleared balance equals the upstream posted balance (and working balance accurately reflects pending items).
5. Note accounts ready for the user to click **Reconcile** in the YNAB web UI (the YNAB API cannot set account reconciliation timestamps directly).
