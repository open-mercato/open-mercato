---
pr: 13129
spec: 2026-08-14-cart-module
---

## Cart: full abandonment payload and promotion-code release when a basket ends (#13129)

No database migration. Event payloads are additive.

- `cart.cart.abandoned` now carries `{ cartId, tenantId, organizationId, storeId, channel, customerId, customerUserId, hasEmail, currencyCode, grandTotalGrossAmount, lineCount, lastActivityAt }` instead of `{ cartId }`. `hasEmail` is a boolean; the address is never in the payload, and neither is any line detail (a recovery flow re-reads through the admin API). `grandTotalGrossAmount` is a decimal string in `currencyCode` (or `null`), `lineCount` counts live lines including gift lines (`null` when the count could not be read), and `lastActivityAt` is an ISO-8601 string. Absent values are `null`.
- `cart.cart.merged` and `cart.cart.adopted` now carry `tenantId` and `organizationId`. Because `cart.cart.merged` is `clientBroadcast: true`, it now reaches staff SSE clients (DOM Event Bridge) of that tenant and organization; until now the bridge dropped it for lack of a tenant. The payload holds ids only.
- Abandoned, expired and merge-absorbed baskets release their promotion-code reservations at once, through `promotionCodeService.releaseCode`, instead of waiting for the promotions reservation TTL sweep. A buyer who returns to an abandoned basket finds the code dropped with the `promotion_no_longer_valid` warning (and `cart.promotion.no_longer_valid`) and must enter it again. Undoing a merge does not re-reserve the absorbed basket's codes either.
- `@open-mercato/cart/modules/cart/lib/sweepers` (and, deprecated, the `@open-mercato/core` compat path) exports `CartCodeServiceLike`, `CartSweepOptions` and `releaseCartCodeReservations`. `sweepAbandonedCarts` and `sweepExpiredCarts` keep their `(em, scope, now?)` signature and gain an optional last `options` argument: pass `{ codeService }` to release codes. A direct caller that omits it transitions and emits as before and releases nothing; the shipped workers pass `promotionCodeService`.
