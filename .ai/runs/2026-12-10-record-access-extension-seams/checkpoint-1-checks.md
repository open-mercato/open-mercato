# Checkpoint 1 — steps 1.1 to 5.1

**Run at:** 2026-12-10T12:40:02Z
**Runner:** local mode (no compose app container)
**Head before checkpoint fixes:** ce51cc00cd

| Command | Result |
|---|---|
| yarn build:packages | pass (82 tasks) |
| yarn generate | pass |
| yarn typecheck | pass (82 tasks) |
| yarn workspace @open-mercato/shared test | pass — 5513 passed, 133 skipped |
| yarn workspace @open-mercato/search test | pass — 1014 passed, 33 skipped |
| yarn workspace @open-mercato/search-token-provider-postgres test | pass — 23 passed, 2 skipped |
| yarn workspace @open-mercato/ui test | pass — 3584 passed |
| yarn workspace @open-mercato/app test | pass — 1043 passed |
| yarn workspace @open-mercato/core test | 3 failed → fixed (4.1-review-fix), suite re-run green (69 passed) |

## Failure and fix
- `staff/api/timesheets/time-projects/[id]/employees/__tests__/route.put-guards.test.ts`: hand-written test container threw on the optional `accessScopeFieldHook` key that the CRUD PUT path now resolves via `tryResolve`. Test mock updated to return `undefined` for the two optional access keys, matching the mocks adjusted in step 3.1. Real Awilix containers are unaffected.

## UI / integration
- Skipped: steps 1.1–5.1 add no rendered UI (only a `PageAccessContext` provider that nothing mounts). Integration suite runs at the final gate.

## Open items for review
- S1 ORM fallback with `exists` terms post-filters page rows (short pages, pre-filter `total`).
- S2: query_index `search_tokens` writer does not apply `excludedIndexFields` (inference through token search on hidden fields) — must be fixed before completion.
- S2: search without a subject drops governed types instead of raising (fail-closed, deviates from spec wording).
