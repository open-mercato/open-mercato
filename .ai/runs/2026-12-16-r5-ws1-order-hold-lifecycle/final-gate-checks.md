# Final gate — 2026-12-16-r5-ws1-order-hold-lifecycle

Runner: local mode (no compose `app` container). Worktree `.ai/tmp/om-auto-create-pr-loop/r5-ws1-order-hold-lifecycle-20261216-141940`, branch `feat/r5-ws1-order-hold-lifecycle`. Turbo tasks forced where noted (shared cache).

## validation.commands
| Command | Result |
|---|---|
| `yarn build:packages` | pass (129/129) |
| `yarn generate` | pass; both new subscribers registered, no tracked file changed |
| `yarn build:packages` | pass (129/129) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass (baseline matches) |
| `yarn i18n:check-usage` | pass (advisory unused-key count only) |
| `yarn typecheck --force` | pass (130/130, no cache) |
| `yarn lint --force` | fail, pre-existing: 4 `react-hooks/rules-of-hooks` errors in `warranty_claims/__integration__/helpers/actionConflictFixtures.ts` (untouched by this PR, same file on origin/main); 0 findings in changed files (`eslint packages/core/src/modules/wms_sales packages/core/src/modules/wms/lib/inventoryRead.ts` exit 0) |
| `yarn test` | fails only on pre-existing tests outside this diff: `customers/.../ScheduleActivityDialog.test.tsx` (fails alone on the merge base), `cli` `module-facts.bc-guard` (known CPU-time cap), `create-mercato-app` sandbox/source-link-inventory tests (bwrap + inventory not generated in a worktree). 124/127 turbo tasks pass with `--continue`; the first run under the Polish locale also hit the known `TimeEntryDialog` locale failure. |
| `yarn build:app` | pass (with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`) |

## Targeted
- `yarn workspace @open-mercato/core test src/modules/wms_sales src/modules/wms`: 117 suites passed, 1004 tests passed.
- After the review fix: `yarn workspace @open-mercato/core test src/modules/wms_sales`: 80 passed; core typecheck pass.
- Real Postgres (`OM_PG_INTEGRATION=1`, testcontainers postgres:16-alpine, own throwaway DB): `salesOrderHoldLifecycle.integration.test.ts` 5/5 pass. Mutation check: replacing the advisory lock with a plain select fails 2 of 5.
- `yarn check:module-coupling --fail`: pass. Upgrade-notes fragment check: pass.

## Integration (Playwright, ephemeral)
- `yarn test:integration:ephemeral --no-screenshots --filter 'TC-WMS-(045-|017\.|028-reservation|5260-)'`: 3 passed (TC-WMS-017, TC-WMS-028 replay, TC-WMS-045). The TC-WMS-5260 specs skip outside `OM_WMS_STANDALONE_SCENARIO` (CI-only scenario env).
- First attempt failed in the ephemeral app build (environmental, no code change between attempts); the retry built and ran clean.
- Full integration suite not run locally (hours on this machine); CI runs it once the PR is ready.

## Design-system pass
- Skipped: no UI files changed.
