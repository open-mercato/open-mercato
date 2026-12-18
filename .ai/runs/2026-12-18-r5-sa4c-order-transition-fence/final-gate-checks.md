# Final gate — r5-sa4c-order-transition-fence

**Runner:** local mode (no compose `app` container), worktree `.ai/tmp/om-auto-create-pr-loop/r5-sa4c-order-transition-fence-20261218-102327`, branch `feat/r5-sa4c-order-transition-fence`, head `91f51fdfc0` (code unchanged since Step 2.6). Turbo gate tasks ran with `--force`, sequentially; exit codes captured unpiped.

| Command | Result |
|---------|--------|
| `yarn build:packages --force` | ✅ |
| `yarn generate --force` | ✅ no generated diff |
| `yarn build:packages --force` | ✅ |
| `yarn i18n:check-sync` | ✅ |
| `yarn i18n:check-values --baseline` | ✅ baseline matches |
| `yarn i18n:check-usage` | ✅ (advisory unused-key noise, pre-existing) |
| `yarn check:module-coupling --fail` | ✅ 0 new blocking pairs |
| `yarn money:check-new-code` | ✅ no new money fields |
| `yarn typecheck --force` | ✅ |
| `yarn lint --force` | ✅ 0 errors (no warning in a touched file) |
| `yarn test --force --continue` | ⚠️ 127/132 tasks; every failure is pre-existing and outside `sales`: `cli` module-facts.bc-guard (CPU cap) and mercato.test.ts (Polish locale), `core` TimeEntryDialog + warranty_claims/quantity (Polish locale), `promotions` evaluation P95 timing under load, `create-mercato-app` live-harness sandbox tests, `docs` notification-delivery map missing `customer_groups.credit.reinstatement_refused` (on main). `core`: 3815 suites passed. |
| `yarn build:app` | ⚠️ OOM at default heap; ✅ retry with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` |
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/core test:pg-integration` (testcontainers `postgres:16`) | ✅ 951 tests passed, 0 failed (134 suites; 16 env-gated skipped). Two suites (`shipments-payments.child-custom-fields`, `communication_channels poll-channel-race`) hit the 30 s `afterAll` container-stop timeout under load; rerun alone: 2/2 suites, 22/22 passed. New: `documents.status-fence.integration` 10/10, migration test 1/1. |
| `yarn db:generate` | ✅ nothing for `sales`; unrelated communication_channels / forms / query_index / wms drift deleted |
| Playwright `yarn mercato test:integration TC-SALES-R5-SA4c` (fresh ephemeral env, 16 GB build heap) | ✅ 4/4 |

Full Playwright suite: not run locally (shared machine, other wave-6 runners in their gates). CI's ephemeral-integration job is its first full run.
Design-system pass: not applicable (no UI file touched).
RLS inventory: unchanged (no new table).

## After review fixes 3.1 and 3.2 (head after `fix(sales): run the update side effects before answering 503`)

| Command | Result |
|---------|--------|
| core `tsc --noEmit` | ✅ |
| `eslint` on the touched sales command and lib files | ✅ |
| `yarn workspace @open-mercato/core test src/modules/sales` | ✅ 260 suites, 3055 passed |
| `OM_PG_INTEGRATION=1` sales `*.integration.test.ts` | ✅ 13 suites, 94 passed (status-fence 12/12, including the new race and delete/undo cases) |

The review fixes touch only `sales` command/lib code and tests (no contract, schema or package change), so the full gate above was not repeated.
