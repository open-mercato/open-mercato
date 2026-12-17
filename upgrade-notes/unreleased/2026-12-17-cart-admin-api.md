---
pr: 13020
spec: 2026-08-14-cart-module
---

## Admin cart API: list, detail and forced re-price (#13020)

The `cart` module gains three staff routes:

| Route | Feature | What it does |
|---|---|---|
| `GET /api/cart/carts` | `cart.carts.view` | Lists baskets of the caller's organizations (filters: `kind`, `proposedToCartId`, `status`, `channel`, `storeId`, `customerId`, `requiresApproval`, `lastActivityFrom`/`To`, `ids`; sort by `lastActivityAt` or `grandTotalGrossAmount`; `pageSize` at most 100). |
| `GET /api/cart/carts/:id` | `cart.carts.view` | One cart with its lines, warnings and merge history. `email` and `note` are decrypted. `approval` is `null` until the approval gate lands. |
| `POST /api/cart/carts/:id/reprice` | `cart.carts.manage` | Re-prices an `active` or `abandoned` basket. The optimistic-lock header is required; a stale one answers `409` with the current cart. |

`kind=proposal` on the list, and the detail of a proposal cart, also need `cart.proposals.view` (`403` otherwise).

**What to change:**

- **Migration.** `carts` gains `grand_total_gross_amount`, a stored generated `numeric` read from `totals`, plus two indexes. Adding a stored generated column rewrites `carts` once: plan a maintenance window when the table is large. Nothing writes the column.
- **`'admin_reprice'`.** It is a new `CartPriceChangeReason`, so a `priceChanges[].reason` can now carry it. An exhaustive `switch` over that union must add the case.
- **`cart.reprice` and abandoned carts.** The command accepts an `abandoned` cart for `trigger: 'admin_reprice'` only, without reactivating it or moving `last_activity_at`. Every other trigger still answers `409 cart_not_active`.
- **A replaced `StoreContextService`.** If your app registers its own `storeContextService` without `resolveForBuyer`, an admin re-price of a cart with a buyer, or of a storefront cart, answers `503 buyer_resolution_unavailable`. Implement `resolveForBuyer`. A refused buyer answers `409 cart_buyer_unresolvable`, a misconfigured store `503 store_misconfigured`; nothing is written in either case.
