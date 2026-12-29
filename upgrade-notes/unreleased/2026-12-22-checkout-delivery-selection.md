---
pr: 14020
spec: 2026-03-19-checkout-simple-checkout
---

## Checkout delivery and payment selection (#14020)

Adds delivery selection, quoted totals with the delivery promotion, and gateway payment selection to the checkout session (Release 5, Phase B.3, step CH2b). The routes and response keys are additive. One migration adds a nullable column.

### Database

- `checkout_sessions.invalidation_reason` (text, nullable): `address_changed` or `cart_changed`. Migration `Migration20261222150136_checkout`. Existing rows read as `null`.

### Routes

All are buyer routes without staff auth. They read the session token from the `X-Checkout-Session-Token` header and answer the same `404` body for an unknown token, another buyer, a cart that is gone and another tenant's session.

- `POST /api/checkout/sessions/current/delivery` with the strict body `{ deliveryMethodCode }`. The code must be one of the current delivery options, else `422 delivery_unavailable`. The price, the delivery promotion and `quotedTotals` are computed on the server. If the session changed while the selection was priced, the route answers the platform optimistic-lock `409`. `deliveryWindowId` is not accepted yet (`400`).
- `GET /api/checkout/sessions/current/payment-methods` answers `{ methods: [{ kind: 'gateway', providerKey, label }] }`. It lists every configured payment gateway of the organization that supports the session currency. A pay-link session lists only its link's provider. `on_account` and `request_quote` are not offered yet.
- `POST /api/checkout/sessions/current/payment` with the strict body `{ paymentMethodCode }` (a listed provider key), else `422 payment_method_unavailable`. A change of method clears `quotedTotals`.
- `POST /api/checkout/sessions/current/step` with `to: 'review'` now re-prices `quotedTotals` from the stored delivery method.

### Rate limits

`POST …/delivery` and `POST …/payment` share the `/current` write limits (per session and per IP, fail-closed). `GET …/payment-methods` shares the `/current` read limit (`checkout-session-other-get`, fail-open).

### Response changes

- `GET …/delivery-options`: every option gains `costGross` (the gross shipping charge from `sales`) and `deliveryDiscount` (a non-negative magnitude, `0` when no delivery promotion applies), both `{ amount, currencyCode }`.
- The session view preserves `shippingMethod.cost` and every existing `quotedTotals` amount (`goodsGross`, `deliveryCost`, `deliveryDiscount`, `payableGross`) as decimal strings. New Money snapshots additionally populate optional `costMoney`, `goodsGrossMoney`, `deliveryCostMoney`, `deliveryDiscountMoney`, and `payableGrossMoney` fields with `{ amount, currencyCode }`. New consumers should prefer those fields; existing fields are deprecated with `earliest-removal=0.13.0` and remain available through at least one minor release. Reads retain legacy stored decimal-string snapshots without a database migration; their optional Money fields remain absent until repricing resolves the tenant currency. New state and calculations continue to use Money shapes.
- `invalidation` is `{ reason: 'address_changed' | 'cart_changed' }` after the quote was cleared, else `null`:
  - a new shipping address clears `shippingMethod` and `quotedTotals`, and a session past `delivery` goes back to `delivery`;
  - a cart change clears `quotedTotals` on the next `GET /current` without changing `updatedAt`;
  - the next delivery selection or review entry clears the reason.

### Cart service

- `CartService` gains the optional member `getCheckoutPricingInput({ cartId, tenantId, organizationId })`, a read of the basket without a lock (cart spec rev 10.20). A replacement `CartService` without it still works: checkout then shows no delivery discount and stores no `quotedTotals` at selection. `costGross` is still computed by `sales`.
