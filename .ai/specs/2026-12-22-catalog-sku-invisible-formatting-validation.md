# Catalog SKU Invisible Formatting & Separator Validation

**Date:** 2026-12-22
**Issue:** #13419 (follow-up to #13409, originally implemented in #13487)
**Module:** `packages/core/src/modules/catalog`

## Problem

After #13409, catalog SKUs validated against `CATALOG_SKU_PATTERN = /^[^\p{Cc}]*$/u`, which rejected Unicode control characters (`\p{Cc}`) only. Invisible Unicode format characters (`\p{Cf}`, such as zero-width space `U+200B`, bidirectional override `U+202E`, and BOM `U+FEFF`) and Unicode line/paragraph separators (`\p{Zl}` `U+2028`, `\p{Zp}` `U+2029`) remained accepted.

This created two integrity and security issues:

1. Visually identical SKUs (`ABC` vs `ABC\u200B` or `\uFEFFABC`) bypassed per-organization SKU uniqueness checks and caused spoofing in backoffice tables, orders, invoices, and external integrations.
2. `U+2028` and `U+2029` introduced line breaks despite the validation rule disallowing line breaks, and `String.prototype.trim()` stripped leading/trailing `U+FEFF`, `U+2028`, and `U+2029` silently before validation on forms that trimmed first.

## Design

- **Shared validation rule (`packages/core/src/modules/catalog/data/types.ts`):**
  - Narrow `CATALOG_SKU_PATTERN` to `/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u`.
  - Export `isCatalogSkuFormatValid(value)` which rejects `[\uFEFF\p{Zl}\p{Zp}]` anywhere in the raw input (preventing `.trim()` from silently stripping leading/trailing disallowed invisible separators) and validates `CATALOG_SKU_PATTERN.test(value.trim())` so ordinary leading/trailing ASCII whitespace continues to trim cleanly.
  - Export `isUnchangedCatalogSku(currentSku, initialSku)` so edit editors can preserve existing stored legacy SKUs on unrelated edits.
- **API write schemas (`packages/core/src/modules/catalog/data/validators.ts`):**
  - `skuSchema` validates `isCatalogSkuFormatValid` before `.trim().min(1).max(CATALOG_SKU_MAX_LENGTH)`, emitting the translated `catalog.products.validation.skuFormat` error on `productCreateSchema`, `productUpdateSchema`, `variantCreateSchema`, `variantUpdateSchema`, and `productBulkCreateRowSchema`.
- **Backend product & variant forms:**
  - Product create wizard validates both product `sku` and each variant draft's raw `sku` before trimming or creating the product, displaying inline field errors.
  - Standalone variant create and edit forms validate raw `values.sku` before trimming or calling the API, displaying inline `errors.sku`.
  - Product edit and variant edit forms omit unchanged `sku` values from validation and PUT payloads so administrators can still save unrelated fields on records whose previously saved SKU contains newly disallowed characters.
- **Translations:** Updated `catalog.products.validation.skuFormat`, `catalog.products.create.skuHelp`, and added `catalog.products.validation.skuMaxLength` across all five catalog locales (`en`, `pl`, `de`, `es`, `ko`).

## Migration & Backward Compatibility

- **Affected contract surface:** `packages/core/src/modules/catalog/data/validators.ts` (`productCreateSchema`, `productUpdateSchema`, `variantCreateSchema`, `variantUpdateSchema`, `productBulkCreateRowSchema` — FROZEN §1 `data/validators.ts` Zod schema exports) and `CATALOG_SKU_PATTERN` in `packages/core/src/modules/catalog/data/types.ts`.
- **Emergency Security Exception (`BACKWARD_COMPATIBILITY.md`):** Accepting `\p{Cf}`, `\p{Zl}`, and `\p{Zp}` in SKUs is itself the uniqueness-bypass and visual-spoofing flaw (CWE-1007 / CWE-172). Keeping a deprecation bridge, toggle, or legacy acceptance branch would leave visually indistinguishable duplicate SKUs writable throughout the deprecation window. Only characters in `\p{Cf}`, `\p{Zl}`, and `\p{Zp}` are newly rejected; all visible characters, spaces, `/`, `+`, `#`, Unicode letters, length limit (`191`), and ordinary surrounding ASCII whitespace trimming are preserved.
- **Existing stored records:** No database migration is performed and existing records remain readable. API updates that omit `sku` succeed unchanged, and both product and variant edit forms omit unchanged SKUs from validation and update payloads so unrelated edits are not blocked. Changing a SKU to a value containing disallowed characters returns HTTP `400` (`catalog.products.validation.skuFormat`).
- **Records:** See [upgrade note](../../upgrade-notes/unreleased/2026-12-22-catalog-sku-invisible-formatting.md) and [security exception record](../../upgrade-notes/security-exceptions/2026-12-22-catalog-sku-invisible-formatting.md).

## Test Coverage

- Unit tests:
  - `packages/core/src/modules/catalog/data/__tests__/validators.sku.test.ts` (API schemas, product form schema including variant drafts, edit-mode unchanged SKU helper, variant SKU helpers)
  - `packages/core/src/modules/catalog/components/products/__tests__/variantPricePages.test.tsx` (standalone variant create/edit raw SKU rejection before trimming + inline alert + unchanged legacy SKU preservation)
  - `packages/core/src/modules/catalog/api/__tests__/products.route.test.ts` & `packages/core/src/modules/catalog/api/__tests__/variants.route.sku.test.ts` (translated HTTP 400 rejection on product and variant write endpoints)
- Integration tests:
  - `packages/core/src/modules/catalog/__integration__/TC-CAT-13419-sku-invisible-format-validation.spec.ts` (API create/update for products and variants + backend product and variant form rejection and unchanged-SKU edit path)

## Changelog

- 2026-12-20: Initial implementation rejecting `\p{Cf}`, `\p{Zl}`, `\p{Zp}` in `CATALOG_SKU_PATTERN` and product form (#13487).
- 2026-12-22: Added raw pre-trim validation for standalone variant forms and wizard variant drafts, inline variant SKU error rendering, unchanged-SKU omission on product/variant edit forms, route/UI/integration tests, and Emergency Security Exception documentation.
