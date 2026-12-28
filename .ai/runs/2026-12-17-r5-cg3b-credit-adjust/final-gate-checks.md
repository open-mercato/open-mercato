# Final gate — r5-cg3b-credit-adjust

**Timestamp:** 2026-12-17T14:05:00Z
**Gate head:** e8e89bda88
**Runner:** local mode (no compose `app` container), Node 24.16.0, turbo tasks with `--force`; `build:app` with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`. Two other wave-5 cards ran gates on this machine at the same time (load average ~15).

## validation.commands

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass (404 s) |
| `yarn generate --force` | pass |
| `yarn build:packages --force` | pass (130 tasks) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key count, pre-existing; none of this PR's keys) |
| `yarn typecheck --force` | pass (131 tasks) |
| `yarn lint --force` | pass |
| `yarn test --force --continue` | fail, none in this PR's area — see below. `@open-mercato/customer-groups`: 704 passed, 57 real-Postgres skipped |
| `yarn build:app --force` | pass |

### `yarn test` failures (all outside customer_groups, all seen on main by CG3a #12743)

- `core` `warranty_claims/__tests__/quantity.test.ts`, `staff/lib/time-tracking-ui/__tests__/TimeEntryDialog.test.tsx`: Polish locale (`2,5`); environment.
- `promotions` `evaluation-engine-performance.test.ts`: P95 timing under load.
- `cli` `module-facts.bc-guard` CPU-time cap (279 s suite under load vs the 90 s cap); hardware/load guard, cap not raised (R8).
- `create-mercato-app` harness live-runner tests: sandbox/environment; no file of this PR is involved.

## Card gate

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test:pg-integration` (testcontainers, own DB) | pass — 8 suites, 58 tests |
| core guards: command-interceptor-http-coverage, optimistic-lock-command-coverage, record-locks-coverage, acl-feature-catalog.i18n, moved-ecommerce-modules-compat | pass — 498 tests |
| `yarn money:check-new-code` | pass |
| `yarn check:module-coupling --fail` | pass |
| `node scripts/check-upgrade-notes-fragments.mjs`, `yarn agents:check-budget` | pass |
| Playwright TC-CGRP-033, TC-CGRP-035, TC-CGRP-036 (`yarn test:integration:ephemeral --filter 'TC-CGRP-03[356]'`) | pass — 3 passed (TC-CGRP-033 covers adjust, undo, redo and undo of the redo through the audit-log routes) |

The full integration suite was not run locally (a cold ephemeral run of every spec is not feasible on this shared, loaded machine); CI's ephemeral-integration job runs it. UI: none touched, no DS pass needed.
