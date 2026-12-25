# Peer-to-Peer Wallets (e.g., Venmo)

Read when `ynab_get_transactions` (`type: "unapproved"`) includes P2P wallet transactions or unmatched bank-funded wallet outflows. Check `finance-review-profile.md` for wallet and common funding checking account names.

## 1. Normalize Payees

- Format every person payee consistently as `First Last` (Title Case; no usernames, handles, quotes, or embedded memos).
- Call `ynab_list_payees` first and reuse the existing normalized payee ID so duplicate payees are not created.
- For non-person organizations/businesses, use the clean organization name without appended notes.

## 2. Preserve & Audit Memos

- Copy the original payment message/note into the transaction `memo`.
- **Confirm with the user before finalizing** whenever the note is a single emoji, cryptic, blank, or looks like a joke/sarcastic label—confirm both the real description for the memo and the true category.

## 3. Categorize

- Assign the category based on the actual purchase or reimbursement and payee history.
- Reimbursements from friends for a shared expense (e.g., dinner or tickets) typically inflow back to that expense category so net spending reflects the household's share; client payments/general income go to `Inflow: Ready to Assign`.

## 4. Pair Bank-Funded Wallet Payments

When a wallet payment is funded from a linked bank account rather than an existing wallet balance:

1. **Keep the expense row inside the wallet account** with the normalized `First Last` payee, confirmed memo, and real category.
2. **Represent the funding checking-account row as a Transfer** from checking to the wallet account for the exact amount:
   - Whether creating via `ynab_create_transaction` or updating an existing checking import via `ynab_update_transaction` / `ynab_bulk_update_transactions`, set `payeeId` to the destination wallet account's `transfer_payee_id` from `ynab_list_accounts` (never a free-text `Transfer : ...` payee name).
3. Convert or deduplicate any raw checking-account wallet outflow import so the bank import is not duplicated.
4. Verify the resulting wallet account balance matches the real wallet balance (zeroing out when the wallet holds `$0`).
