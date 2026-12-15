# Checkpoint 1 — r5-pr1c-usage-reinstate

**Date:** 2026-12-14T15:42:04Z
**Steps covered:** 1.1–3.1 (48c5a88a83..9522738d1c)
**Touched areas:** packages/promotions (services, notification, subscribers, tests), promotions i18n + core compat locale copies, apps/docs notification map
**Runner:** local mode (no compose `app` container)

| Check | Result |
|---|---|
| `yarn build:packages` (once, before the first `yarn generate`) | pass |
| `yarn generate` (after Step 2.2) | pass; no tracked file changed; both subscribers and `notifications.ts` appear in `apps/mercato/.mercato/generated` |
| `yarn workspace @open-mercato/promotions typecheck` (`tsc --noEmit`) | pass |
| `yarn workspace @open-mercato/promotions test` | 527 passed, 24 skipped (real-Postgres suites without `OM_PG_INTEGRATION`) |
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/promotions test:pg-integration` | 25 passed in 4 suites (RC8 file: PR1b's 6 + 13 new reinstate/refusal cases) |
| `yarn workspace @open-mercato/core test src/__tests__/moved-ecommerce-modules-compat.test.ts` | 381 passed |
| `yarn workspace @open-mercato/core test` category-labels + notification-channel-eligibility | 9 passed |
| `cd apps/docs && node --test __tests__/notification-registry.test.mjs` | 7 passed (96 types) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-usage` | pass (no missing keys; unused keys are advisory) |
| UI checks | skipped: no UI in Steps 1.1–3.1 (in-app notification type only); Playwright TC-PROM-092/093 come in Steps 3.2/3.3 |

Finding fixed in Step 3.1: the pre-check before the advisory lock skipped a revival racing an uncommitted revert (see NOTIFY 16:35, PLAN D8).
