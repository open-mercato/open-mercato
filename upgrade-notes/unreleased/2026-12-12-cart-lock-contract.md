---
pr: 12389
spec: 2026-08-14-cart-module
---

## Cart checkout lock: bounded TTL, extend, lock purpose and session-bound unlock and conversion (#12389)

Adds one nullable column, `carts.lock_purpose`, and a data migration that turns on encryption of the cart's `email` and `note` for tenants that already use tenant data encryption. Run `yarn db:migrate`.

### Session binding on `cartService.unlock` and `cartService.markConverted` (deprecation)

`checkoutSessionId` on `cart.unlock` / `cart.markConverted` (and the `cartService` methods that run them) is still optional in this release.

- **Passed:** it is enforced. A different session, a cart that is not locked, or (for `markConverted`) a lock whose expiry has passed answers the uniform `404` and changes nothing.
- **Omitted:** the call behaves as before, and the cart module logs the warning `cart.session_binding.missing` with the command, the calling module and the cart id, once per caller and process.
- **Next minor release (earliest 0.13.0):** the field becomes required and an omitted id is the uniform `404`.

**What to change:** pass the checkout session that took the lock on every `unlock` and `markConverted` call. Search your logs for `cart.session_binding.missing` to find callers that still omit it.

### `cart.lock` changes

| Change | Detail |
|---|---|
| `lockTtlMs` (new, optional) | Lock lifetime in ms, 60 000 to 86 400 000. Outside that range: `400 invalid_lock_ttl_ms`. Omitted: the configured default (30 min). |
| Same-session extend | A `lock` by the session that holds a live lock now extends `lock_expires_at` without re-pricing and returns `extended: true`, emitting the new event `cart.lock.extended` (`{ cartId, tenantId, organizationId, checkoutSessionId }`). Before, it answered `423 cart_locked`. |
| `extendOnly` (new, optional) | Extends this session's live lock or answers `409 cart_lock_lost`; it never takes a fresh lock. |
| `purpose` (new, optional) | `'order'` (default) or `'quote'`, stored in `lock_purpose`. `markConverted` with `salesOrderId` on a quote lock, or `salesQuoteId` on an order lock, answers `409 cart_lock_purpose_mismatch` and writes nothing. |
| Result | `CartLockResult` gains optional `extended` (`true` for an extend, `false` for a fresh lock); the built-in command always sets it. A `cartService` replacement that returns the previous `{ cart, priceChanges }` still compiles; return `extended` when you can. Callers read `extended === true`. |
| Abandoned basket | Reactivated and locked. Before: `404`. |
| Merged, expired or converted cart | `409 cart_not_active` with `status`. Before: `404`. |
| Lapsed lock of the same session | A fresh lock, run in full (re-price, visibility), never an extend. |
| Lost race | A session that loses a concurrent lock race to another session gets `423 cart_locked`; one that finds its own live lock gets `409 cart_lock_conflict`. |

### `release-stale-locks`

The sweeper now releases each cart under the cart lock and re-reads the expiry first, so an extend that lands first keeps the lock. A cart whose lock is busy is skipped until the next run. Each released cart emits `cart.lock.timed_out` (`{ cartId, tenantId, organizationId, checkoutSessionId }`) after the commit, and `lock_purpose` is cleared with the other lock columns. `unlock` clears it too.

### Encryption of `email` and `note`

`Migration20261212123500_cart` adds the `cart:cart` encryption map (`email`, `note`) for every tenant that already has an active encryption map, so new writes are encrypted. Existing rows stay readable and are re-encrypted on their next write. Tenants without tenant data encryption are unaffected.
