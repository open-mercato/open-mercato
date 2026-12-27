---
pr: 12567
surface: "/api/cart/current/* (STABLE §7)"
classification: STABLE
waiver_by: adeptofvoltron
spec: .ai/specs/2026-08-14-cart-module.md
---

## Identified cart bound to its buyer's session (2026-12-14)

STABLE API (§7): every `/api/cart/current/*` route now answers an identified cart (`carts.customer_user_id` set) only when the request carries that buyer's own customer session (cookie or Bearer customer JWT). Otherwise it answers the unknown-cart `404` and changes nothing. A `POST /current/merge` `sourceToken` that names another buyer's identified cart gets the same `404`.

**Why no bridge.** Token-only access to an identified cart is itself the vulnerability. Through Release 4 a request that presented the token re-identified the cart to whoever sent it (cart spec §8.4, finding X1): one anonymous `GET /current` with a kept token, for example on a shared workstation or kiosk after logout, turned a B2B buyer's cart into a guest cart, re-priced it away from the buyer's contract prices, and left it to the next holder of the token. A deprecation window that keeps token-only access keeps that path reachable, so deprecation steps 1–3 are waived. No flag, toggle or partial bridge keeps the old behaviour. Only the binding check is added: guest carts, response shapes and every other status code are unchanged.

**Migration.** Storefronts forward the customer session with `X-Cart-Token`, start a new guest cart after logout, and merge on login as before. Operators have nothing to migrate. See the [upgrade note](../unreleased/2026-12-14-cart-identified-basket-session.md) and the compatibility rationale in [cart spec §16a](../../.ai/specs/2026-08-14-cart-module.md) (D-R5-21 row).

The core-team waiver of deprecation steps 1–3 is granted by `adeptofvoltron` and acknowledged on [#12567](https://github.com/open-mercato/open-mercato/pull/12567#issuecomment-7728440962).
