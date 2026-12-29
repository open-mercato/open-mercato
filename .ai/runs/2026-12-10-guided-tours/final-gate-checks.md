# Final gate — guided-tours

- **Recorded:** 2026-12-10T15:20:23Z
- **Head:** 6582efaf7f
- **Runner:** local mode (no Docker app container available)

## validation.commands (in order)

| # | Command | Result |
|---|---|---|
| 1 | yarn build:packages | pass |
| 2 | yarn generate | pass |
| 3 | yarn build:packages | pass |
| 4 | yarn i18n:check-sync | pass |
| 5 | yarn i18n:check-values --baseline | pass |
| 6 | yarn i18n:check-usage | pass |
| 7 | yarn typecheck | pass |
| 8 | yarn test | first run: 80/82 turbo tasks green; create-mercato-app failed. Fixed the regression this PR caused (application-csp.test.ts dependency allowlist, 2.2-review-fix 6582efaf7f). Re-run of the create-app suite: 1272 pass, 1 fail — "session-share preparer … ZIP" needs the Info-ZIP `unzip` binary, absent on this host (environment, unrelated to this PR). |
| 9 | yarn build:app | pass |

## Integration suite

Not executed: no Docker/Postgres and no runnable browser in this environment (chromium missing libnspr4.so; Playwright MCP denied). Authored suites: TC-GUIDED-TOURS-EMBED-001, TC-GUIDED-TOURS-STANDALONE-001/002 (compile-checked; self-skip unless GUIDED_TOUR_* env enabled). CI decides; ci-scope.json intentionally unchanged per user decision.

## Design-system / style pass

`eslint --config eslint.ds.config.mjs` over all changed non-test sources: 0 errors (warnings only; DataTable raw <tr> warnings are on pre-existing lines). Manual scan of new guided-tours TSX: no hardcoded status colours, arbitrary values, or dark: overrides.
