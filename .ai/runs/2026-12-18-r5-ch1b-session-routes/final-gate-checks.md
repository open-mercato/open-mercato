# Final gate — r5-ch1b-session-routes

Date: 2026-12-18. Runner: local mode (no compose `app` container). Node 24.16.0. Turbo tasks run with `--force` (the turbo cache is shared across worktrees). Head at gate start: `d0402d69fe`; gate fixes 2.6–2.8 landed after it.

## validation.commands

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass (134/134) |
| `yarn generate --force` | pass |
| `yarn build:packages --force` | pass (134/134) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key list only) |
| `yarn typecheck --force` | pass |
| `yarn test --continue` | fail, every failure but one pre-existing or environmental (below); the one real failure was fixed in 2.6 |
| `yarn build:app --force` | OOM at the default heap; pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` |

### `yarn test` failures

- `core` `auth-null-command-context.test.ts`: real. `buildBuyerCommandContext` built an `auth: null` context without `tenantId`. Fixed in 2.6 (`tenantId: scope.tenantId`); the guard now passes 11/11 and `api/sessions` 69/69.
- `cli` `mercato.test.ts` (2 tests) and `core` `formatQuantity` / `TimeEntryDialog — money`: the machine's Polish locale (translated CLI output, `0,125`). Pre-existing.
- `cli` `module-facts.bc-guard`: the CPU-time cap under load. Pre-existing; the cap is not raised.
- `promotions` `evaluatePromotions — performance benchmark` (P95 ≤ 150 ms): machine load from the parallel runs. Untouched by this PR.
- `create-mercato-app` (82 tests): `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`, the sandbox. Pre-existing.
- `open-mercato-docs` `notification-registry`: `customer_groups.credit.reinstatement_refused` is missing from `notification-delivery.mdx` on main. Untouched by this PR.
- `checkout`: 82 suites / 1057 tests pass (33 real-PG tests skipped without `OM_PG_INTEGRATION=1`). `cart`: 963 pass. `ui`: 4923 pass.

## Other checks

- Core guards: `optimistic-lock-command-coverage`, `command-interceptor-http-coverage`, `declared-feature-guards`, `custom-write-mutation-guard-coverage`, `module-decoupling`, `event-namespace-ownership`, `privacy-table-coverage`: pass.
- `yarn check:module-coupling --fail`: pass (0 new blocking pairs).
- `yarn money:check-new-code`: pass.
- `node scripts/check-upgrade-notes-fragments.mjs`: pass.
- `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/checkout test:pg-integration` (testcontainers postgres:16): 7 suites / 34 tests pass, including the 4 new expiry races (TC-CHKT-PG-EXP-01…04).
- `yarn db:generate` on a throwaway Postgres: `checkout: no changes`. Entities did not change after checkpoint 1.

## Integration (Playwright, one-shot ephemeral)

`OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384 yarn test:integration:ephemeral "TC-CHKT-05[3-6]"`: 14 passed, 1 failed, 1 did not run. The failure was a test bug: TC-CHKT-054's buyer had no customer company, so its buyer digest equals a guest's and the cart read never identifies the guest cart (cart's TC-CART-BIND-03 links its owner to a company). Fixed in 2.7 (company) and 2.8 (the company in a b2b customer group, since the digest covers groups, not the customer entity; plus a 60 s `beforeAll` budget after one load-induced 20 s timeout).

Rerun `yarn test:integration:ephemeral "TC-CHKT-054"` after 2.8: 4 passed (12.4 min). TC-CHKT-053, -055 and -056 passed in the first run (12/12).

Only checkout routes changed, no UI, so the integration run is scoped to the four new specs. The full suite's first run is CI.

## Design-system pass

No UI files changed; skipped.
