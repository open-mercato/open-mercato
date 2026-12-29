# Final gate — 2026-12-11-r5-w1b-harden-reservation-commands

**Run:** 2026-12-11, local mode (no compose `app` container running), worktree `.ai/tmp/om-auto-create-pr-loop/r5-w1b-harden-reservation-commands-20261211-125624`
**Steps covered:** 1.1–2.1 (4203c88f32..bc95a50647)
**Touched areas:** `packages/core/src/modules/wms` (service, command wrapper, `commands/shared.ts`, tests), availability spec, upgrade-notes fragment. No UI, no migration, no i18n.

## validation.commands (in order)

| Command | Result |
|---|---|
| `yarn build:packages` | pass |
| `yarn generate` | pass |
| `yarn build:packages` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn typecheck` | pass |
| `yarn lint` (card gate) | pass |
| `yarn test` | fail, all failures outside this diff and environmental (below) |
| `yarn build:app` | pass |

`yarn test` failures (rerun with `--continue` so every package ran; 90/96 turbo tasks green):
- `core` `warranty_claims/__tests__/quantity.test.ts`, `staff/.../TimeEntryDialog.test.tsx` and `enterprise` `backups/__tests__/engine-progress.test.ts`: locale-dependent. The host runs `LANG=pl_PL.UTF-8`; with `LANG=LC_ALL=en_US.UTF-8` all three pass (84/84, 17/17). The quantity and engine-progress failures reproduce on `main` in the primary checkout under the same locale.
- `promotions` P95 benchmark, `shared` `allocate` bound, `cli` module-facts BC guard: timing budgets on a machine shared with parallel agents (the full run took 1h19m); promotions and shared pass in isolation.
- `create-mercato-app`: harness result files (`.ai/harness/results/*`) and `source-link-inventory`; unrelated to `wms`.
- Every `wms` suite passes: 108 suites / 855 tests (service +3 cases, `inventory-actions.reserve-release.test.ts` unchanged and green).

## Real-Postgres

`OM_PG_INTEGRATION=1 jest --config jest.config.cjs --runInBand src/modules/wms/lib/__tests__/wmsReservationService.integration.test.ts` (core's `test:pg-integration` config, testcontainers `postgres:16-alpine`): 12/12 pass, including the 3 new W1b tests. Negative check: the savepoint test run against `main`'s `wmsReservationService.ts` fails with `DriverException: current transaction is aborted`. The full core `test:pg-integration` set runs in CI.

## Integration suite (Playwright)

`LANG=LC_ALL=en_US.UTF-8 yarn test:integration:ephemeral --filter 'TC-WMS-0(02|21|27|28)'` (ephemeral app built from this branch): 10/10 pass in 7.7 min — TC-WMS-002, TC-WMS-021, TC-WMS-027 (6 cases), TC-WMS-028 release replay (the kept `409 invalid_reservation_state`) and TC-WMS-028 zone dialog. The full Playwright suite was not run locally (shared machine, several parallel agents); the change is limited to `wms` reserve/release, so CI is the first full-suite run.

## Design-system / style pass

Skipped: no UI file touched (`om-ds-guardian` applies to UI only).
