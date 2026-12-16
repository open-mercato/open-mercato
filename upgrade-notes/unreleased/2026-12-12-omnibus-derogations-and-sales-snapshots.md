---
pr: 9372
spec: .ai/specs/2026-06-30-omnibus-price-tracking.md
---

## Omnibus member-state derogations and the order/quote line snapshot (#9372)

The catalog and sales migrations complete the Omnibus feature.

- `catalog` (`Migration20261015120000_catalog`) adds `catalog_products.omnibus_exempt` (default
  `false`), `catalog_products.first_listed_at` and `catalog_product_variants.omnibus_exempt` (null =
  inherit the product). It **backfills `first_listed_at` from `created_at`** for existing products, so
  the new-arrival rule can apply to them; adjust the date on products that were on the market earlier.
- `sales` adds nullable references and disclosures to order and quote lines. The sales line API
  returns `omnibus_reference_net` and `omnibus_reference_gross` as `{ amount: string, currencyCode: string }`
  or `null`. The promotion anchor, applicability reason and personalization fields record what the
  buyer was shown. Existing lines from a main-branch deployment have no snapshot.
- For installations that used the earlier PR schema, `Migration20261120010000_sales_omnibus_exact_decimal`
  widens the original numeric columns. `Migration20261209120000_sales_omnibus_reference_money`
  retains those exact amounts and pairs them with each line's currency code and the precision
  configured in its tenant and organization at migration time. Verify historical line currencies
  and precision before upgrading a preview installation. A populated reference without a matching
  currency stops the migration. Restore the scoped currency and rerun the migration.

`PATCH /api/catalog/config/omnibus` now **accepts** the per-channel rules `progressiveReductionRule`,
`progressiveMaxGapDays`, `perishableGoodsRule` (`standard` | `exempt` | `last_price`), `newArrivalRule`
(`standard` | `shorter_window`) and `newArrivalsLookbackDays`, which it previously rejected with
`omnibus_derogation_not_supported`. Every rule defaults to the standard window, so a stored
configuration resolves exactly as before until a rule is set.

**Action for operators:** apply the migrations; enable a derogation on a channel only when that
member state has adopted it, and mark perishable products (or variants) in the product form.
