# Sales buyer price preselection (#12375)

Status: Implemented; pending review and release.

## Problem and solution
The line dialog of an order or quote lists the catalog prices of a product but selects none, so the customer's contract price depends on the operator noticing it. The catalog already knows which price a buyer gets: the cart asks `catalogBuyerPricingService`.

`GET /api/sales/buyer-price` asks the same service for a sales document. The query carries `kind`, `customerId`, `channelId`, `currencyCode`, `productId`, `variantId` and `quantity` in the product base unit. The answer is `{ price: { priceId, priceMode } | null }`: the identity of the winning row, not its amounts. The buyer is the customer, the live company of a person, and their customer groups and group price kind when `customer_groups` is enabled. A missing or foreign customer, another currency, or no matching row gives `null`.

The dialog selects that row on a new product line, badges it "Price for this customer" and resolves again when the variant, quantity or unit changes. It only replaces an empty price or the one it selected itself. A price the operator picked, or an amount they typed, stays. When a preselected price no longer applies, the field is emptied rather than left on a wrong amount. If the request fails, the operator chooses from the list as before.

Related correction: after a quantity or unit change the dialog used to fall back to the first listed price, or overwrite a typed amount, when the selected row no longer applied. It now keeps the amount as a manual price.

## Access
The route needs `catalog.products.view` plus `sales.orders.manage` or `sales.quotes.manage`, matching `kind`. Reads are limited to the caller's tenant and organization.

## Migration & Backward Compatibility
Additive: one read route, one method on `customerReferenceReader`, two optional dialog props and two translation keys. No database, ACL or line write contract change. The server still stores the submitted price.

## Coverage
- `api/buyer-price/__tests__/route.test.ts`: contract, tiers at and below their first quantity, channel, currency, person to company, groups and price kind, scope, permissions, validation.
- `components/documents/__tests__/LineItemDialog.buyerPrice.test.tsx`: preselection, badge, tier change, manual price kept, no match, failed request, late answers, unit conversion, tax rate.
- Integration path still to automate: create a customer with a contract price, open a quote, add the product, save, and read the stored unit price.

## Risks
- Lines already on a document are not repriced when its customer changes.
- A channel's storefront price kind is not applied; sales documents have no storefront binding.

## Changelog
- 2026-12-15: Added buyer price resolution and preselection for #12375.
