# Checkpoint 1 — Steps 1.1–1.5

**When:** 2026-12-19T17:51:19Z
**Commits:** f9e717a67b..1c9863513a
**Runner:** local mode (no compose `app` container), Node 24.16.0
**Touched areas:** checkout and SPEC-029 spec text; ecommerce store settings; core wms primary-warehouse policy and DI; checkout package.json, yarn.lock, constants, rate limiter, session errors, i18n, deliveryAddress.

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/checkout typecheck` | pass |
| `yarn workspace @open-mercato/checkout test` | pass — 85 suites, 1111 tests (6 suites / 37 tests skipped: real-Postgres suites without `OM_PG_INTEGRATION=1`) |
| `yarn workspace @open-mercato/ecommerce test` | pass — 71 suites, 991 tests (2 suites skipped) |
| `yarn workspace @open-mercato/ecommerce typecheck` | pass (run at Step 1.2) |
| `yarn workspace @open-mercato/core test src/modules/wms` | pass — 154 suites, 1464 tests (10 suites skipped) |
| `yarn workspace @open-mercato/core test src/__tests__/moved-ecommerce-modules-compat` | pass — 479 tests |
| `yarn workspace @open-mercato/core typecheck` | pass |
| UI checks | skipped — no UI in this card |
