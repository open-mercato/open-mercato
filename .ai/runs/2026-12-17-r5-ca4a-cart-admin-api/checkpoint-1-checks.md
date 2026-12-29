# Checkpoint 1 — Steps 1.1–1.5

**When:** 2026-12-17T15:56:28Z
**Runner:** local mode (no compose app container)
**Head:** 696e6bf16d

| Command | Result |
|---|---|
| `yarn db:generate` (Step 1.1) | only `Migration20261217154618_cart.ts` kept (column + two indexes); unrelated communication_channels/forms/query_index/wms output deleted |
| `node scripts/money-check-new-code.mjs --base origin/main` | clean, 1 allowlisted (the generated column) |
| `yarn workspace @open-mercato/cart test` | 47 suites pass (11 real-PG suites skipped without OM_PG_INTEGRATION), 913 tests pass |
| `yarn workspace @open-mercato/cart typecheck` | pass |

UI: none touched (API-only slice), so no browser pass.
