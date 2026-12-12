# Checkpoint 1 — Steps 1.1..1.5

**Timestamp:** 2026-12-11T12:11:56Z
**Commits:** a3c8083597..6ec4b9bd1e
**Runner:** local (no compose `app` container running)
**Touched areas:** `packages/cart/src/modules/cart/commands/{cart,promotions}.ts`, `api/current/promotions/{route,[id]/route}.ts`, unit tests

| Check | Result | Notes |
|---|---|---|
| `yarn workspace @open-mercato/cart test` | pass | 33 suites passed, 2 skipped (real-PG suites without `OM_PG_INTEGRATION`); 541 tests passed |
| `yarn workspace @open-mercato/cart typecheck` | pass | after `yarn build:packages` + `yarn generate` |
| i18n / codegen | n/a | no locale key, no auto-discovered file added |
| UI verification | skipped | no UI file touched in this window |

Proved at unit level: `cart.reprice` takes `cart:lines:<cartId>` before its re-read and refuses an in-lock non-active cart with `409 cart_not_active` writing nothing; `cart.get` falls back to the stored cart on `cart_busy` / `cart_not_active` / `cart_locked`; apply and remove write and reprice in one locked transaction with no `cart.reprice` dispatch, emit and release only after commit, and release only a reservation the call created.
