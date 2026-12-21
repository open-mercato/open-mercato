---
spec: .ai/specs/2026-12-21-catalog-pricing-view-permission.md
---

## Separate `catalog.pricing.view` permission for catalog price reads (#11670)

Adds a data-only migration (`Migration20261221120000_catalog.ts`) with no schema changes.

- Introduces `catalog.pricing.view` (`dependsOn: ['catalog.products.view', 'currencies.view']`) and changes `catalog.pricing.manage.dependsOn` to `['catalog.pricing.view']`.
- Seeds `catalog.pricing.view` in `defaultRoleFeatures.admin` and `defaultRoleFeatures.employee`.
- Appends `catalog.pricing.view` to active `role_acls` and `user_acls` rows that already hold `catalog.pricing.manage`. Does **not** backfill from `catalog.products.view`.
- `GET /api/catalog/prices` now requires `catalog.pricing.view`, with deprecated bridge `legacyRequireFeatures: [['catalog.pricing.manage']]` (`earliest-removal=0.13.0`).
- `GET /api/catalog/products` keeps `catalog.products.view`, evaluates `catalog.pricing.view` (and the deprecated `catalog.pricing.manage` bridge until `0.13.0`) per product organization, and returns `pricing: null` with `omnibus` omitted when unauthorized.
- `/backend/catalog/prices`, the `Price` column on `/backend/catalog/products`, and the `Prices` column on `/backend/catalog/products/<id>` now require `catalog.pricing.view`.
- `catalog.list_prices` AI tool now requires `catalog.pricing.view`.

### Migration steps

- Run database migrations so existing `role_acls` and `user_acls` rows with `catalog.pricing.manage` receive `catalog.pricing.view`.
- Before `0.13.0`, update API keys and custom roles holding `catalog.pricing.manage` to also include `catalog.pricing.view`.
- Custom roles, user ACLs, or API keys holding only `catalog.products.view` (without `catalog.pricing.manage`) intentionally lose price visibility on upgrade; grant `catalog.pricing.view` explicitly to principals that should keep seeing prices.
