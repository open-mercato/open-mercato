## WMS: "All warehouses" low-stock list and KPIs use the variant's total stock

No database migration. No response shape changes.

- **Behaviour change.** With no `warehouseId`, `GET /api/wms/inventory/balances?lowStock=belowReorder|belowSafety` and the operational dashboard Low stock / Reorder critical KPIs now compare a variant's total available stock across warehouses with its reorder point and safety stock, and count each variant once. Before, each warehouse was compared on its own, so the list could return more rows and the KPIs could be higher.
- Pass `warehouseId` to evaluate a single warehouse; that path is unchanged.
