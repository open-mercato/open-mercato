---
surface: "productCreateSchema, productUpdateSchema, variantCreateSchema, variantUpdateSchema, productBulkCreateRowSchema in packages/core/src/modules/catalog/data/validators.ts (FROZEN §1) and CATALOG_SKU_PATTERN in packages/core/src/modules/catalog/data/types.ts"
classification: FROZEN
waiver_by: "@pkarw"
spec: .ai/specs/2026-12-22-catalog-sku-invisible-formatting-validation.md
---

## Catalog SKU invisible formatting and separator validation (2026-12-22)

Continuing to accept Unicode Format characters (`\p{Cf}`, such as zero-width space `U+200B`, bidirectional override `U+202E`, and BOM `U+FEFF`) and Unicode Line/Paragraph Separators (`\p{Zl}` `U+2028`, `\p{Zp}` `U+2029`) in product and variant SKUs allows visually indistinguishable duplicate SKUs (`ABC` vs `ABC\u200B`) to bypass per-organization SKU uniqueness checks and spoof SKU values in backoffice views, orders, invoices, and integrations (CWE-1007 / CWE-172, #13419). A deprecation bridge or opt-in toggle that keeps accepting these characters would leave the uniqueness-bypass and spoofing vector exploitable throughout the entire deprecation window.

The shared SKU validator and all catalog write schemas and forms now reject `\p{Cf}`, `\p{Zl}`, and `\p{Zp}` before trimming with HTTP `400` (`catalog.products.validation.skuFormat`) while preserving all visible characters, normal spaces, length bounds, and ordinary ASCII surrounding whitespace trimming. Existing stored SKUs remain readable, API updates that omit `sku` continue to succeed, and backend product/variant edit forms omit unchanged SKUs from validation and update payloads so unrelated edits are not blocked. Clients must sanitize invisible formatting and separator characters before sending SKU writes; operators can audit existing stored SKUs and clean up any affected records using the guidance in the [upgrade note](../unreleased/2026-12-22-catalog-sku-invisible-formatting.md).

Deprecation steps 1–3 are waived under the Emergency Security Exception by core-team maintainer `@pkarw` on 2026-12-22 (independent core-team PR review/approval remains required on the replacement PR). See the [upgrade note](../unreleased/2026-12-22-catalog-sku-invisible-formatting.md) and [compatibility rationale](../../.ai/specs/2026-12-22-catalog-sku-invisible-formatting-validation.md#migration--backward-compatibility).
