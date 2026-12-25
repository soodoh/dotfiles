# Baseline Transaction Categorization, Splits & Approval

Read when `ynab_get_transactions` (`type: "unapproved"`) is non-empty. Pair these procedures with the household category rules in `finance-review-profile.md`.

## 1. Categorize Using History & Household Rules

1. Inspect YNAB history first (`ynab_get_transactions` with `payeeContains` or `payeeId`) before assigning a category.
2. Apply household rules from `finance-review-profile.md`:
   - **Context-dependent travel/rideshare**: distinguish vacation/trip windows, reimbursable work travel, and routine personal transit.
   - **Consumables**: route food, beverages, snacks, and everyday household consumables consistently across grocery, big-box, online, and drugstore merchants.
   - **Grouped categories**: match active personal/shared/home/pet/health/business groups from `ynab_list_categories` and payee history.
3. **Ask when genuinely ambiguous**: if context is missing (trip dates, gifts, work reimbursability, unexpected amounts), group all uncertain rows into one concise question for the user rather than guessing.

## 2. Splitting Transactions

- When a single transaction spans multiple categories, convert it to a split via `ynab_update_transaction` with `subtransactions`:
  - Subtransaction amounts must sum exactly to the parent transaction total (allocate tax/shipping proportionally when not itemized per line).
  - Put each split's matching description in its split `memo`, and keep a combined short summary on the parent `memo`.
- If `ynab_update_transaction` rejects splitting a specific imported/reconciled row, create a matching split transaction via `ynab_create_transaction` with `subtransactions` (same account, date, payee, and total amount) and instruct the user to approve the match in the YNAB UI.
- An *already-split* transaction cannot be re-split via the API—flag it for the user to un-split in the YNAB register first.

## 3. Confirm, Approve & Verify

- Batch related transaction updates via `ynab_bulk_update_transactions` (with `approved: true`), present the exact proposed changes, obtain explicit confirmation, and apply.
- Re-run `ynab_get_transactions` (`type: "unapproved"`) afterward to verify zero unintended unapproved rows remain (leaving only items explicitly deferred by the user).
