# Budget Refill & 6-Month Goal Funding

Read when Discovery finds any overspent category (`M` or `M-1`), credit card payment mismatch, or `M..M+6` goal/off-month adjustment needed. Check `finance-review-profile.md` for any designated monthly-increment exceptions.

## 1. Prerequisites: Zero Overspending & Aligned Credit Cards

Before funding goals, fix current (and prior) month integrity:

1. **Overspent categories**:
   - Call `ynab_plan_summary` for the current month `M` (and `M-1` if prior overspending is reducing `Ready to Assign`) to identify overspent categories.
   - Cover every negative category balance from `Ready to Assign` (or from an agreed source category if RTA is tight) so every category has `balance >= 0`.
2. **Credit Card Payment alignment**:
   - Compare every open credit card account from `ynab_list_accounts` against its Credit Card Payments category in `ynab_list_categories`.
   - For every open credit card paid in full, confirm the Credit Card Payment category's available `balance` equals the exact positive counterpart of the card account's working balance (`payment_available == -account_balance`). Resolve any shortfall or excess before funding future months.

## 2. Classify Every Active Goal

Inspect active categories from `ynab_list_categories` for `M` and `M+1` through `M+6` (and `ynab_list_months` for each month's `ready_to_assign`). Each active category with a goal falls into one of four buckets:

| Bucket | YNAB Goal Signature | Current Month (`M`) Rule | Future Months (`M+1` .. `M+6`) Rule |
|---|---|---|---|
| **Target Balance (`TB`)** | `goal_type == "TB"` | Refill so `balance == goal_target` (increase `budgeted` by `goal_target - balance` when `balance < goal_target`). | Budget **`$0`** (the refilled balance rolls forward automatically). |
| **Monthly `NEED`** | `goal_type == "NEED"`, `goal_cadence == 1` with monthly renewal (`goal_under_funded` equals the full `goal_target` when unfunded) | Fund to full `goal_target` (or higher if actual spending in `M` exceeded `goal_target` so `balance >= 0`). | Fund full **`goal_target`** in every month `M+1..M+6`. |
| **Monthly-increment Exceptions** | Designated in local household profile (e.g., tax / property-tax sinking funds) | Keep funded in **monthly increments** (YNAB's monthly installment so `goal_under_funded == 0`). | Keep funded in **monthly increments** across `M+1..M+6`. |
| **All other non-monthly `NEED`** | `goal_type == "NEED"` with `goal_cadence == 13` (annual) or multi-month renewal (quarterly, biennial bills/subscriptions—check `goal_target_date`, `goal_under_funded < goal_target`, and transaction history) | If due in `M` and not already covered by carried balance, fund full `goal_target` in `M`; otherwise `$0` in `M`. | Fund **full `goal_target` once in the single month it is due** (if due in `M+1..M+6` and not already covered by carried balance), and set **`$0` in all off-months**. |

For any other YNAB `goal_type` (`TBD`, `MF`, `DEBT`) or unrecognized cadence (such as weekly `goal_cadence == 2`), preserve existing monthly funding and ask the user how they want that category handled.

## 3. Non-Monthly Goal Rules & Edge Cases

1. **Clear stale fractional amounts in off-months**:
   - YNAB's auto-assign or earlier funding runs can leave fractional monthly amounts (e.g., `target / 3` or `target / 12`) budgeted in off-months for non-monthly goals.
   - For every non-monthly goal **other than designated monthly-increment exceptions**, set `budgeted = 0` in every off-month within `M+1..M+6` and place the full `goal_target` in the due month only.
2. **Avoid double-funding already-covered cycles**:
   - Check the category's carried `balance` entering its due month:
     - If `carried_balance >= goal_target` (and no expense has yet spent that balance for the current cycle), skip adding another full `goal_target` for the same cycle.
     - If an upcoming cycle falls inside `M+1..M+6` *after* the current cycle is expected to be spent (for example, a quarterly bill due in `M+1` and again in `M+4`), verify whether the current balance covers the first bill and fund the subsequent due month in full.
3. **Stale / past `goal_target_date` values**:
   - Some annual categories retain a past `goal_target_date` year in YNAB (even though the category still renews annually in that calendar month).
   - Check the category's transaction history (`ynab_get_transactions` by `categoryId`) to confirm the true renewal month and frequency (e.g., annual vs biennial), fund the real upcoming due month in `M..M+6`, and flag any stale target date in the Step 3 summary so the user can update the target date in YNAB if desired.
4. **Snoozed goals or no-goal categories**:
   - Respect snoozed goals (`ynab_plan_summary` omits snoozed goals from `underfunded`; mention in summary when noticed).
   - Categories without a goal only need funding to cover actual spending in `M` (`balance == 0`, never negative).

## 4. Solvency & Execution Check

1. Before presenting proposed edits, compute the net budget delta per month `M..M+6` and verify `Ready to Assign >= 0` in **every** month from `M` through `M+6` (remembering YNAB reduces RTA across future months when earlier months allocate more).
2. If `Ready to Assign` would go negative before reaching `M+6`, stop and show the user exactly how far RTA stretches (which months can be fully funded now and what shortfall remains) before proposing edits.
3. Present a compact month-by-month table showing only categories whose `budgeted` value will change (`Month | Category | Current Budgeted → Proposed Budgeted | Reason`), confirm with the user, and apply via `ynab_update_category_budget` (or `ynab_move_money` for same-month transfers).
4. Read back `ynab_list_months` and `ynab_list_categories` for `M..M+6` to verify every intended update landed cleanly and `Ready to Assign >= 0` everywhere.
