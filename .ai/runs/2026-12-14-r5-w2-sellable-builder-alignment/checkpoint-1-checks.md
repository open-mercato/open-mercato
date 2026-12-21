# Checkpoint 1 — 2026-12-14-r5-w2-sellable-builder-alignment

**Recorded:** 2026-12-14T17:33:08Z
**Steps covered:** 1.1–1.4 (f155068bbb..e7b64eb41f)
**Runner:** local mode (no compose `app` container), worktree `.ai/tmp/om-auto-create-pr-loop/r5-w2-sellable-builder-alignment-20261214-181649`
**Touched areas:** `packages/core/src/modules/wms/lib` (availabilityCalculation, availabilityCache, tests), `packages/shared/src/lib/availability/types.ts`. No UI, no migration, no i18n, no module file.

| Check | Result |
|---|---|
| `yarn build:packages --concurrency=4` (after Step 1.2, shared type change) | pass (114/114 tasks) |
| `yarn generate` | pass; no tracked file changed (no module file, entity or migration touched) |
| `tsc --noEmit` in `packages/core` and `packages/shared` | pass (0 errors each) |
| ESLint on the 6 changed files (core, shared) | pass, no issues |
| `yarn workspace @open-mercato/core test src/modules/wms/lib` | pass: 24 suites / 239 tests (3 PG suites skipped without `OM_PG_INTEGRATION`); availabilityCalculation, availabilityCache, availabilityProvider green, existing cases unchanged incl. R4's constant query count |
| `yarn workspace @open-mercato/shared test src/lib/availability` | pass: 2 suites / 25 tests |
| `OM_PG_INTEGRATION=1 jest --config jest.config.cjs --runInBand 'src/modules/wms/.+\.integration\.test\.ts$'` (testcontainers `postgres:16-alpine`) | pass: 4 suites / 22 tests, incl. the new `availabilityCalculation.integration.test.ts` 6/6 |
| `yarn workspace @open-mercato/core test:pg-integration --listTests` | selects `src/modules/wms/lib/__tests__/availabilityCalculation.integration.test.ts` (plus the three existing wms suites) |
| Negative check: PG suite against a mutated read path (lot and staging/dock predicates removed, `warehouseIds` not passed, pool fallback restored) | 4 of 6 fail (lots, staging/dock, filters, pool); R1 and second-organization pass as on main. Mutation reverted. |
| UI verification | skipped: no UI file touched |

Upstream overlap at this checkpoint: #11041, #11487 and #12412 still open; `origin/main` (0cc0e0ac8b) has not changed the touched files since the branch point.
