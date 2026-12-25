# Tracking & Investment Account Valuations

Read when an open `on_budget: false` tracking/investment account has a newly due/archived statement OR its latest YNAB valuation predates the latest statement/current cycle. Check `finance-review-profile.md` for explicit contribution-tracking conventions.

## 1. Archive New Documents

- Download and archive any newly available statements, trade/conversion confirmations, notices, or tax forms not yet archived per [`references/archive-and-reconciliation.md`](archive-and-reconciliation.md) (filing IRS tax forms under `<taxes_root>/<TaxYear>/Forms/`, or `Property/` for Form 1098, when configured).

## 2. Compute & Post Valuation Adjustment

For each open tracking account in scope:

1. Read the latest statement ending value (or current upstream portfolio valuation if mid-month and no newer statement exists yet) and compare it to the YNAB account's current `balance`.
2. Inspect the account's recent YNAB transaction history (`ynab_get_transactions` by `accountId`) to match its convention:
   - If the account records explicit statement contributions/interest separately (per `finance-review-profile.md` or historical rows), present, confirm, and log any missing contribution transactions first (reusing the matching historical payee/memo format).
3. Compute `delta = upstream_value - current_ynab_balance_after_contributions`.
4. If `delta != 0`, present, confirm, and create a cleared, approved adjustment transaction via `ynab_create_transaction`:
   - `payeeId` / `payeeName`: `Market Value Adjustment` (reuse existing payee ID via `ynab_list_payees`)
   - `date`: statement ending date (or today's date for a mid-month valuation check)
   - `amount`: `delta` (positive for gains, negative for losses)
   - `cleared`: `cleared`, `approved`: `true`
   - `memo`: `YYYY-MM-DD <Provider> statement ending value $X,XXX.XX` (or `YYYY-MM-DD <Provider> valuation $X,XXX.XX` if mid-month)
5. Verify the post-adjustment YNAB balance equals the exact upstream value to the cent.
