---
pr: 13102
spec: 2026-03-19-checkout-simple-checkout
---

## Checkout session routes, rate limits and session expiry (#13102)

Opens the checkout session aggregate of #12586 over HTTP (Release 5, Phase B.1). All routes are new, so no existing client changes. No database migration.

### Routes

- Buyer routes, no staff auth: `POST /api/checkout/sessions`, `GET` and `PATCH /api/checkout/sessions/current`, `POST /api/checkout/sessions/current/step`, `POST /api/checkout/sessions/current/cancel`.
- `POST /api/checkout/sessions` reads the cart from the `X-Cart-Token` header and returns the plaintext session token once, in `token`. Every `/current` route reads it from the `X-Checkout-Session-Token` header only. A token in the path or the query string is never accepted, and only its SHA-256 hash is stored.
- A session of an identified cart (`customer_user_id` set) answers only to that buyer's customer session, read live from the cart on every request (D-R5-21). An unknown token, another buyer, a staff JWT, a cart that is gone and a storefront host of another tenant all get the same `404 { "error": "not_found", "message": "…" }`.
- Staff routes: `GET /api/checkout/sessions` (paged, `pageSize` capped at 100, optional `status`) and `GET /api/checkout/sessions/:id` (the session and its event log). Both need `checkout.sessions.view`. Email, phone and addresses are `null` without `checkout.viewPii`.
- Refusals use the §9.2 body `{ "error": "<code>", "message": "<translated>", "details"?: … }` with the codes `invalid_request` (400), `not_found` (404), `session_not_open`, `submit_in_progress`, `cart_already_ordered`, `cart_not_active`, `cart_store_mismatch` (409), `steps_incomplete` (422, `details.steps`), `sales_channel_unresolved` (422), `cart_locked` (423) and `checkout_sessions_unavailable` (503). An optimistic-lock conflict (`x-om-ext-optimistic-lock-expected-updated-at`) keeps its standard 409 body.
- All five steps (`contact`, `addresses`, `delivery`, `payment`, `review`) stay required for every buyer. A forward `/step` move checks every step it leaves; a backward one always works.

### Rate limits

Four new env groups, each with `_POINTS`, `_DURATION` and `_BLOCK_DURATION`:

| Env prefix | Default | Key | When the limiter is missing |
|---|---|---|---|
| `RATE_LIMIT_CHECKOUT_SESSION_CREATE` | 20 / 60 s | client IP, else the cart token hash | `503` (fail-closed) |
| `RATE_LIMIT_CHECKOUT_SESSION_MUTATE_SESSION` | 60 / 60 s | session token hash | `503` (fail-closed) |
| `RATE_LIMIT_CHECKOUT_SESSION_MUTATE_IP` | 120 / 60 s | client IP, else the session token hash | `503` (fail-closed) |
| `RATE_LIMIT_CHECKOUT_SESSION_OTHER_GET` | 120 / 60 s | session token hash | request allowed (fail-open) |

The client IP comes from `X-Forwarded-For` only when `RATE_LIMIT_TRUST_PROXY_DEPTH` is set for your proxy chain. With the default `0` no client IP is known, and the per-IP limits fall back to the cart or session token hash, so one buyer never shares a bucket with every other buyer. Set the depth behind a proxy to get the per-IP limits.

Every `/current` write takes both mutate buckets. A deployment without a registered `rateLimiterService` answers `503` on the buyer write routes (§14a row 14).

### Session expiry

- New worker `checkout:expire-checkout-sessions` on queue `checkout-expire-sessions` moves `open` and `awaiting_approval` sessions past `expires_at` to `expired`, records `session_expired` and emits `checkout.session.expired`. It touches no pay-link counter and nothing on the cart.
- New tenants and organizations get a 5-minute schedule for it from `setup.ts`. Existing organizations get it from the module-owned upgrade action `checkout.register-schedules` (0.12.0). It runs at startup when `UPGRADE_ACTIONS_ENABLED` is set, or from the upgrade-actions UI or CLI. Without the scheduler module nothing is registered.

### Schema snapshot

The checkout snapshot now records the `checkout_links_slug_index` and `checkout_transactions_organization_id_tenant_id_li_7548d_index` unique indexes, which MikroORM 7 dropped from the `@Index({ options: { unique: true } })` declarations. The indexes already exist in deployed databases. This is a snapshot-only correction with no SQL and no migration.
