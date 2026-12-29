---
pr: 12567
spec: .ai/specs/2026-08-14-cart-module.md
---

## An identified cart answers only to its buyer's session on `/api/cart/current/*` (#12567)

No database migration.

**What stops working.** A cart that belongs to a signed-in buyer (`carts.customer_user_id` set) no longer answers to its `X-Cart-Token` alone. Every `/api/cart/current/*` route (`GET /current`, `POST /current/lines`, `PATCH` and `DELETE /current/lines/{lineId}`, `POST /current/lines/bulk`, `POST /current/promotions`, `DELETE /current/promotions/{id}`, `POST /current/merge` and `POST /current/undo-merge`) answers the same `404 { "error": "[internal] cart not found" }` as an unknown token when the request has no customer session, another buyer's session, or a staff JWT. The refused request changes nothing: no re-price, no re-identification, no activity stamp. A `POST /current/merge` whose `sourceToken` names another buyer's identified cart answers the same `404` as an unknown `sourceToken` and merges nothing. Guest carts are unchanged: the token alone still works.

Before this change, one anonymous `GET /current` with a kept token turned an identified cart into a guest cart and re-priced it to list prices.

**Storefront authors.**

1. Forward the buyer's customer session (the `customer_auth_token` cookie, or `Authorization: Bearer <customer JWT>`) together with `X-Cart-Token` on every `/api/cart/current/*` call for a signed-in buyer's cart.
2. After logout, drop the cart token and start a new guest cart with `POST /api/cart/current`. The old token no longer reaches the buyer's cart.
3. A later login merges the guest cart into the buyer's cart as before: `POST /api/cart/current/merge` with the buyer's session, the buyer's cart token in `X-Cart-Token` and the guest token as `sourceToken`.

**Operators.** Nothing to migrate or configure. Identified carts already stored are bound to their buyer on deploy. Storefront builds that do not forward the customer session yet will see more `404` responses on `/api/cart/current/*`: these are refusals, not errors. With `customer_accounts` disabled there is no customer session, so identified carts answer `404` and guest carts are unaffected; the `cart` module now declares `customer_accounts` as an optional dependency.

This is an Emergency Security Exception without a deprecation bridge; see the [record](../security-exceptions/2026-12-14-cart-identified-basket-session.md) and the cart spec §8.4 and §16a.
