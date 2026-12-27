# Final gate — 2026-12-14-r5-w2-sellable-builder-alignment

**Recorded:** 2026-12-14T18:42:33Z
**Runner:** local mode (no compose `app` container), worktree `.ai/tmp/om-auto-create-pr-loop/r5-w2-sellable-builder-alignment-20261214-181649`, host locale `pl_PL.UTF-8`
**Steps covered:** 1.1–2.1 (f155068bbb..5c108fae7b)
**Touched areas:** `packages/core/src/modules/wms/lib` (availabilityCalculation, availabilityCache, tests), `packages/shared/src/lib/availability/types.ts`, availability spec, upgrade-notes fragment. No UI, no migration, no i18n, no module file.

## validation.commands (in order)

| Command | Result |
|---|---|
| `yarn build:packages` (`--concurrency=4`) | pass (114/114) |
| `yarn generate` | pass, no tracked file changed |
| `yarn build:packages` | pass (full cache) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn typecheck` | pass |
| `yarn lint` (card gate, `--concurrency=4`) | pass |
| `yarn test` → package-scoped (shared machine; SA2b, CA2, CH1a building): `@open-mercato/shared`, `@open-mercato/availability`, `@open-mercato/core` (`--maxWorkers=4`) | shared pass, availability pass; core 38,648 passed, 3 failed in 2 suites, both locale-dependent: `staff/.../TimeEntryDialog.test.tsx` and `warranty_claims/__tests__/quantity.test.ts`. Under `LANG=LC_ALL=en_US.UTF-8` both pass (84/84). This is the same environmental failure W1b recorded; outside this diff |
| `yarn build:app` | pass |
| `node scripts/check-upgrade-notes-fragments.mjs` | pass |

## Real-Postgres

`OM_PG_INTEGRATION=1 jest --config jest.config.cjs --runInBand 'src/modules/wms/.+\.integration\.test\.ts$'` (core's `test:pg-integration` config, testcontainers `postgres:16-alpine`): 4 suites / 22 tests pass, including the new `availabilityCalculation.integration.test.ts` (6/6). `yarn workspace @open-mercato/core test:pg-integration --listTests` selects it. The full core `test:pg-integration` set runs in CI.

## Integration suite (Playwright)

Not run locally: shared machine, with SA2b and CH1a resuming in parallel and package-scoped runs requested. TC-WMS-AVAIL-001, TC-AVAIL-002 and TC-AVAIL-005 are expected unchanged. TC-WMS-AVAIL-001 seeds a variant-level profile on a `bin` location with no lots and no pool, and TC-AVAIL-002/005 seed no `wms` stock. CI is their first run.

## Design-system / style pass

Skipped: no UI file touched.
