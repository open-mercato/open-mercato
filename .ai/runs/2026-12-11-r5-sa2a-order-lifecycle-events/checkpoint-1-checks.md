# Checkpoint 1 — Steps 1.1–1.5 (+ 2.1, 2.2)

**Timestamp:** 2026-12-11T12:21:58Z
**Runner:** local (no compose `app` container running)
**Steps covered:** 1.1 (62a85860ad) .. 1.5 (f5450fdd57); 2.1 (6cb9358288) and 2.2 (fa8854dc29) landed before the suites finished and are included.
**Touched areas:** `packages/shared/src/lib/sales`, `packages/core/src/modules/sales/{lib,commands,events.ts}`, `packages/core/src/modules/wms/lib`, upgrade note, SPEC-055 and customer-groups spec changelogs.

| Check | Result |
|---|---|
| core jest: `src/modules/sales src/modules/wms src/modules/workflows src/modules/business_rules` | pass — 703 suites, 8393 tests (13 suites skipped: `OM_PG_INTEGRATION`-gated) |
| `@open-mercato/webhooks` `yarn test` | pass — 39 suites, 323 tests (3 suites skipped: env-gated) |
| shared jest: `src/lib/sales src/lib/commands src/modules/events` | pass — 28 suites, 318 tests |
| `tsc --noEmit` core and shared | pass |
| Real Postgres: `OM_PG_INTEGRATION=1` `documents.order-lifecycle-events.integration.test.ts` (testcontainers `postgres:16`) | pass — 3 tests (hook under row lock with `55P03` from a second connection; rejecting hook rolls back status, comments, totals and `updated_at`; cancel → undo → delete → undo emits cancelled, revived, confirmed, deleted, confirmed in order) |
| `node scripts/check-upgrade-notes-fragments.mjs` | pass |
| UI verification | skipped — no UI change in this window |

Size: production code +114 / −70 lines across 9 files (threshold ~260); tests +994.
