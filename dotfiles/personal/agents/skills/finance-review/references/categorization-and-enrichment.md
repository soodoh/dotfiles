# Transaction Categorization & Enrichment

Consult during Step 2 (and during Monthly reimbursement reconciliation). Pair these general procedures with any household-specific rules in the local untracked profile (`finance-review-profile.md`).

## 1. Peer-to-Peer Wallets (e.g., Venmo)

1. **Normalize the payee name**:
   - Format person payees consistently as `First Last` (Title Case, no usernames, handles, quotes, or embedded memos).
   - Call `search_payees` first and reuse the existing normalized payee ID so duplicates are not created.
   - For non-person organizations/businesses, use the clean organization name without appended notes.
2. **Preserve and audit the memo**:
   - Copy the original payment message/note into the transaction `memo`.
   - **Check with the user before finalizing** whenever the note is a single emoji, cryptic, blank, or looks like a joke/sarcastic label—confirm both the real description for the memo and the true category.
3. **Choose the category**:
   - Assign the category based on the actual purchase/reimbursement and historical precedent for that payee.
   - Reimbursements from friends for a shared expense (e.g., dinner or tickets) typically inflow back to that expense category so net spending reflects your share; client payments/general income go to `Inflow: Ready to Assign`.
4. **Bank-funded wallet payments (transfer pairing)**:
   - When a wallet payment is funded from a linked bank account rather than from an existing wallet balance:
     - **Keep the expense row inside the wallet account** with the normalized `First Last` payee, payment memo, and real category.
     - **Represent the funding checking-account row as a Transfer** from that checking account to the wallet account for the exact amount (using `transferToAccountId`/`transferToAccountName` when creating via `create_transaction(s)`, or setting `payeeId` to the destination account's `transfer_payee_id` from `list_accounts` when updating an existing row via `update_transaction(s)`—never a free-text `Transfer : ...` payee name).
     - When a checking-account import already exists as a raw wallet outflow, convert it to the transfer via `payeeId` (or match/deduplicate so the bank import is not duplicated).
     - Verify the resulting wallet account balance matches the actual wallet balance (zeroing out when the wallet holds $0).

---

## 2. Itemized Online Orders (e.g., Amazon)

1. **Inspect orders in the browser**:
   - Determine which account(s) have unreviewed charges or refunds.
   - Open the order history portal (e.g., `https://www.amazon.com/gp/css/order-history`) in `terminal-browser open <url> --split right` and let the user sign in (use a fresh tab or switch accounts if multiple household accounts exist).
   - Match each YNAB charge/refund by exact dollar amount and date against order shipments/invoices (retailers often split one order into multiple shipment charges or combine orders into one charge—check **Invoice / Payment transactions** on the order details page when totals do not match 1:1).
2. **Write concise item memos**:
   - Set `memo` to a short, brief, comma-separated list of the items in that charge. Trim redundant listing fluff while keeping enough detail to recognize each item later.
3. **Categorize or split**:
   - If all items in the charge belong to one category, set `categoryId` directly.
   - If items span multiple categories, convert the transaction to a split using `update_transaction` with `subtransactions` (amounts must sum exactly to the transaction total; allocate tax/shipping proportionally if tax is not itemized per line). Put each split's matching item descriptions in its split `memo`, and keep the combined short item list on the parent `memo`.
   - If `update_transaction` rejects splitting a specific imported/reconciled row, use `prepare_split_for_matching` and tell the user to approve the match in the YNAB UI. Note that an *already-split* transaction cannot be re-split through the API—flag it for the user to un-split in the YNAB register first.
4. **Update local order rollups (if tracked)**:
   - Append newly captured orders (deduped by Order ID / shipment) to the archive rollup CSV/JSON paths specified in the local household profile.
   - Update the corresponding `_Index/documents.csv` row (`sha256`, `bytes`) after modifying a rollup file.

---

## 3. Historical Patterns & Household Category Rules

Always inspect YNAB history first (`suggest_transaction_categories` and `search_transactions` by payee/merchant) before assigning a category, then apply the household-specific category rules from the local profile:

- **Context-dependent travel/rideshare**: Distinguish vacation/trip windows, reimbursable work travel, and routine personal transit.
- **Consumables**: Route food, beverages, snacks, and everyday household consumables consistently across grocery, big-box, online, and drugstore merchants.
- **Grouped categories**: Check active category groups (e.g., pets, health, personal vs shared, home, business) from `list_categories` and payee history.
- **When in doubt, ask**: If context is missing (e.g., whether a date range was a vacation, whether a purchase is a gift, or whether a charge will be reimbursed by work), group the uncertain rows into one concise question for the user rather than guessing.

---

## 4. Employer & Benefit Reimbursements *(Monthly Mode, or on request in Weekly)*

Match reimbursements to archived reports/payouts (see `references/portals-and-archive.md` and the local household profile):

1. **Direct work-expense reimbursements (travel, offsites, team meals)**:
   - Categorize both the underlying outflows and the matching reimbursement inflow to the work-expenses category (include the report number/name in the inflow memo) so the category nets back to `$0`.
2. **Allowance / stipend reimbursements spanning existing personal/home categories**:
   - **Split** the matching reimbursement inflow across the exact categories of the reimbursed expenses according to the report's per-line reimbursed amounts, recording the report number and short vendor/description in each split memo.
   - If a category's balance rises above its goal after reimbursement, leave the budgeting cleanup for Step 4 rather than mis-categorizing the inflow as general income.
3. **Payroll-embedded benefit reimbursements (e.g., wellness stipends)**:
   - Split the payroll deposit transaction into:
     - The matching expense category for the exact reimbursement payout amount (with period/activity memo).
     - `Inflow: Ready to Assign` for the remaining net paycheck amount.
   - Confirm the payout amount and dates against the benefit portal and local archive before splitting.
