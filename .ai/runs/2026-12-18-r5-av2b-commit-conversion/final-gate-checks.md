# Final gate — 2026-12-18-r5-av2b-commit-conversion

- Head under test: `f110ed4e64` (branch `feat/r5-av2b-commit-conversion`, origin/main `84ccb99d0f` merged in).
- Runner: local mode (no compose `app` container; only another run's `ch1b-pg` container was up). Commands ran one at a time, each redirected to its own log with its exit code captured. Turbo tasks ran with `--force`.
- Machine shared with two other wave-6 runs, so timing-sensitive tests ran under load.

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass |
| `yarn generate` | pass, no tracked change afterwards |
| `yarn build:packages --force` (second) | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key list only) |
| `yarn check:module-coupling --fail` | pass: 0 new blocking pairs, 0 stale, 0 preset-breaking |
| `node --test __tests__/notification-registry.test.mjs` (apps/docs) | pass, 7/7 (red before the main merge only for the `customer_groups` row main has now) |
| `yarn workspace @open-mercato/availability test` | pass: 204 passed, 59 skipped (PG suites without the flag) |
| `yarn workspace @open-mercato/availability typecheck` | pass |
| `yarn workspace @open-mercato/core test src/modules/wms src/__tests__/moved-ecommerce-modules-compat src/__tests__/notification-channel-eligibility src/modules/notifications/__tests__/category-labels-coverage` | pass: 1927 passed, 46 skipped |
| `yarn workspace @open-mercato/availability test:pg-integration` | pass: 8 suites, 59 tests (testcontainers) |
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/core jest --config jest.config.cjs --runInBand 'src/modules/(wms\|wms_sales)/.+\.integration\.test\.ts$'` | pass: 9 suites, 45 tests. `cross-env` is not on the root PATH here, so the variable was set inline |
| `yarn typecheck --force` | pass |
| `yarn lint --force` | pass (warnings only) |
| `module-facts.bc-guard.test.ts` | pre-existing: CPU-time cap 90 s, measured 99.6 s and 127.4 s under load; cap not raised (brief) |
| `yarn test --force` | first run stopped at an enterprise `backups/retention` timeout (passes alone, 3/3); rerun with `--continue`: 128/132 tasks green. Failures: the bc-guard cap above; `cli` `mercato.test.ts`, `core` `TimeEntryDialog.test.tsx` and `warranty_claims/quantity.test.ts` (Polish system locale, 129/129 and 88/88 pass with `LC_ALL=C.UTF-8`); `promotions` performance P95 150.02 ms vs 150 ms (passes alone); `create-mercato-app` host-sandbox (bwrap) tests. All pre-existing or load-related, none in touched code |
| `yarn build:app` | OOM at the default heap (twice); pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` |

Integration suite: no Playwright coverage applies (no UI or HTTP route change; `availability.commit` has no caller yet). The real-Postgres suites above are the integration coverage for this step. DS pass: no UI files touched.

Code size: 891 added / 31 removed lines outside tests, docs, locales and the run folder, under the ~1.6k split line.
