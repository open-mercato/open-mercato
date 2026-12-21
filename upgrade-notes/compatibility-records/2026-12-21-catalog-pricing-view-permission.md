## Catalog pricing read permission (`catalog.pricing.view`) (2026-12-21)

- **Surfaces:** `packages/core/src/modules/catalog/acl.ts`, `GET /api/catalog/prices`, `GET /api/catalog/products`, `/backend/catalog/prices`, `catalog.list_prices` AI tool, and `ProductVariantsDataTable` props.
- **Classification:** Additive ACL feature ID (`catalog.pricing.view`), additive optional prop (`showPricesColumn?: boolean`, default `true`), and intentional narrowing of price read surfaces to `catalog.pricing.view` (issue #11670).
- **Bridge (`earliest-removal=0.13.0`):** `GET /api/catalog/prices` accepts `legacyRequireFeatures: [['catalog.pricing.manage']]`, `GET /api/catalog/products` honors `catalog.pricing.manage` per organization for price/omnibus decoration during `0.12.x`, and `Migration20261221120000_catalog.ts` appends `catalog.pricing.view` to active `role_acls`/`user_acls` rows holding `catalog.pricing.manage`.
- **Intentional behavior change:** Principals with only `catalog.products.view` (such as copywriter roles) no longer receive `pricing`/`omnibus` payloads on `GET /api/catalog/products`, receive `403` on `GET /api/catalog/prices`, and do not see price columns or `/backend/catalog/prices`.
- **Spec:** `.ai/specs/2026-12-21-catalog-pricing-view-permission.md`.
