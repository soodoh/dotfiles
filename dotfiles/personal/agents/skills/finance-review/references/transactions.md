# Baseline Transaction Categorization, Splits & Approval

Read when `review_unapproved` is non-empty. Pair these procedures with the household category rules in `finance-review-profile.md`.

## 1. Categorize Using History & Household Rules

1. Inspect YNAB history first (`suggest_transaction_categories` and `search_transactions` by payee/merchant) before assigning a category.
2. Apply household rules from `finance-review-profile.md`:
   - **Context-dependent travel/rideshare**: distinguish vacation/trip windows, reimbursable work travel, and routine personal transit.
   - **Consumables**: route food, beverages, snacks, and everyday household consumables consistently across grocery, big-box, online, and drugstore merchants.
   - **Grouped categories**: match active personal/shared/home/pet/health/business groups from `list_categories` and payee history.
3. **Ask when genuinely ambiguous**: if context is missing (trip dates, gifts, work reimbursability, unexpected amounts), group all uncertain rows into one concise question for the user rather than guessing.

## 2. Splitting Transactions

- When a single transaction spans multiple categories, convert it to a split via `update_transaction` with `subtransactions`:
  - Subtransaction amounts must sum exactly to the parent transaction total (allocate tax/shipping proportionally when not itemized per line).
  - Put each split's matching description in its split `memo`, and keep a combined short summary on the parent `memo`.
- If `update_transaction` rejects splitting a specific imported/reconciled row, use `prepare_split_for_matching` and instruct the user to approve the match in the YNAB UI.
- An *already-split* transaction cannot be re-split via the API—flag it for the user to un-split in the YNAB register first.

## 3. Preview, Approve & Verify

- Batch related transaction updates via `update_transactions` (with `approved: true`), preview with `preview_write_tool`, obtain explicit confirmation, and apply.
- Re-run `review_unapproved` afterward to verify zero unintended unapproved rows remain (leaving only items explicitly deferred by the user). Report `newly_approved_count` rather than `approved_count`.
