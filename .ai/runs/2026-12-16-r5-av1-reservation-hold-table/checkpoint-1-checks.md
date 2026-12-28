# Checkpoint 1 — Steps 1.1 to 1.5

**Timestamp:** 2026-12-16T09:24:49Z
**Head before checkpoint commit:** e5bac4e587
**Runner:** local mode (no compose app container for this worktree)

| Check | Result | Notes |
|-------|--------|-------|
| `yarn build:packages` | PASS | after the fresh-worktree install |
| `yarn generate` | PASS (2nd run) | 1st run failed on `[OpenAPI] Bundle approach failed ... spawnSync ETIMEDOUT` under load average 24 (environmental); rerun exit 0; `availability:availability_reservation` present in entities.ids.generated.ts |
| `yarn db:generate` (throwaway postgres:16 container, never the dev DB) | reduced | kept only Migration20261216091636_availability.ts + availability snapshot; deleted unrelated forms, query_index and wms output (pre-existing snapshot drift) |
| `yarn workspace @open-mercato/availability test` | PASS | 13 suites, 143 passed, 12 skipped (PG suites without OM_PG_INTEGRATION) |
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/availability test:pg-integration` | PASS | 3 suites, 12 tests; `--listTests` lists migrations/__tests__/Migration20261216091636_availability.integration.test.ts |
| `yarn workspace @open-mercato/availability typecheck` | PASS | |
| `yarn workspace @open-mercato/core test src/modules/wms src/__tests__/privacy-table-coverage` | PASS | 119 suites, 987 passed, 26 skipped |
| `yarn workspace @open-mercato/core test src/__tests__/privacy-table-coverage` | PASS | 1 test |
| `yarn workspace @open-mercato/core typecheck` | PASS | proves no exhaustive switch over InventoryReservationSourceType broke |
| `yarn i18n:check-sync` | PASS | |
| `yarn i18n:check-usage` | PASS | unused-keys summary is advisory baseline |

## UI verification
- Skipped at this checkpoint: no dev runtime in this worktree (disk at 98% and load average ~24 with six parallel wave-4 worktrees). The console change is covered by the jsdom test WmsInventoryConsolePage.checkoutRowActions.test.tsx and by the Playwright spec of Step 2.1.

## Fixes during the checkpoint
- inventory-actions.reserve-release.test.ts: the reserve case used a non-UUID sourceId, so the zod parse failed before the guard; now uses a UUID so the case proves the 400.
