---
pr: 14113
spec: .ai/specs/2026-12-23-catalog-legacy-option-schema-bounds.md
---

## Enforce option schema limits on legacy catalog product metadata (#14113)

No database migration.

`productCreateSchema`, `productUpdateSchema`, `productBulkCreateRowSchema`, and `productsBulkCreateSchema` (`packages/core/src/modules/catalog/data/validators.ts`), along with `POST /api/catalog/products`, `PUT /api/catalog/products`, and `POST /api/catalog/products/bulk-create`, now enforce the same bounds on legacy `metadata.optionSchema` and `metadata.option_schema` arrays that already apply to the top-level `optionSchema` field:

- At most **64** options per product.
- At most **200** values per option.
- At most **255** characters per trimmed option title or value label.
- At most **150** characters for the slugified code derived from an option title or value label.

Requests exceeding these limits now return HTTP `400` with localized `catalog.products.validation.legacyOptionSchema.*` validation errors and exact issue paths before database persistence, row locking, or bulk-job queueing. Option-code normalization in `packages/core/src/modules/catalog/commands/products.ts` also delegates to the linear-time `slugify` helper while preserving existing option codes verbatim.

- **Clients.** Prefer the structured top-level `optionSchema` field over legacy `metadata.optionSchema` / `metadata.option_schema` arrays. Integrations still sending legacy metadata arrays must keep option counts (`<= 64`), value counts (`<= 200`), trimmed titles/labels (`<= 255` characters), and derived slug codes (`<= 150` characters) within bounds, and handle HTTP `400` validation responses (including `errors[]` on `POST /api/catalog/products/bulk-create`). Valid legacy payloads within those limits, non-array metadata values, and unrelated `metadata` keys continue to work unchanged.
- **Operators.** No database migration or configuration change is required. Existing stored products remain readable and editable; updates that do not submit oversized legacy `metadata.optionSchema` / `metadata.option_schema` arrays succeed unchanged. After deploying, monitor access logs for new HTTP `400` responses on `POST`/`PUT /api/catalog/products` and `POST /api/catalog/products/bulk-create` to identify any legacy integration sending oversized option arrays. Previously logged oversized product-write action payloads will fail if redone.

Deprecation steps 1–3 are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-23-catalog-legacy-option-schema-bounds.md) and [compatibility rationale](../../.ai/specs/2026-12-23-catalog-legacy-option-schema-bounds.md#migration--backward-compatibility).
