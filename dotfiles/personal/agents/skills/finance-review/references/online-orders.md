# Itemized Online Orders (e.g., Amazon)

Read when `ynab_get_transactions` (`type: "unapproved"`) contains unreviewed itemized retailer charges or refunds. Check `finance-review-profile.md` for household accounts and local order rollup paths.

## 1. Inspect Order History in the Browser

1. Identify which household retailer account(s) have unreviewed charges or refunds.
2. Open order history (e.g., `https://www.amazon.com/gp/css/order-history`) with `terminal-browser open <url> --split right` and let the user sign in (open a fresh tab or switch accounts when multiple household accounts apply).
3. Match each YNAB charge or refund by exact dollar amount and date against order shipments/invoices. Retailers often split one order into multiple shipment charges or combine orders into one charge—check **Invoice / Payment transactions** on the order details page when totals do not match 1:1.
4. Run `terminal-browser action done` once all needed order details are captured (unless continuing directly to another portal).

## 2. Write Item Memos & Categorize / Split

- Set `memo` to a brief, comma-separated list of the items in that charge, trimming redundant listing fluff while keeping enough detail to recognize each item later.
- If all items belong to one category, assign `categoryId` directly using household rules from `finance-review-profile.md`.
- If items span multiple categories, split the transaction per [`references/transactions.md`](transactions.md) (proportional tax/shipping when not itemized per line, per-split item memos, combined short item list on the parent `memo`).

## 3. Update Local Order Rollups (If Tracked)

- Append newly captured orders (deduped by Order ID / shipment) to the archive rollup CSV/JSON paths specified in `finance-review-profile.md`.
