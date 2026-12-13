# Final gate — r5-pr1b-order-cancel-revert

**Date:** 2026-12-12T13:47:35Z
**Runner:** local mode (no compose `app` container). Head at gate time: a58ba513c3; review fix f05dcbc3be re-checked with promotions typecheck and the affected unit suites.

| Command | Result |
|---|---|
| `yarn build:packages` | pass |
| `yarn generate` | pass |
| `yarn build:packages` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn typecheck` | pass |
| `yarn test` | 96/97 tasks pass; promotions 454/455 — the one failure is `evaluation-engine-performance.test.ts` (P95 222 ms vs 150 ms budget at load average ~18 on 12 cores). Re-run alone after the gate: 156 ms (fail), 125 ms (pass), 130 ms (pass). The evaluation engine is not in this diff; load-dependent benchmark. |
| `yarn build:app` | pass |
| Real Postgres: `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/promotions test:pg-integration` | 12 passed (checkpoint 1) |
| Playwright: all promotions specs (`OM_INTEGRATION_MODULES=promotions`, 46 tests) | 46 passed. First pass against an env that `build:app` had rebuilt under it: 31 passed, 15 failed (pages stuck loading, 500s from core fixtures). On a fresh `test:ephemeral --no-reuse-env` env all 15 re-ran green (the 3 cross-tenant specs need `OM_INIT_SUPERADMIN_PASSWORD` outside the CLI runner), plus TC-PROM-091. |
| After review fix: promotions typecheck + subscriber and promotion-usage-service suites | pass (42 passed) |

Left to CI: the full cross-module Playwright suite.
