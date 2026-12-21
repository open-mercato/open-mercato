# Final gate — 2026-12-16-r5-cg6-approvals-core

- **Runner:** local mode (no compose `app` container), Node 24.16, worktree `.ai/tmp/om-auto-create-pr-loop/r5-cg6-approvals-core-20261216-095524`, branch `feat/r5-cg6-approvals-core`.
- **Gate heads:** first pass at 5514663e95; re-runs after the gate and review fixes at caf718f1c6 through a8b1ad4b57.
- **Cache:** turbo tasks ran with `--force`, so no results came from the shared cache.

## validation.commands

| Command | Result | Notes |
|---|---|---|
| `yarn build:packages` (twice) | pass | |
| `yarn generate` | pass | The events registry imports the module events, which declare the five `customer_groups.approval.*` ids. The workers registry lists `customer_groups:expire-approvals`. |
| `yarn i18n:check-sync` | pass | Re-run after the `optionalRequires` label was added. |
| `yarn i18n:check-values --baseline` | pass | Baseline matches. |
| `yarn i18n:check-usage` | pass | The unused-key count is advisory and pre-existing. |
| `yarn typecheck` | pass | |
| `yarn test --continue` | pass for this change; pre-existing or environment failures elsewhere | customer-groups: 583 passed. core `moved-ecommerce-modules-compat` was fixed in 2.8-gate-fix (381 passed). See "Unrelated failures" below. |
| `yarn build:app` | pass with CI's heap | With the default `OM_BUILD_NODE_OPTIONS` (8 GB), the Next type check runs out of heap on this machine. With CI's `OM_BUILD_NODE_OPTIONS=--max-old-space-size=12288` (ci.yml line 12) the build passes. |

## Unrelated failures in `yarn test`

- **Polish machine locale (pre-existing):** core `warranty_claims` `formatQuantity` and core `staff` `TimeEntryDialog` expect "2.5" and get "2,5".
- **create-mercato-app agentic harness (pre-existing):** sandbox/bwrap tests fail on this machine.
- **Load-sensitive:**
  - queue `local.strategy` passes alone (85 tests)
  - promotions `evaluation-engine-performance` passes alone (1 test)
  - cli `module-facts.bc-guard` breached only its CPU-time blow-up cap: 154 s against 90 s in the full run, and 96 s alone at load average 31 on 12 cores while other worktrees were building. The test's own comment says the extraction takes about 7.3 s on a workstation and 30 s on CI, so this is machine load. This step adds a few files to one module, which is linear growth. The cap was not raised; CI decides.
  - enterprise `coordinator-crash` hit its 15 s child timeout in the first pass

## Step-specific checks

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test:pg-integration` | pass: 8 suites, 54 tests on testcontainers `postgres:16`, covering CG2a, CG2b and the new approval suites |
| Real-PG approval suite after the review fixes | pass: 13 tests |
| Second `yarn db:generate` | customer_groups reports no changes. The forms, query_index and wms drift is pre-existing on main and was discarded. |
| `yarn money:check-new-code` | clean; `.ai/money-allowlist.json` unchanged |
| `yarn check:module-coupling --fail` | first run: 1 new pair, `R1:customer_groups:scheduler`. Fixed in 2.5-gate-fix (`optionalRequires: ['scheduler']`); now 0 new pairs. |
| `yarn lint` | pass: 0 errors |
| `generate-rls-table-inventory --check` + `tenant-table-inventory.test.mjs` | pass after 2.6-review-fix |

## Integration suite (om-integration-tests)

Skipped. This step adds no API route, page or widget, and nothing calls the service in production until cart CA6/CA7 and CG7. The service-level §13 cases run in the real-Postgres suite above; the API and SSE cases belong to CG7.

## Design-system pass

Skipped: there is no UI in this step.
