# Catalog Option Schema Slug ReDoS Fix & Legacy Metadata Bounds

**Date:** 2026-12-23
**Issue:** #13925
**PR:** #14113
**Module:** `packages/core/src/modules/catalog`

## Problem

When a catalog product is created or updated, option titles and choice labels are converted into option codes via `slugifyCode` in `packages/core/src/modules/catalog/commands/products.ts`. Two defects combined into a cross-tenant denial-of-service vector:

1. `slugifyCode` trimmed leading and trailing dashes using `/(?:^-+|-+$)/g`, which backtracks quadratically on long runs of dashes (`O(n^2)`), blocking the shared Node.js event loop for all tenants.
2. Legacy `metadata.optionSchema` and `metadata.option_schema` arrays bypassed all option-count, choice-count, label-length, and code-length limits enforced on the modern `optionSchema` field because `metadataSchema` accepts any `Record<string, unknown>`. Even with linear-time slugification, unbounded legacy option arrays allow an authenticated caller with `catalog.products.manage` to amplify CPU, memory, and JSONB persistence across single writes and up to 2,000-row bulk-create batches (`CWE-1333`, `CWE-770`).

## Design

- **Linear-time slugification (`packages/core/src/modules/catalog/commands/products.ts`):**
  - Delegate `slugifyCode` to the shared linear-time `slugify` helper (`@open-mercato/shared/lib/slugify`), preserving existing generated option codes verbatim (including internal repeated dashes such as `a---b` -> `a---b`).
- **Bounded legacy metadata validation (`packages/core/src/modules/catalog/data/validators.ts`):**
  - Extract shared constants matching the modern `optionSchema` limits: `OPTION_SCHEMA_MAX_OPTIONS = 64`, `OPTION_SCHEMA_MAX_CHOICES = 200`, `OPTION_SCHEMA_MAX_LABEL_LENGTH = 255`, and `OPTION_SCHEMA_MAX_CODE_LENGTH = 150`.
  - Enforce these bounds on both `metadata.optionSchema` and `metadata.option_schema` arrays via `productLegacyOptionSchemaRefinement` on `productCreateSchema`, `productUpdateSchema`, and `productBulkCreateRowSchema` (including when `optionSchema` is empty or `metadata.optionSchema` is `null`).
  - Route every custom validation issue through `params: { i18nKey, i18nFallback }` (`catalog.products.validation.legacyOptionSchema.*`) so `makeCrudRoute`'s `translateZodIssues` and `POST /api/catalog/products/bulk-create` return localized errors with exact field paths.
- **Translations (`packages/core/src/modules/catalog/i18n/{de,en,es,ko,pl}.json`):**
  - Add localized messages for all six `catalog.products.validation.legacyOptionSchema.*` validation keys across all five supported catalog locales.

## Migration & Backward Compatibility

- **Affected contract surfaces:**
  - `productCreateSchema`, `productUpdateSchema`, `productBulkCreateRowSchema`, and `productsBulkCreateSchema` in `packages/core/src/modules/catalog/data/validators.ts` (**FROZEN §1** `data/validators.ts` Zod schema exports).
  - `POST /api/catalog/products`, `PUT /api/catalog/products`, and `POST /api/catalog/products/bulk-create` (**STABLE §7** API route behavior).
- **Emergency Security Exception (`BACKWARD_COMPATIBILITY.md`):**
  - Accepting unbounded arrays and arbitrarily long titles/labels under legacy `metadata.optionSchema` / `metadata.option_schema` is itself the input-amplification and ReDoS reachability vulnerability (`CWE-1333` / `CWE-770`, #13925). Retaining a deprecation bridge, feature flag, or opt-in toggle that continues to accept unbounded legacy arrays would keep the resource-exhaustion vector exploitable throughout the entire deprecation window.
  - Only legacy array payloads exceeding the existing modern `optionSchema` limits (64 options, 200 values per option, 255-character trimmed title/label, 150-character derived code) are newly rejected with HTTP `400`.
  - Valid legacy `metadata.optionSchema` / `metadata.option_schema` arrays within those bounds, non-array values under those keys, all other arbitrary `metadata` properties, and the modern `optionSchema` contract remain unchanged.
  - Existing stored products remain readable and editable; updates that omit or stay within bounds for legacy option metadata succeed unchanged.
- **Records:** See [upgrade note](../../upgrade-notes/unreleased/2026-12-23-catalog-legacy-option-schema-bounds.md) and [security exception record](../../upgrade-notes/security-exceptions/2026-12-23-catalog-legacy-option-schema-bounds.md).

## Test Coverage

- **Unit tests:**
  - `packages/core/src/modules/catalog/data/__tests__/validators.legacyOptionSchema.test.ts` (32,000-dash rejection speed, exact issue paths, localized `i18nKey` translation in English and Polish, option/value/label/code bounds, fallback bypasses, valid controls across create/update/bulkCreateRow)
  - `packages/core/src/modules/catalog/commands/__tests__/products.create.test.ts` (fast rejection before `em.create`, exact Zod issue path, preserved slug outputs)
  - `packages/core/src/modules/catalog/commands/__tests__/products.update.test.ts` (fast rejection before `em.findOne` / row lock, exact Zod issue path)
  - `packages/core/src/modules/catalog/api/__tests__/bulk-create.route.test.ts` (HTTP `400` localized error response before queueing on both legacy keys)
- **Integration tests:**
  - `packages/core/src/modules/catalog/__integration__/TC-CAT-13925-legacy-option-schema-bounds.spec.ts` (authenticated `POST`/`PUT /api/catalog/products` and `POST /api/catalog/products/bulk-create` with both `metadata.optionSchema` and `metadata.option_schema`, rejection before persistence, valid legacy controls, bulk-job per-row failure handling, and wrong-scope / missing-permission denial)

## Changelog

- 2026-12-23: Replace quadratic regex in `slugifyCode` with linear-time `slugify`, bound legacy `metadata.optionSchema` / `metadata.option_schema` in product validators, localize validation errors across all five locales, add API integration test `TC-CAT-13925`, and document Emergency Security Exception (#13925, #14113).
