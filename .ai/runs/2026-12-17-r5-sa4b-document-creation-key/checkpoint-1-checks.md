# Checkpoint 1 — Steps 1.1–2.2

**Date:** 2026-12-17 (UTC)
**Runner:** local mode (no compose `app` container running), worktree `.ai/tmp/om-auto-create-pr-loop/r5-sa4b-document-creation-key-20261217-125841`, branch `feat/r5-sa4b-document-creation-key`
**Commits covered:** `fa2c1da98f`, `aa5cdcd812`, `ff05ab6a03`, `e96a66bc59`, `33becb8a16`, `80f3b181f2`, `c77e3e1463`

| Check | Result |
|-------|--------|
| `yarn workspace @open-mercato/core typecheck` | ✅ exit 0 |
| `yarn db:generate` | ✅ only `sales_document_creation_keys` kept; forms / query_index / wms drift migrations and their snapshot churn deleted; sales snapshot reduced to the one new table (+196 lines, no reordering) |
| `node scripts/generate-rls-table-inventory.mjs` | ✅ exactly one new inventory line |
| `yarn workspace @open-mercato/core test src/modules/sales` | ✅ 251 suites, 2951 passed (after adding `nativeUpdate` to the em mocks of `documents.convert-to-order.test.ts`, `quoteConvertNumber.test.ts` and `privacy.test.ts`) |
| New unit suites: `documents.creation-key.test.ts` (13), `documentCreationKeys.test.ts` (10), `documentCreationKeys.retire.test.ts` (7), `salesDocumentLookupService.test.ts` (+7) | ✅ |
| Real-PG (testcontainers `postgres:16`, own throwaway DB): `documents.creation-key.integration.test.ts` (18), `Migration20261217121758_sales_document_creation_keys.integration.test.ts` (1), `salesDocumentLookupService.integration.test.ts` (+2), `privacy.erase.integration.test.ts` (keyed rows) | ✅ all pass |

UI pass: skipped. The change has no UI.
