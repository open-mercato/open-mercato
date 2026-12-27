---
spec: .ai/specs/2026-12-22-catalog-sku-invisible-formatting-validation.md
---

## Reject invisible Unicode formatting and line separators in catalog SKUs (#13419)

No database migration.

Product and variant SKU validation in `packages/core/src/modules/catalog/data/validators.ts` (`productCreateSchema`, `productUpdateSchema`, `variantCreateSchema`, `variantUpdateSchema`, `productBulkCreateRowSchema`), `CATALOG_SKU_PATTERN`, and backend catalog forms now rejects invisible Unicode formatting characters (`\p{Cf}`, e.g. zero-width space `U+200B`, bidirectional override `U+202E`, BOM `U+FEFF`) and Unicode line/paragraph separators (`\p{Zl}` `U+2028`, `\p{Zp}` `U+2029`) before trimming.

Visible SKU formats (including `/`, `+`, `#`, spaces, and accented characters), the `191`-character limit, and ordinary surrounding ASCII whitespace trimming are preserved.

- **Clients.** Strip invisible formatting characters (`\p{Cf}`) and Unicode line/paragraph separators (`\p{Zl}`, `\p{Zp}`) before calling `POST`/`PUT /api/catalog/products` or `/api/catalog/variants`. Requests containing those characters now return HTTP `400` with the translated `catalog.products.validation.skuFormat` message on field `sku`. Update requests that omit `sku` remain accepted so unrelated edits on existing records continue to succeed.
- **Operators.** Existing stored SKUs remain readable and do not block unrelated edits in the backend product or variant forms (unchanged SKUs are omitted from edit validation and update payloads). To audit existing stored SKUs for invisible formatting or separator characters, inspect `catalog_products.sku` and `catalog_product_variants.sku` for code points in `U+200B..U+200F`, `U+2028..U+202E`, `U+2060..U+206F`, and `U+FEFF` (e.g. `sku ~ '[\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]'`) and normalize any affected records before re-saving their SKU values.

Deprecation steps 1–3 are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-22-catalog-sku-invisible-formatting.md) and [compatibility rationale](../../.ai/specs/2026-12-22-catalog-sku-invisible-formatting-validation.md#migration--backward-compatibility).
