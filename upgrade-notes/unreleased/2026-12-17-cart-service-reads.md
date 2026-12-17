---
pr: 13017
spec: 2026-08-14-cart-module
---

## cartService gains optional reads for baskets and proposal carts (#13017)

No database migration.

- `cartService` gains four read methods: `getForOrganizations`, `resolveBasketByToken`, `getProposalCartLines` and `getProposalCartPricedLines`, with their input and result types exported from `@open-mercato/cart/modules/cart/lib/cartService` (and, deprecated, from the `@open-mercato/core` compat path). They are new and **optional** on the `CartService` type; the built-in `CartServiceImpl` implements all four. Each is a plain read: none writes, re-prices or dispatches a command.
- A DI replacement of `cartService` keeps compiling without them. While a method is missing, `assisted_selling` answers as its spec §6.0 says: `503` without `getForOrganizations` or `getProposalCartLines`, the unknown-cart `404` without `resolveBasketByToken`, and a proposal marked unavailable without `getProposalCartPricedLines`. Add the methods to the replacement before enabling assisted selling.
- `getForOrganizations({ tenantId, organizationIds, cartId })` returns a basket within the listed organizations of the tenant. `organizationIds: null` means every organization of the tenant; an empty list means none (`null`). A proposal cart id returns `null`.
- `resolveBasketByToken({ token, tenantId, organizationId, storeId })` takes the storefront scope the caller resolved from the request host. It returns `null` for an unknown token, a proposal cart, a missing tenant or organization, another tenant, organization or store (a `null` store matches only a storeless basket), or a scope that contradicts the caller's authenticated tenant or organization. It returns `customerUserId`; the caller applies the identified-buyer session binding (cart spec §8.4) itself.
- `getProposalCartLines` returns a proposal cart's live lines in line order (`[]` for a basket id or an unknown or purged proposal). `getProposalCartPricedLines` returns the stored pricing columns of those lines, never re-priced, or `null` once the proposal cart is gone or for a basket id.
