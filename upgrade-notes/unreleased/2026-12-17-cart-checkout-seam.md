---
pr: 12950
spec: 2026-08-14-cart-module
---

## Cart checkout seam: attempt fence, request-based lock, checkout reads, sales snapshot and conversion line map (#12950)

Adds four nullable columns to `carts` (`checkout_attempt`, `converted_checkout_attempt`, `converted_document_id`, `converted_document_kind`) and the check `carts_converted_document_check` (both document columns null, or an id with kind `order` or `quote`). Existing rows satisfy it. Run `yarn db:migrate`.

No shipped caller uses the new inputs and methods yet. Checkout CH1b and CH4 start using them.

### Attempt fence on `lock`, `unlock` and `markConverted`

- `checkoutAttempt` (new, optional, a positive integer of at most 2147483647, the `int` column's range; anything else is `400`) on `cart.lock`, `cart.unlock` and `cart.markConverted`. A lock now belongs to the pair `(checkoutSessionId, checkoutAttempt)`. An omitted attempt matches only a lock taken without one, so existing callers keep their behaviour.
- A call by another attempt of the same session gets the same answer as another session: `404` for `unlock` and `markConverted`, `409 cart_lock_lost` for `extendOnly`, `423 cart_locked` for a fresh lock. The lock it does not hold is never changed.
- An omitted `checkoutSessionId` on a lock taken with an attempt is the uniform `404`. The deprecated omitted-session bridge still works on a lock taken without one.
- `markConverted` copies the attempt to `converted_checkout_attempt`. `release-stale-locks` and `unlock` clear `checkout_attempt`.

### `cartService.lock({ request })` and the route context

- `request` (new, optional) on `cartService.lock`. For a fresh lock of a `storefront` cart without a `routeContext`, the service resolves one from it. It resolves none for `extendOnly`, for a retry on this holder's live lock, or for a cart the lock refuses anyway, so those calls get the command's own answer. When `ecommerce` is not installed, the context stays unset. A store resolution refusal keeps its own status and code.
- A fresh lock of a `storefront` cart without a route context is now `400 assortment_scope_required_for_storefront_channel`, and nothing is written. A context of another tenant, organization or store, or of another customer user on an identified cart, is the uniform `404`. Extends do not need a context.
- A route context passed for a non-storefront cart is ignored, so a request host's assortment never re-prices a `pay_link`, `api`, `pos` or `agent` cart.

### Buyer identity refresh on a fresh lock

A fresh lock of a non-storefront cart that has a buyer (`customer_id` or `customer_user_id`) re-resolves the buyer through `storeContextService.resolveForBuyer` before re-pricing, and stores the refreshed groups, price kind, tax mode and digest.

| Situation | Answer |
|---|---|
| `storeContextService` not registered | Locks with the stored identity |
| Registered without `resolveForBuyer` | `503 buyer_resolution_unavailable`, nothing written |
| `resolveForBuyer` refuses the buyer | `409 cart_buyer_unresolvable`, logged with the cart id, nothing written |

### New optional `cartService` methods

`getCheckoutView`, `resolveCheckoutCartByToken` and `getSalesSnapshot` are optional members of `CartService`, so a replacement written for Release 4 still compiles. Add them to a replacement: checkout answers `503 checkout_sessions_unavailable` without `getCheckoutView`.

- `getCheckoutView({ cartId, tenantId, organizationId })` returns the live cart for checkout, or `null` for an unknown, out-of-scope or proposal cart. Totals are exact decimal strings.
- `resolveCheckoutCartByToken({ token })` returns `{ cartId, tenantId, organizationId }` of the basket a cart token names, or `null`. It is the only cart read without a tenant scope, and it reads no encrypted field.
- `getSalesSnapshot({ cartId, tenantId, organizationId, checkoutSessionId, checkoutAttempt? })` returns the lines, order adjustments and applied codes behind `Cart.totals`, for a live lock held by that pair only; anything else is the uniform `404`.

### `markConverted`

- `lineMap` (new, optional): every live line of the cart once, gift lines included, each with the `salesOrderLineId` or `salesQuoteLineId` that matches the outcome. Anything else, and `salesOrderId` together with `salesQuoteId`, is `400 cart_convert_line_map_invalid` with nothing written. Omitted, the map is not checked.
- With a `checkoutSessionId` and a document id, the conversion records the document; the id must then be a UUID (`400` otherwise, nothing written). A `null` document id counts as absent. Calling `markConverted` again with the same session, attempt and document returns `{ cart, alreadyConverted: true }` and writes, emits and releases nothing. Any other replay, and a replay of a conversion without a recorded document, is the uniform `404`.
- `cart.cart.converted` gains `checkoutSessionId`, `salesOrderId`, `salesQuoteId` and `lineMap`, each `null` when absent.
- After a conversion commits, and before its events, the cart's code reservations are released through `promotionsService.releaseCode`, for the order and the quote outcome. `cart.cart.converted` carries the validated `lineMap`, without keys the schema does not know. A failed release is logged and reported and never fails the conversion.

### Gift codes

A gift line's promotion row now points at the gift line, and an entered gift code keeps its row on later re-prices. Before, the code was dropped on the second re-price and the gift line removed on the next one. Clients see two changes: a gift row in `appliedPromotions` now has `scope: 'line'` and the gift line's `cartLineId` (it was `'order'` and `null`), and an automatic gift promotion's row stays across re-prices instead of being pruned on the second one.
