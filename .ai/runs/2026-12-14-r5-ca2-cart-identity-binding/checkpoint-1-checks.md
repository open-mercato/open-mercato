# Checkpoint 1 — r5-ca2-cart-identity-binding

**Recorded:** 2026-12-14T15:39:26Z
**Steps:** 1.1–1.5 (`9481cb0b30`..`8efe876ef4`), Phase 1 closed
**Touched areas:** `packages/cart/src/modules/cart` (`lib/customerSession.ts`, `lib/currentCartRoute.ts`, `commands/merge.ts`, `commands/cart.ts`, `index.ts`, `i18n/*`), `packages/core/src/compat/locales/cart/*`, `packages/core/src/modules/customer_accounts/lib/customerAuth.ts`
**Runner:** local mode (no compose `app` container running)

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/cart test` | pass — 38 suites, 641 tests (7 real-PG suites skipped without `OM_PG_INTEGRATION`) |
| `yarn workspace @open-mercato/cart typecheck` | pass |
| `yarn workspace @open-mercato/cart test:pg-integration` | pass — 8 suites, 41 tests, incl. the new `mergeIdentityBinding.realCommands.integration.test.ts` (3) and CA0/CA0b/CA1 suites unchanged |
| core `moved-ecommerce-modules-compat.test.ts` + `src/modules/customer_accounts` (jest, core config) | pass — 129 suites, 1674 tests |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs, 0 stale baseline pairs |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key count only; `cart.optionalRequires.customer_accounts` not reported) |
| `yarn build:packages`, `yarn generate` | pass (run before the typecheck; no tracked generated change) |
| Negative checks (scratch) | the reprice guard tests fail with `assertBuyerIdentityChangeAllowed` removed; the PostgreSQL race case fails with the in-lock merge re-check removed |

UI verification: skipped — no page, component or widget changed. The HTTP proof (`TC-CART-BIND-01-06`, Playwright) is Step 2.2.

Size so far: +105 code (incl. 10 locale lines) / +729 test lines; inside the R2 split rule (~220 / ~1,500).
