---
pr: 12786
spec: .ai/specs/2026-04-15-wms-roadmap.md
---

## WMS inventory balance and catalog variant organization scoping (#12786, supersedes #12470, GHSA-vcgm-vwq6-v4ff)

WMS inventory commands (`wms.inventory.receive`, `wms.inventory.adjust`, `wms.inventory.move`, `wms.inventory.cycle_count`, ASN receiving, and putaway) now enforce both `tenantId` and `organizationId` directly in the SQL/ORM query predicates for:

- `findExactBalanceForUpdate` (`InventoryBalance` row locks)
- `requireWarehouse` (`Warehouse` row locks)
- `requireLocation` (`WarehouseLocation` lookups)
- `asn.ts` and `putaway.ts` staging balance and open/cancelled `PutawayTask` lookups
- `balanceBucketCreateLockKey` advisory locks (now keyed by `(tenantId, organizationId, warehouseId, locationId, catalogVariantId, lotId, serialNumber)`)
- New balance-bucket creation via `loadScopedCatalogProductId`, which requires an active `catalog_product_variants` row in the same `(tenantId, organizationId)` scope (returning HTTP `422` when missing or belonging to another organization/tenant).

Authorized stock relocation (`wms.inventory.move`) of an existing scoped source balance into an empty location continues to work even if the catalog variant was subsequently deleted.

### Action required

- Ensure any callers invoking WMS receive/adjust/cycle-count commands pass a `catalogVariantId` that exists in the same `(tenantId, organizationId)` scope as the target warehouse.
- No database migration is required.
