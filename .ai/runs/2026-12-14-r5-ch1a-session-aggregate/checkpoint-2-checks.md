# Checkpoint 2 — review fixes

- **When:** 2026-12-14T18:54:28Z
- **Steps:** 3.1-review-fix, 3.2-review-fix (4207275436..65b4758865), answering review 6337424922
- **Touched areas:** `commands/session.ts` (cancel row lock, fork reasons), `lib/cartSessionConsistency.ts` (5xx store context → 503), `lib/privacy.ts` (erase re-checks in-flight statuses), their tests, the race suite.
- **Runner:** local, package-scoped.

| Check | Result | Notes |
|---|---|---|
| `yarn workspace @open-mercato/checkout typecheck` | pass | |
| `yarn workspace @open-mercato/checkout test` | pass | 682 tests (+4: cancel cross-tenant 404, cancel optimistic-lock refusal, 503 store context, late in-flight session) |
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/checkout test:pg-integration` | pass | 6 suites, 29 tests; the race suite (now 3 cases incl. cancel vs supersede) passed 3 consecutive runs |
| UI verification | skipped | no UI |

Deferred to CH1b (owns the routes): §9.2 refusal-body mapping and request limits on the session schemas (review findings 7 and 9).
