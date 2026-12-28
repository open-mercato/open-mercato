# Final gate — r5-pr1c-usage-reinstate

**Date:** 2026-12-14T17:12:45Z
**Runner:** local mode (no compose `app` container). Machine shared with 2–3 other runners (load average 9–13 on 12 cores); locale `pl_PL.UTF-8`.

## Run 1 — head fd5a59cd55 (before the review pass)

All `validation.commands` passed except `yarn test`: turbo stopped after `@open-mercato/cli` failed its module-facts BC guard CPU budget (113.9 s vs 90 s, load-dependent).

## Run 2 — head 7ae8a87b61 (after the review fixes), `yarn test --continue`

| Command | Result |
|---|---|
| `yarn build:packages` | pass |
| `yarn generate` | pass (no tracked file changed) |
| `yarn build:packages` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass (baseline matches) |
| `yarn i18n:check-usage` | pass (unused keys advisory) |
| `yarn typecheck` | pass |
| `yarn test --continue` | 108/112 tasks pass. The 4 failing tasks fail only on this machine, in files this PR does not touch: `@open-mercato/promotions` evaluation-engine P95 benchmark (passes alone), `@open-mercato/cli` module-facts CPU budget (passes alone), `@open-mercato/core` `warranty_claims/quantity` and `staff/TimeEntryDialog` (decimal comma under `pl_PL`; pass with `LC_ALL=en_US.UTF-8`), `create-mercato-app` agent-harness adapter tests (`bwrap: setting up uid map: Permission denied` in this sandbox). |
| `yarn build:app` | pass |

## Targeted checks (head 7ae8a87b61)

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/promotions test` (in run 2) | all PR suites pass; only the load-dependent benchmark failed, passes alone |
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/promotions test:pg-integration` | 25 passed (after 5.1-review-fix) |
| `yarn workspace @open-mercato/core test src/__tests__/moved-ecommerce-modules-compat.test.ts` | 381 passed |
| `cd apps/docs && node --test __tests__/notification-registry.test.mjs` | 7 passed (96 types) |
| Playwright `OM_INTEGRATION_MODULES=promotions yarn test:integration:ephemeral --no-reuse-env` | 49 passed (1.9 min) on a fresh env, including TC-PROM-092 (`confirmed`, `on_hold`), TC-PROM-093 and TC-PROM-091 |

## Design-system / style pass

Skipped: no UI file in the diff (in-app notification type and server code only); `om-ds-guardian` has nothing to check.

Left to CI: the full cross-module Playwright suite.
