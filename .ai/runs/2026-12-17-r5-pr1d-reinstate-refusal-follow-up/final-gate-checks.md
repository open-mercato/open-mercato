# Final gate — 2026-12-17-r5-pr1d-reinstate-refusal-follow-up

Runner: local mode (no compose `app` container). Worktree `.ai/tmp/om-auto-create-pr-loop/r5-pr1d-reinstate-refusal-follow-up-20261217-104139`, branch `fix/r5-pr1d-reinstate-refusal-follow-up`, verified with `pwd` / `git branch --show-current` before each gate command. Turbo gate tasks ran with `--force` (typecheck, test). Machine shared with two other wave-5 runs (load average 10–18).

## Card gate
| Command | Result |
|---|---|
| `yarn workspace @open-mercato/promotions test src/modules/promotions/subscribers src/modules/promotions/lib/__tests__/usageAccountingNotifications` | pass — 5 suites, 79 passed (21 PG cases skipped without `OM_PG_INTEGRATION`) |
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/promotions test:pg-integration` | pass — 4 suites, 27 tests (own `postgres:16` testcontainer, not the shared DB); includes the three new/flipped fence cases |
| `yarn db:generate` after the migration + snapshot | promotions: no changes. It also emits migrations for `forms`, `query_index`, `wms` — pre-existing snapshot drift on `main`, deleted (not this card) |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn workspace @open-mercato/core test src/__tests__/moved-ecommerce-modules-compat` (after Step 3.2) | pass — 479 |

## `validation.commands`
| Command | Result |
|---|---|
| `yarn build:packages` → `yarn generate` → `yarn build:packages` | pass; `generate` left no diff |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key count only) |
| `yarn typecheck --force` | pass — 131/131 |
| `yarn lint` | pass — 0 errors (warnings only, pre-existing) |
| `yarn test --force`, then `yarn test --continue` | 124/128 tasks pass. Failures, none in this card's code: `@open-mercato/core` `moved-ecommerce-modules-compat` (caused by this card, fixed in Step 3.2, re-run green); pre-existing / environmental: `cli` `module-facts.bc-guard` CPU cap (143 s vs 90 s under load, known), `core` `TimeEntryDialog.test.tsx` and `warranty_claims/__tests__/quantity.test.ts` (Polish locale decimal comma), `create-mercato-app` live-harness sandbox tests (bwrap), `promotions` `evaluation-engine-performance` P95 167–342 ms vs 150 ms under load (evaluation engine untouched by this card) |
| `yarn build:app` | first run OOM under parallel load; retry with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` pass |

## Integration suite (Playwright)
Not run locally: no ephemeral environment on this machine while two other wave-5 runs hold it. TC-PROM-092 and TC-PROM-093 (`OM_INTEGRATION_MODULES=promotions`) run in CI; TC-PROM-093 asserts `bodyKey`, not `groupKey`. No UI or HTTP change in this card; the live→live race is proven by the real-Postgres suite.

## Design-system / style pass
Skipped: no UI files changed.
