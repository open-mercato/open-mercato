# Final gate — SA4d

**Runner:** local mode (no compose `app` container running). Worktree on `fix/r5-sa4d-order-create-undo-lifecycle` at 8d433fd8fa; turbo tasks run with `--force` (shared cache). Exit codes captured unpiped.

## validation.commands (.ai/agentic.config.json)
| Command | Result |
|---|---|
| `yarn build:packages` | pass |
| `yarn generate` | pass (no generated diff) |
| `yarn build:packages` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn typecheck --force` | pass, 135/135 tasks |
| `yarn test --force --continue` | exit 1. 127/132 tasks pass. Every failure is pre-existing or environmental, and none is in a package or module this PR touches; see below |
| `yarn build:app` | first run: OOM in the type-check (8 GB heap); retry with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`: pass |

`yarn test` failures (none in sales, wms_sales, customer_groups order or promotions order code):
- core: `staff/.../TimeEntryDialog.test.tsx` and `warranty_claims/__tests__/quantity.test.ts` fail because they expect `0.00000001` / `2.5` and get `0,00000001` / `2,5` on this machine's Polish locale.
- cli: `--help never triggers side effects` › init --help and `init command failure output` see Polish CLI strings (locale); the `module-facts BC resolve guard` fails on the known CPU cap. This PR has no cli diff.
- enterprise: backups `rotation-verification` verifier/coordinator-crash timeouts in run 2, maintenance `file store` lock timeout in run 1. They are load-dependent timeouts (load average 12–14, with parallel wave runs on the machine) and the failing set differs between runs. This PR has no enterprise diff.
- promotions: `evaluation-engine-performance` p95 benchmark (161 ms vs 150 ms) under load. It passes when re-run alone (1/1).
- create-mercato-app: harness sandbox (bwrap) cases, known environment noise.

## Card gate
| Command | Result |
|---|---|
| `yarn lint --force` | pass |
| `yarn check:module-coupling --fail` | pass (0 new blocking pairs) |
| `yarn workspace @open-mercato/core test src/modules/sales src/modules/wms_sales` | pass, 273 suites, 3332 tests |
| `yarn workspace @open-mercato/customer-groups test order` | pass, 927 tests |
| `yarn workspace @open-mercato/promotions test order-` | 590 pass, 1 fail. The failure is the `evaluation-engine-performance` p95 benchmark, which `order-` also matches; it passes alone |
| `OM_PG_INTEGRATION=1 jest 'src/modules/sales/.+\.integration\.test\.ts$'` (own testcontainers Postgres) | pass, 14 suites, 104 tests |
| `yarn test:integration:ephemeral TC-SALES-R5-SA4d` (one-shot) | pass, 1/1 |
| Enterprise Contribution Guard: `git diff --name-status origin/main...HEAD` | no added runtime file under `packages/core/src/modules/` outside `__tests__` / `__integration__` |

| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/core test:pg-integration` | 140/141 suites, 1026 tests pass. One failure: `customers/migrations/.../Migration20261205120000_customers.integration`, where the `afterAll` container teardown hit its 30 s timeout under load. It passes when re-run alone (1/1). |

## Integration suite
Only the new spec was run, one-shot. The full Playwright suite is left to CI ephemeral integration: the change is API-only and the machine is shared with parallel wave runs.

## Design-system pass
Not applicable: no UI files changed.
