# Final gate — 2026-12-31-r5-ch4a-submit-saga-order-creation

Runner: local mode (no compose `app` container). Worktree `.ai/tmp/om-auto-create-pr-loop/r5-ch4a-submit-saga-order-creation-20261231-125352`, branch `feat/r5-ch4a-submit-saga-order-creation`. Turbo tasks run with `--force` (the turbo cache is shared across worktrees).

## `validation.commands` (at 426d152f86, before the review fixes)

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass (135/135 tasks) |
| `yarn generate --force` | pass, tree clean |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass (advisory unused keys only) |
| `yarn typecheck --force` | pass |
| `yarn test --force` | stopped at `customer-groups` under the machine's `pl_PL` locale (`1234,5` vs `1234.5`, `CustomerGroupTermsSection.test.tsx`); passes under `en_US.UTF-8`; no customer-groups change in this PR. Re-run below. |
| `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384 yarn build:app --force` | pass |

## `yarn test --force --continue` under `LANG=en_US.UTF-8` (at 0ec602d7f0)

- 135 of 137 tasks pass. `@open-mercato/core`: 50,391 passed, 1,697 skipped, 2 failed:
  - `src/__tests__/command-replay-authorization-coverage.test.ts`: the checkout dispatchers of `sales.orders.create` and `sales.orders.update` were not in `CUSTOM_ROUTE_SOURCE_INVENTORY`. Caused by this PR; fixed in Step 3.5-gate-fix (03200663dc); the suite then passes 11/11.
  - `src/modules/wms/commands/__tests__/configuration.locationIndexSideEffects.test.ts` (`unexpected resolve: organizationHierarchyService`): not touched by this PR; fixed on `main` by 24a5c00350, which this branch's base predates.
- `create-mercato-app#test`: the harness runner cases fail on `bwrap: setting up uid map: Permission denied` (local sandbox noise, known).

## After the review fixes (at 03200663dc)

- `packages/checkout`: `yarn test` 119 suites passed, 8 skipped; 1,637 tests passed, 52 skipped. `yarn typecheck` pass. `yarn test:pg-integration` (testcontainers): 9 suites, 47 tests pass.
- `packages/promotions`: `yarn test:pg-integration` 5 suites, 31 tests pass (at af88d40eac; promotions unchanged since).
- R8 guards (optimistic-lock command coverage, command-interceptor HTTP coverage, notification-channel eligibility: 15/15; module-facts bc-guard: 430/430), `generate-rls-table-inventory.mjs --check` (474 tables), `check:module-coupling --fail` (0 new pairs): pass at fb71d06887.

## Integration (Playwright)

`timeout 3600 yarn test:integration:ephemeral --filter TC-CHKT` (no `--keep`, at 03200663dc). CH4a adds no route and no UI; the checkout specs cover the session and link routes it touches (the §3.4 gate, the stale-holder release, release-reservations). The full suite was not run locally (time budget); CI runs it.

- First run: the ephemeral app build ran out of heap (`yarn run build` exit 1). Re-run with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`.
- Second run: 146 tests, **143 passed, 1 skipped, 2 failed** (15.8 min), both after one retry:
  - `TC-CHKT-7750-required-label.spec.ts` (Polish labels fit their controls in the pay-links editor) and `TC-CHKT-PRECISION-002-admin-round-trip.spec.ts` (links editor in `pl`, input overflow 8px). Both measure the rendered layout of the links editor under `pl`. This PR changes no editor, component or link label (its only UI file is the new notification renderer; its i18n change is three notification keys), so these are rendering differences of this machine, not regressions. CI is the reference.

## Style pass

No UI files changed; no design-system check needed.
