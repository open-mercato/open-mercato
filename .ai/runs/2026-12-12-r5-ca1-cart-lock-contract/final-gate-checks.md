# Final gate — r5-ca1-cart-lock-contract

**Recorded:** 2026-12-12T13:21:06Z
**Head:** 2be6cd5f9f
**Runner:** local mode (no compose `app` container running)

## `validation.commands`

| # | Command | Result |
|---|---|---|
| 1 | `yarn build:packages` | pass (29 s) |
| 2 | `yarn generate` | pass (29 s) |
| 3 | `yarn build:packages` | pass |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass |
| 6 | `yarn i18n:check-usage` | pass |
| 7 | `yarn typecheck` | pass (48 s) |
| 8 | `yarn test` | 96 of 97 turbo tasks green; one failure: `@open-mercato/cli` `module-facts.bc-guard.test.ts` CPU budget (134 s, then 96 s alone, vs a 90 s cap). Environmental: load average ~20 on 12 cores from parallel agents' gates; the guard measures ~7 s on an idle workstation, and this PR does not touch `packages/cli` (one event id and two cart migrations only). Left to CI. |
| 9 | `yarn build:app` | pass (10 m 30 s) |

## Step-specific gate (CA1 prompt)

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/cart test` | pass (included in step 8; also run at checkpoint 1) |
| `yarn workspace @open-mercato/cart test:pg-integration` | pass at checkpoint 1 (5 suites, 30 tests); new `lockContract.realCommands.integration.test.ts` (TC-CART-LOCK-09/12) passed 6/6 at Step 3.1. Suites selected: LOCK-09 + LOCK-12, ENC-01, CA0 `statusTransitionRaces`, CA0b `promotionWritesVsLock.realCommands`, plus `promotionContext` and `Migration20261027113555` |
| `yarn generate` | `cart.lock.extended` listed in the events registry |
| `yarn db:generate` | `cart: no changes` after this branch's migration; unrelated forms/query_index/wms output (pre-existing drift on main) discarded |

## Integration suite (`om-integration-tests`)

Playwright skipped with reason: no HTTP route, page or UI changed. `cart.lock` / `unlock` / `markConverted` have no HTTP caller until CH4; their behaviour is proven by the unit suites and the real-PostgreSQL command suites above. The existing `TC-CART-SWEEP-03` Playwright case (release-stale-locks) keeps its assertions (status active, lock columns null) and runs in CI.

## Design-system pass

Not applicable: no UI files changed.
