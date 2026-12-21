# Final gate — r5-pr2-delivery-promotions

**Date:** 2026-12-16 (UTC) · **Runner:** local mode (no compose `app` container) · Node 24.16.0 · turbo tasks run with `--force` (shared turbo cache)
**Head under test:** ff6f812b71 (all five Steps done)

## `validation.commands`

| # | Command | Result |
|---|---------|--------|
| 1 | `yarn build:packages` | pass (129/129) |
| 2 | `yarn generate --force` | pass; no generated file changed in git |
| 3 | `yarn build:packages --force` | pass (129/129) |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass |
| 6 | `yarn i18n:check-usage` | pass |
| 7 | `yarn typecheck --force` | pass |
| 8 | `yarn test --force`, then `yarn test --continue` | 123/127 tasks pass; 4 failing tasks, all pre-existing or host-bound (below) |
| 9 | `yarn build:app --force` | pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` (the default heap ran out of memory on this host) |

### `yarn test` failures (none in code this PR touches)

- `@open-mercato/cli` `module-facts.bc-guard`: extraction CPU time 144.9 s vs the 90 s cap on the loaded host. Known pre-existing; cap not raised.
- `@open-mercato/promotions` `evaluation-engine-performance`: P95 budget 150 ms. Passed in the `--force` run, failed in the `--continue` run (189–322 ms at load average ~30). With main's five engine files it also measures 187 ms. Host contention.
- `@open-mercato/core`: `warranty_claims/quantity` and `staff/TimeEntryDialog` fail only under this machine's Polish locale (pass with `LC_ALL=en_US.UTF-8`); `customers/ScheduleActivityDialog` fails at the base commit's own dialog change (d34e855651). This PR changes only the five promotions compat locale JSON files in core.
- `create-mercato-app`: bubblewrap isolation probe (`bwrap: ... Operation not permitted`) on this host. Known pre-existing.

## Card gate

| Command | Result |
|---------|--------|
| `yarn workspace @open-mercato/promotions test` | 41/41 suites in the forced run (perf benchmark flaky on the host, above) |
| `yarn workspace @open-mercato/promotions typecheck` | pass |
| `yarn workspace @open-mercato/core test src/__tests__/moved-ecommerce-modules-compat` | 381 pass |
| `yarn workspace @open-mercato/cart test` | 650 pass, 52 skipped |
| `yarn agents:check-budget` | pass |
| `yarn check:module-coupling --fail` | pass (0 new blocking pairs) |
| `yarn lint --force` | core fails on 4 `react-hooks/rules-of-hooks` errors in `translations/TranslationManager.tsx` and `warranty_claims/__integration__/helpers/actionConflictFixtures.ts`, both untouched and on the base; no finding in promotions files |
| `yarn lint:ds` | pass (0 errors) |

## Integration suite

Not run locally: no runnable app in the worktree (no `apps/mercato/.env`, no compose app, and the shared dev database must not be migrated). CI is the first run of `TC-PROM-094`, `TC-PROM-095` and the regression specs `TC-PROM-073`, `TC-PROM-074`, `TC-PROM-002`, `TC-PROM-077`. `yarn workspace @open-mercato/promotions test:pg-integration` needs a throwaway Postgres; CI is its first run on this branch (no schema change in this PR).

## Design-system pass

The PR adds no `className`, color or spacing values; the UI change is option labels, one field spec and one echo string, all via `t()`. `yarn lint:ds` reports 0 errors.

## Re-gate after review fixes (5.1–5.4)

Scope: promotions only (validators, dynamic-labels allowlist, tests, docs). `yarn workspace @open-mercato/promotions test`: 41 suites, 566 tests pass (24 skipped, perf benchmark included). `yarn workspace @open-mercato/promotions typecheck`: pass. No locale, generated or cross-package file changed, so the earlier full-gate results stand.
