# Final gate — r5-cg2b-credit-service

**Time:** 2026-12-14T17:10:13Z · **Runner:** local (no compose `app` container; host locale `pl_PL.UTF-8`; machine shared with 2–3 other runners) · **Gate head:** `2350d927c3`, then targeted re-validation on the review-fix head `14769f0aff`

| # | Command | Result |
|---|---|---|
| 1 | `yarn build:packages` | ✅ |
| 2 | `yarn generate` | ✅ `events.generated.ts` imports the `customer_groups` events config with the five credit ids; no tracked file changed |
| 3 | `yarn build:packages` | ✅ |
| 4 | `yarn i18n:check-sync` | ✅ |
| 5 | `yarn i18n:check-values --baseline` | ✅ |
| 6 | `yarn i18n:check-usage` | ✅ |
| 7 | `yarn typecheck` | ✅ |
| + | `yarn lint` | ✅ (0 errors; existing warnings in `ui` and `app` only) |
| + | `yarn money:check-new-code` | ✅ no new money field outside `Money`/`MoneyColumns`; `.ai/money-allowlist.json` unchanged |
| + | `yarn workspace @open-mercato/customer-groups test:pg-integration` | ✅ 6 suites, 37 tests at the gate head; ✅ 6 suites, 38 tests at `14769f0aff` (testcontainers `postgres:16`; this PR's suite plus CG1's and CG2a's migration suites and the membership-scope suite) |
| + | core guard `moved-ecommerce-modules-compat` | ✅ |
| + | cli guard `module-facts.bc-guard` (standalone) | ✅ no cap raised |
| 8 | `yarn test` | ⚠️ exit 1; every failure is environmental and outside this diff (below). `@open-mercato/customer-groups`: 482 passed, 37 skipped (real-Postgres suites gated) |
| 9 | `yarn build:app` | ✅ |

## `yarn test` failures (none in a touched package)

- `@open-mercato/cli`: `module-facts BC resolve guard` build-time budget took 112.5 s of CPU against 90 s, under the shared load. The same guard passes standalone (row above). Turbo stopped at this failure, so the rest ran with `turbo run test --concurrency=2 --continue --filter=!@open-mercato/cli`.
- `@open-mercato/core`: `formatQuantity` ×2 and `TimeEntryDialog — money` expect `0.125` and `2.5` and get `0,125` and `2,5` (host locale `pl_PL`). All other core tests pass: 38,598 passed.
- `create-mercato-app`: the harness evidence tests fail with `bwrap: setting up uid map: Permission denied` (sandbox).

The same three classes of failure were recorded for CG2a (#12388). This PR changes only `packages/customer-groups`, the spec and the run folder. CI runs once the PR is ready and is the authoritative signal.

## Review fixes after the gate (`e8821affa3`, `14769f0aff`)

Re-validated with the package typecheck, the package unit suite (482 passed), `test:pg-integration` (38 passed) and `yarn money:check-new-code`. The fixes stay inside `packages/customer-groups`, so the full gate was not repeated. The lost-race regression case fails without `{ clear: true }` (row lost) and passes with it. A mutation check that removes the row lock fails cases (a) and (b).

## Integration suite (Playwright)

Not run locally; CI runs it (`ephemeral-integration`). The PR adds no HTTP route, page or UI. Its behaviour is proven by the real-Postgres suite above.

## Design-system / style pass

Skipped: no UI or style files in the diff.

## Size

1,132 code lines and 2,287 test lines, against the ~1,300 / ~2,400 estimate. No split needed.
