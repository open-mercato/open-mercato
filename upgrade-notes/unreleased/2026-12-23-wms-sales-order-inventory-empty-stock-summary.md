---
spec: .ai/specs/2026-12-23-enricher-presence-guard.md
---

## `wms.sales-order-inventory` returns `stockSummary: []` on empty WMS scopes (#14136)

No breaking database migration (this PR adds only a concurrent index on `sync_external_id_mappings`).

`wms.sales-order-inventory` now adopts `ResponseEnricher.presenceGuard` across `wms_inventory_reservations`, `wms_inventory_balances`, `wms_warehouses`, `wms_sales_order_warehouse_assignments`, and `wms_asns`.

- **Behavior change on empty WMS scopes:** When an organization has zero active rows across all 5 WMS tables and the `wms_integration_sales_order_inventory` toggle is enabled, `GET /api/sales/orders` now short-circuits before querying `sales_order_line` and returns `EMPTY_ENRICHMENT` (`_wms.stockSummary: []`) instead of synthesizing `{ catalogVariantId, available: '0', reserved: '0' }` entries per order-line variant. This eliminates all 6/6 WMS enricher queries on empty WMS scopes and matches `wms.catalog-product-inventory` (#13709).
- **UI & existing widgets:** Both built-in sales order stock widgets (`order-items-stock-column` and `sales-order-stock-context`) already handle `stockSummary: []` cleanly.
- **Action for downstream consumers:** API clients inspecting `_wms.stockSummary` on organizations where WMS has no warehouses, balances, reservations, assignments, or ASNs should treat an empty array `[]` as "no WMS inventory configured".
