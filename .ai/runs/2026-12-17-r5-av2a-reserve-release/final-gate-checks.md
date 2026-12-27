# Final gate — r5-av2a-reserve-release

**Date:** 2026-12-17
**Runner:** local mode (no compose `app` container), Node 24.16.0, turbo tasks with `--force`
**Worktree:** .ai/tmp/om-auto-create-pr-loop/r5-av2a-reserve-release-20261217-134927 on feat/r5-av2a-reserve-release

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass |
| `yarn generate` | pass |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn check:module-coupling --fail` | pass |
| `yarn typecheck --force` | pass (134 tasks) |
| `yarn lint` | pass |
| `yarn test --force --continue` | 127/131 tasks pass; failures below |
| `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384 yarn build:app --force` | pass |
| availability `test:pg-integration` (testcontainers) | pass: 6 suites, 34 tests |
| core `wmsReservationService.integration` with `OM_PG_INTEGRATION=1` | pass: 14 tests |

`yarn test` failures:
- `@open-mercato/core` `moved-ecommerce-modules-compat.test.ts`: real, caused by this PR (the core compat copies of the availability locale files). Fixed in Step 2.6-gate-fix; the suite passes (479 tests).
- `@open-mercato/core` `TimeEntryDialog.test.tsx`, `time-tracking/reports/create/page.test.tsx`, `warranty_claims/quantity.test.ts`: pre-existing Polish-locale decimal formatting.
- `@open-mercato/cli` `module-facts.bc-guard.test.ts`: pre-existing extraction CPU-time cap (102 s against 90 s on a loaded machine; out of memory inside the full run). Not raised: this PR adds three event ids, nothing that changes extraction cost.
- `@open-mercato/promotions` `evaluation-engine-performance.test.ts`: pre-existing P95 timing benchmark.
- `create-mercato-app`: pre-existing live-harness sandbox cases (OMH-*) and `source-link-inventory`.

Integration suite (Playwright): not run. This PR adds no route, page or UI; the commands have no caller yet (CH4, CH6a). The real-Postgres suites above are the integration coverage §12 asks for.
Design-system pass: not applicable (no UI).
