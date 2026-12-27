---
pr: 14113
surface: "productCreateSchema, productUpdateSchema, productBulkCreateRowSchema, productsBulkCreateSchema in packages/core/src/modules/catalog/data/validators.ts (FROZEN §1) and POST/PUT /api/catalog/products, POST /api/catalog/products/bulk-create (STABLE §7)"
classification: FROZEN
waiver_by: "@pkarw"
spec: .ai/specs/2026-12-23-catalog-legacy-option-schema-bounds.md
---

## Catalog legacy option schema metadata bounds (2026-12-23)

Continuing to accept unbounded legacy `metadata.optionSchema` and `metadata.option_schema` arrays in `productCreateSchema`, `productUpdateSchema`, and `productBulkCreateRowSchema` allowed authenticated callers with `catalog.products.manage` to bypass all modern `optionSchema` count and length limits, triggering quadratic ReDoS in option-code slugification and arbitrary CPU/memory/JSONB amplification across single and up to 2,000-row bulk product writes (`CWE-1333`, `CWE-770`, #13925). A deprecation bridge, config flag, or opt-in toggle that keeps accepting unbounded legacy arrays would leave the resource-exhaustion vector exploitable throughout the entire deprecation window.

Only legacy array payloads under `metadata.optionSchema` / `metadata.option_schema` exceeding the modern `optionSchema` limits (64 options, 200 values per option, 255-character trimmed title/label, 150-character derived code) are newly rejected with HTTP `400` and localized `catalog.products.validation.legacyOptionSchema.*` messages before persistence or job queueing. Valid legacy arrays within those limits, non-array values, arbitrary other `metadata` fields, and existing stored products remain unaffected. Clients should migrate to the structured `optionSchema` field or stay within the documented limits; operators require no database migration or configuration change and can review logs for HTTP `400` responses from legacy integrations.

Deprecation steps 1–3 are waived under the Emergency Security Exception by core-team maintainer `@pkarw` on 2026-12-23. See the [upgrade note](../unreleased/2026-12-23-catalog-legacy-option-schema-bounds.md) and [compatibility rationale](../../.ai/specs/2026-12-23-catalog-legacy-option-schema-bounds.md#migration--backward-compatibility).
