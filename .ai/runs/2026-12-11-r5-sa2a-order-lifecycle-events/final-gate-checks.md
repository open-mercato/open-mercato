# Final gate — 2026-12-11-r5-sa2a-order-lifecycle-events

**Runner:** local (no compose `app` container running). Host locale `pl_PL.UTF-8`, 12 cores, load average about 28 from parallel agents.
**Head at gate:** 31c606923e

## validation.commands

| # | Command | Result |
|---|---|---|
| 1 | `yarn build:packages` | pass (52 s) |
| 2 | `yarn generate` | pass (81 s), no tracked changes |
| 3 | `yarn build:packages` | pass |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass |
| 6 | `yarn i18n:check-usage` | pass |
| 7 | `yarn typecheck` | pass |
| 8 | `yarn test --continue` | 91/96 turbo tasks pass. The 5 failing tasks are environmental and outside this diff (see below) |
| 9 | `yarn build:app` | pass (372 s) |

### `yarn test` failures (none in a file or import path this PR changes)

| Package | Failure | Cause | Recheck |
|---|---|---|---|
| core | `warranty_claims/__tests__/quantity.test.ts` (2), `staff/.../TimeEntryDialog.test.tsx` (1) | host locale `pl_PL` formats `0,125` | both suites pass under `LANG=C.UTF-8` (84 tests) |
| enterprise | `backups/__tests__/engine-progress.test.ts` (7) | Polish progress strings (`Łącznie`) from the host locale | passes under `LANG=C.UTF-8` (17 tests) |
| promotions | `evaluation-engine-performance.test.ts` P95 ≤ 150 ms | CPU contention: P95 308 ms, then 348 ms on rerun at load 28 | timing budget; promotions imports nothing this PR changes |
| cli | `module-facts.bc-guard.test.ts` CPU budget < 90 s | CPU contention: 135 s | timing budget; generator code untouched |
| create-mercato-app | agent-harness evaluator (bwrap) | `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted` in this sandbox | environment cannot create network namespaces |

All other core suites pass, including sales, wms, workflows, business_rules (703 suites in checkpoint 1) and the whole core package (37003 tests). webhooks and shared pass.

## Real Postgres

`OM_PG_INTEGRATION=1` `documents.order-lifecycle-events.integration.test.ts`: pass (3 tests, testcontainers `postgres:16`). This runs locally, so CI is not its first run.

## Integration suite

- `yarn test:integration:ephemeral TC-WMS-017 --no-reuse-env` (fresh ephemeral app and database built from the PR head, `LANG=C.UTF-8`): pass, 1 test ("should reserve on sales.order.confirmed and release on sales.order.cancelled"), 3.0 s test time, 20 min including build.
- Full Playwright suite: not run locally. With this host's load, a full ephemeral run would take hours. The PR touches no UI, so only TC-WMS-017 covers the changed event path (wms reserve/release). CI runs the full suite.

## Design-system / style pass

Skipped: the diff has no UI, styles, or components.
