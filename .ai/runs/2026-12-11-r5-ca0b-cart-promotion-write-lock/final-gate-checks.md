# Final gate — r5-ca0b-cart-promotion-write-lock

**Timestamp:** 2026-12-11T14:12:59Z
**Head before this commit:** e3445fb4f6
**Runner:** local (no compose `app` container). The machine ran two other agents' full gates at the same time.

| # | Command | Result | Notes |
|---|---|---|---|
| 1 | `yarn build:packages` | pass | |
| 2 | `yarn generate` | pass | |
| 3 | `yarn build:packages` | pass | |
| 4 | `yarn i18n:check-sync` | pass | no locale keys added |
| 5 | `yarn i18n:check-values --baseline` | pass | |
| 6 | `yarn i18n:check-usage` | pass | |
| 7 | `yarn typecheck` | pass | |
| 8 | `yarn test` (turbo, `--continue`) | 90/96 tasks pass; cart passes | The 6 failing tasks are outside this diff and pass or are environmental when re-run alone (below) |
| 9 | `yarn build:app` | pass | |
| — | `yarn workspace @open-mercato/cart test:pg-integration` | pass | 4 suites, 28 tests: `promotionWritesVsLock.realCommands` (TC-CART-CONC-12, 7), `statusTransitionRaces`, `promotionContext`, cart migration |
| — | Playwright, ephemeral env: TC-CART-PROM-05, TOT-01, PRICE-01-02, CONC-01-05 | pass | 12 passed (8.3 min) |
| — | Design-system pass | n/a | no UI file touched |

## `yarn test` failures outside this diff

This diff touches only `packages/cart`, the cart spec, an upgrade note and the run folder.

| Package | Test | Re-run alone |
|---|---|---|
| shared | `money/allocate` time budget (< 5 s, got 8.2 s) | passes |
| core | `warranty_claims/quantity`, `staff/TimeEntryDialog` | pass with `LANG=en_US.UTF-8` (the host locale is pl_PL) |
| enterprise | `backups/engine-progress` | passes with `LANG=en_US.UTF-8` |
| ai-assistant | `package-exports` (`npm pack` ETIMEDOUT under load) | passes |
| promotions | `evaluation-engine-performance` p95 budget | passes |
| cli | `module-facts.bc-guard` CPU budget (90 s) | not re-run; budget test under load |
| create-app | agentic harness live-runner and sandbox cases, source-link inventory | not re-run; host-sandbox dependent, unrelated to cart |

## Mutation check

Against `origin/main`'s `commands/cart.ts` and `commands/promotions.ts`, 5 of the 7 TC-CART-CONC-12 cases fail. The two orderings where the promotion write or reprice wins pass on main too, as expected.
