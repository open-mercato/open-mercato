---
spec: .ai/specs/2026-12-23-enricher-presence-guard.md
---

## `hasAnyWmsInventoryData` deprecated in favor of `ResponseEnricher.presenceGuard` (`earliest-removal=0.14.0`) (#14136)

No database migration required.

`wms.catalog-product-inventory` and `wms.catalog-variant-inventory` now use the framework-level `ResponseEnricher.presenceGuard` (`tables: ['wms_product_inventory_profiles', 'wms_inventory_balances']`) with automatic post-commit MikroORM write invalidation instead of manual existence caching.

- **Deprecated export (`earliest-removal=0.14.0`):** `hasAnyWmsInventoryData` in `@open-mercato/core/modules/wms/lib/inventoryRead` is kept intact for backward compatibility and annotated with `@deprecated Use ResponseEnricher.presenceGuard instead. earliest-removal=0.14.0`.
- **Action for downstream module authors:** Replace direct calls to `hasAnyWmsInventoryData` on response enrichers with declarative `presenceGuard: { tables: ['wms_product_inventory_profiles', 'wms_inventory_balances'], emptyValue: ... }` before `0.14.0`.
