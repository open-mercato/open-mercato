---
spec: .ai/specs/2026-12-21-catalog-pricing-view-permission.md
---

## Separate `catalog.pricing.view` permission for catalog price reads (#11670)

Adds a data-only migration (`Migration20261221120000_catalog.ts`) with no schema changes.

- Introduces `catalog.pricing.view` (`dependsOn: ['catalog.products.view', 'currencies.view']`) and changes `catalog.pricing.manage.dependsOn` to `['catalog.pricing.view']`.
- Seeds `catalog.pricing.view` in `defaultRoleFeatures.admin` and `defaultRoleFeatures.employee`.
- Appends `catalog.pricing.view` to active `role_acls` and `user_acls` rows that already hold `catalog.pricing.manage`. Does **not** backfill from `catalog.products.view`.
- `GET /api/catalog/prices` now requires `catalog.pricing.view`, with deprecated bridge `legacyRequireFeatures: [['catalog.pricing.manage']]` (`earliest-removal=0.13.0`). Note: during `0.12.x`, the generic route dispatcher's legacy bridge (`checkFeatureSetsWithLegacy`) evaluates `catalog.pricing.manage` independently of `entry.overrides.acl.features['catalog.pricing.view'] = null`; the per-org helper used by `GET /api/catalog/products`, `GET /api/catalog/offers`, and catalog AI tools honors `null` overrides immediately.
- `GET /api/catalog/products` keeps `catalog.products.view`, evaluates `catalog.pricing.view` (and the deprecated `catalog.pricing.manage` bridge until `0.13.0`) per product organization, and returns `pricing: null` with `omnibus` omitted when unauthorized (including exports via `afterList`).
- `GET /api/catalog/offers` evaluates `catalog.pricing.view` (and the deprecated `catalog.pricing.manage` bridge until `0.13.0`) per offer organization, returning `prices: []`, `productChannelPrice: null`, and `productDefaultPrices: []` when unauthorized.
- `GET /api/catalog/price-kinds` adds `catalog.pricing.view` to `PRICE_KINDS_READ_FEATURES`.
- Catalog AI tools enforce `catalog.pricing.view` using `api_key:<principalApiKeyId>` for API-key-authenticated callers (and `userId` otherwise): `catalog.list_prices` sets `requiredFeatures: ['catalog.pricing.view']` (no `legacyRequiredFeatures`; existing DB roles receive the grant via `Migration20261221120000_catalog.ts`); `catalog.get_product`, `catalog.get_product_bundle`, and `catalog.list_selected_products` omit prices when unauthorized; `catalog.search_products` blocks `priceMin`/`priceMax` filtering when unauthorized.
- Message object variant previews (`loadCatalogVariantPreview`) now receive `grantedFeatures` on `LoadContext` (additive optional field) and omit price metadata unless `catalog.pricing.view` (or the deprecated `catalog.pricing.manage` bridge) is granted.
- `/backend/catalog/prices`, the `Price` column on `/backend/catalog/products`, and the `Prices` column on `/backend/catalog/products/<id>` now require `catalog.pricing.view`.

### Migration steps

- Run database migrations so existing `role_acls` and `user_acls` rows with `catalog.pricing.manage` receive `catalog.pricing.view`.
- Before `0.13.0`, update API keys and custom roles holding `catalog.pricing.manage` to also include `catalog.pricing.view`.
- Custom roles, user ACLs, or API keys holding only `catalog.products.view` (or `sales.channels.manage` on `GET /api/catalog/offers`) without `catalog.pricing.view` or `catalog.pricing.manage` intentionally lose price visibility on upgrade; grant `catalog.pricing.view` explicitly to principals that should keep seeing prices.
