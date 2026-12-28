# Final gate — r5-ca5-cart-abandonment-codes

**When:** 2026-12-18T14:56:12Z
**Runner:** local mode, turbo `--force` (no compose `app` container for this worktree)
**Head:** 104e3de9db on feat/r5-ca5-cart-abandonment-codes (origin/main 9dfad48fdc, nothing newer to merge)

## validation.commands

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass |
| `yarn generate --force` | pass |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn typecheck --force` | pass (138 tasks) |
| `yarn test --force --continue` | 129/132 tasks pass; cart 993 pass. Three failing tasks, all pre-existing and outside this diff (see below) |
| `yarn build:app --force` (`OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`) | pass |

Pre-existing `yarn test` failures (no file of this PR involved):
- `@open-mercato/cli` `src/__tests__/mercato.test.ts` (2): Polish locale prints translated CLI strings.
- `@open-mercato/cli` `module-facts.bc-guard.test.ts` (1): CPU-time cap under parallel load (122 s vs 90 s). Cap not raised.
- `@open-mercato/core` `warranty_claims/__tests__/quantity.test.ts` (2) and `staff/.../TimeEntryDialog.test.tsx` (1): Polish decimal separator (`2,5`, `0,00000001`).
- `create-mercato-app`: live-harness sandbox tests (`fake runner starts in its admitted directory…`, `live Codex adapter…`).

## Card gate

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/cart test` | pass — 993 |
| `yarn workspace @open-mercato/cart typecheck` | pass |
| `yarn workspace @open-mercato/cart test:pg-integration` (throwaway testcontainers Postgres) | pass — 15 suites, 110 tests, new suite included |
| `yarn workspace @open-mercato/core test moved-ecommerce-modules-compat module-decoupling` | pass — 505 |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn money:check-new-code` | pass — no finding, no allowlist entry needed |

## Integration suite (Playwright)

Not run locally: the machine is shared with other wave-6 runs and the ephemeral app stack is heavy. `__integration__/TC-CART-SWEEP-01-04-background-jobs.spec.ts` is unchanged; its workers now resolve `promotionCodeService` from the real bootstrapped container (`drainIntegrationQueue` → `createRequestContainer`, where promotions registers it). CI is its first run on this head.

## Design-system / style pass

Skipped: no UI file touched.
