# Checkpoint 1 — Steps 1.1–1.7 (checkout CH1b prerequisites)

**When:** 2026-12-17T10:02:40Z
**Runner:** local mode (no compose `app` container), Node 24.16.0
**Worktree:** .ai/tmp/om-auto-create-pr-loop/r5-ca3-checkout-seam-20261217-104103 on feat/r5-ca3-checkout-seam

| Check | Command | Result |
|-------|---------|--------|
| Cart unit suite | `yarn workspace @open-mercato/cart test` | pass — 41 suites, 771 tests (79 real-PG tests skipped without OM_PG_INTEGRATION) |
| Cart typecheck | `yarn workspace @open-mercato/cart typecheck` | pass |
| Checkout unit suite (consumer) | `yarn workspace @open-mercato/checkout test` | pass — 69 suites, 769 tests |
| Cart real-PostgreSQL suites | `yarn workspace @open-mercato/cart test:pg-integration` (testcontainers postgres:16) | pass — 11 suites, 80 tests |
| Migration | `yarn db:generate` (Step 1.2) | cart migration only; unrelated forms/query_index/wms output discarded |

New real-PostgreSQL coverage:
- `commands/__tests__/checkoutSeam.realCommands.integration.test.ts` — TC-CART-LOCK-13 fence half (stale attempt refused on unlock/extend/convert/re-lock, omitted-attempt matrix, unversioned bridge, converted_checkout_attempt, sweep clears checkout_attempt), TC-CART-CONC-09 different attempts of one session.
- `commands/__tests__/trustedPath.realCommands.integration.test.ts` — TC-CART-TRUST-06 (stored identity without the service, 503 and 409 refusals write nothing, customerUserId-only refresh re-prices with the refreshed buyer).

UI: none in this card — browser checks skipped.
