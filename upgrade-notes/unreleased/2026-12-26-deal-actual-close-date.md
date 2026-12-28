---
spec: .ai/specs/2026-11-24-deal-actual-close-date.md
---

## Actual deal close dates and company totals (#14377)

Apply the Customers migration `Migration20261226111500_customers_deal_closed_at` before deploying the new runtime. It adds a nullable timestamp and a partial index. Leave them in place if you roll back the runtime.

Deals closed before this migration have an unknown close date. They remain visible in unbounded queries. Period totals, rankings and sales-cycle durations exclude unknown dates, so prior reports can show fewer closures. Editing a deal does not supply a missing date. Reopening and closing it again records a new date.

Use `actualClosedAt` on `GET /api/customers/deals/:id/stats`. A null value means the actual date is unknown. The deprecated stats field `closedAt` falls back to the last modification time and remains available through at least one minor release (earliest removal 0.14.0). Deal detail and map results use nullable `closedAt`. The list uses `closed_at`. List, map and aggregate queries accept inclusive ISO timestamps in `closedAtFrom` and `closedAtTo`.

Company detail returns `kpis.activeDealsBreakdown` and `kpis.ltvBreakdown`. Each includes a `totals` array of `{ currencyCode, amount }` decimal-string amounts and a `missingCurrencyCount`. A mixed or incomplete total has a null legacy scalar. Quarterly deal rank compares wins in the same currency.
