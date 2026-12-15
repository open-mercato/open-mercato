---
pr: 12309
spec: 2026-08-14-cart-module
---

## Cart promotion writes and re-pricing take the cart lock (#12309)

`cart.promotions.apply`, `cart.promotions.remove` and `cart.reprice` now run under the cart advisory lock that line writes and `cart.lock` already take. After the lock is taken they read the cart again. If the cart is no longer `active` at that point, they write nothing.

| Operation | Refused when | Response |
|---|---|---|
| `POST /api/cart/current/promotions`, `DELETE /api/cart/current/promotions/:id`, `cart.reprice` | The cart stopped being `active` while the call waited for the cart lock, for example because a checkout lock (`cart.lock`) got there first | `409` `cart_not_active`, with the cart's `status` (`locked` in the checkout case) |
| The same promotion routes | The cart lock stayed busy for 15 seconds | `503` `cart_busy` with `Retry-After: 1` |

A cart that is already locked before the call starts still gets `423 cart_locked`. Line writes keep their own answers.

**What to change:**

- **Command interceptors.** `cart.promotions.apply` and `.remove` no longer dispatch `cart.reprice` through the command bus. They re-price the cart inside their own locked transaction. An interceptor registered on `cart.reprice` therefore no longer runs for promotion changes. Register it on `cart.promotions.apply` / `cart.promotions.remove` as well.
- **One transaction.** The promotion write and its re-pricing now commit together. If the re-pricing fails (for example `promotionsService.evaluate` throws), the applied code or the removal rolls back with it. Before this change the promotion write stayed committed and only the re-pricing failed.
- **Event timing.** `cart.promotion.applied`, `cart.promotion.removed` and the `cart.line.removed` event for a removed gift line are emitted after that combined commit. A removal releases the code reservation after the commit too. A refused or failed apply releases the reservation it took, unless the cart already held that code.
- **Storefront clients.** Handle `409 cart_not_active` from the promotion routes the same way as from line writes. Retry a `503 cart_busy` after `Retry-After`.
- **`GET /api/cart/current`.** A read that needs re-pricing waits at most 1 second for the cart lock. If it cannot re-price, it returns the stored cart without `priceChanges`.
