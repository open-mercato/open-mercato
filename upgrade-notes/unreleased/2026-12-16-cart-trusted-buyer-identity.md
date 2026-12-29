---
pr: 12746
spec: 2026-08-14-cart-module
---

## Trusted carts resolve the named buyer, and pay-link carts can carry a fixed line price (#12746)

`cart.create` on its trusted path (`pos`, `pay_link`, `agent`, `api`) now resolves a named buyer through `storeContextService.resolveForBuyer` when the `ecommerce` module provides it. The cart stores the buyer's person and company ids, customer groups, price kind, tax mode and buyer digest, so it prices at the buyer's own terms. Before, it stored only the `customerId` the caller passed, with no groups and no price kind.

| Caller | `storeContextService` not registered | Service without `resolveForBuyer` | Buyer or store refused |
|---|---|---|---|
| `api`, `agent`, `pos` naming a buyer | The caller's input is stored as before (`[customerId]`, no groups) | `503` `buyer_resolution_unavailable`, no cart created | The refusal's own status and code (`403 buyer_out_of_scope`, `403 store_out_of_scope`, `503 store_misconfigured`), no cart created |
| `pay_link` | A guest cart | A guest cart | A guest cart; the refusal is logged as a warning with the new cart's id |

**What to change:**

- **A replaced `StoreContextService`.** If your app registers its own `storeContextService` without `resolveForBuyer`, a trusted `api`/`agent`/`pos` cart that names a buyer now answers `503 buyer_resolution_unavailable`. Implement `resolveForBuyer`, or create the cart without a buyer.
- **Callers that relied on the old placeholder.** A buyer or store outside the caller's scope is now refused instead of stored. Handle the `403`/`503` codes above.
- **`tenantId` on `cart.create`.** The input may name a `tenantId`; it must equal the calling context's tenant, otherwise the command answers `403`. The tenant always comes from the context.
- **System contexts.** A context built with `buildTrustedCommandContext({ actorType: 'system', ... })` may now create `pay_link` carts only. Every other channel still needs a principal with its `cart.channel.*` feature.
- **`unit_price_override`.** `cart_lines` gains `unit_price_override_amount`, `unit_price_override_currency_code`, `unit_price_override_currency_decimal_places` and `unit_price_override_basis` (all nullable; run the migration). `cart.lines.add` accepts `unitPriceOverride: { amount: Money, basis: 'net' | 'gross' }` from a system context on a `pay_link` cart only (`403` otherwise, `400` for another currency). Re-pricing, quantity updates and undo keep that price. `cart.lines.bulkAdd` refuses the field with `400`. No public route accepts it.
