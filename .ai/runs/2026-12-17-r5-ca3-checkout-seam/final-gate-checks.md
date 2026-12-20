# Final gate — r5-ca3-checkout-seam

**Runner:** local mode (no compose `app` container), Node 24.16.0, worktree `.ai/tmp/om-auto-create-pr-loop/r5-ca3-checkout-seam-20261217-104103` on `feat/r5-ca3-checkout-seam`. Turbo tasks ran with `--force` (the turbo cache is shared across worktrees).

## validation.commands

| # | Command | Result |
|---|---------|--------|
| 1 | `yarn build:packages --force` | pass (130/130) |
| 2 | `yarn generate --force` | pass, no tracked file changed |
| 3 | `yarn build:packages --force` | pass |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass |
| 6 | `yarn i18n:check-usage` | pass |
| 7 | `yarn typecheck --force` | pass (131/131) |
| 8 | `yarn test --force --continue` | 125/128 tasks pass; failures below |
| 9 | `yarn build:app --force` | pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`; the first try ran out of heap during type check while the test run was still going |

### `yarn test` failures

- `@open-mercato/core` `moved-ecommerce-modules-compat.test.ts`: caused by this branch (core keeps a byte-identical copy of the cart migration snapshot). Fixed in Step 2.5b; re-run green.
- `@open-mercato/core` `TimeEntryDialog.test.tsx`, `warranty_claims/__tests__/quantity.test.ts`: this machine's Polish locale (`0,00000001`). Green with `LANG=en_US.UTF-8`. Not related to this diff.
- `@open-mercato/cli` `module-facts.bc-guard.test.ts`: extraction CPU time 127 s against the 90 s cap. Known on this machine (wave-5 brief: do not raise the cap). The size assertions pass.
- `@open-mercato/cli` `src/lib/testing/__tests__/integration.test.ts`: failed under the full parallel run, 69/69 green alone.
- `create-mercato-app` (`source-link-inventory` and the harness runner tests): sandbox (bwrap) and live-agent harness tests. Known noise on this machine. Not related to this diff.

The cart, promotions, ecommerce and checkout packages pass.

## Card-specific checks

| Command | Result |
|---------|--------|
| `yarn workspace @open-mercato/cart test` | pass (42 suites, 833 tests) |
| `yarn workspace @open-mercato/cart typecheck` | pass |
| `yarn workspace @open-mercato/cart test:pg-integration` (testcontainers postgres:16) | pass (11 suites, 84 tests) |
| `yarn workspace @open-mercato/checkout test` | pass (69 suites, 769 tests) |
| `yarn check:module-coupling --fail` | pass, 0 new blocking pairs |
| `yarn money:check-new-code` | pass, no new monetary field |
| `yarn db:generate` (Step 1.2) | the cart migration only; the unrelated output was discarded |

## Integration suite (Playwright)

Not run locally. Running it needs a live app and database, and the wave-5 rules forbid using the shared dev database. This PR changes no route and no UI. The new behaviour has no shipped caller until checkout CH1b/CH4, and it is covered by the real-PostgreSQL suites above. CI's ephemeral integration job is the first full run.

## Design-system pass

Skipped: no UI file changed.

## After the review fixes (3d93749884)

| Command | Result |
|---------|--------|
| `yarn workspace @open-mercato/cart test` | pass (845 tests) |
| `yarn workspace @open-mercato/cart typecheck` | pass |
| `yarn workspace @open-mercato/cart test:pg-integration` | pass (84 tests) |
| `yarn workspace @open-mercato/checkout test` | pass (769 tests) |
