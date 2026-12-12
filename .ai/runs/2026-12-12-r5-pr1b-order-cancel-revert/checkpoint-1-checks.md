# Checkpoint 1 — Steps 1.1–2.2

**Date:** 2026-12-12T13:01:48Z
**Runner:** local mode (no compose `app` container); real Postgres via testcontainers; Playwright against a detached ephemeral app (`yarn mercato test:ephemeral --detach`) built from this worktree.

| Check | Command | Result |
|---|---|---|
| Codegen | `yarn build:packages && yarn generate` | pass; the two subscribers appear in `apps/mercato/.mercato/generated/modules.*.generated.ts`; no tracked generated file changed |
| Typecheck (promotions) | `yarn workspace @open-mercato/promotions typecheck` | pass |
| Unit (promotions) | `yarn jest --config packages/promotions/jest.config.cjs` | 37 suites passed (3 skipped: PG suites), 455 tests passed |
| Unit (gate files) | `subscribers/__tests__/order-cancelled-usage-revert.test.ts`, `order-deleted-usage-revert.test.ts`, `lib/__tests__/{promotion-usage-service,code-service,post-commit-effects}.test.ts` | pass (24 subscriber cases) |
| Real Postgres | `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/promotions test:pg-integration` | 4 suites, 12 tests passed (6 new RC8 revert cases) |
| Playwright | `OM_INTEGRATION_SPECS=…/TC-PROM-091-order-cancel-reverts-usage.spec.ts npx playwright test --config .ai/qa/tests/playwright.config.ts` | 1 passed (6.0s) |

Notes:
- The first RC8 race draft waited on `pg_blocking_pids(holder) >= 2`; PostgreSQL queues the second waiter behind the first (tuple lock), so it now counts sessions waiting on a lock with a `promotion_usages` query instead.
- TC-PROM-091 keeps the config-owned 20 s budget (no `test.setTimeout`); the revert lands within the 12 s poll.
- UI: none touched; no screenshots.
