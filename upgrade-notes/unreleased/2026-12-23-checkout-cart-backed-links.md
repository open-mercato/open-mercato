---
pr: 14193
spec: 2026-03-19-checkout-simple-checkout
---

## Checkout cart-backed simple checkout links (#14193)

A link with `checkoutType: 'simple_checkout'` now opens a checkout session over a cart seeded from the link's own cart template lines (Release 5, Phase B, step CH3). Links with `checkoutType: 'pay_link'` (the default) are unchanged.

### Database

Run `yarn db:migrate` (migration `Migration20261223161355_checkout`). It is additive:

- New table `checkout_link_cart_templates`: the ordered cart lines of one link (`link_id`, `product_id`, `variant_id`, `name`, `description`, `sku`, `quantity`, `unit_price_override_amount` / `_currency_code` / `_currency_decimal_places`, `currency_code`, `image_url`, `is_quantity_editable`, `sort_order`), soft-deleted through `deleted_at`.
- Six new nullable columns on `checkout_link_templates` and the same six on `checkout_links`: `sales_channel_id`, `flat_rate_shipping_amount`, `flat_rate_shipping_currency_code`, `flat_rate_shipping_currency_decimal_places`, `flat_rate_shipping_label`, `flat_rate_shipping_tax_rate`.
- Rollback: the migration's `down()` drops the columns; drop the table by hand after it.

### Link and template API

- New optional keys on the link and link-template create and update bodies and responses: `salesChannelId` (uuid), `flatRateShipping` (a `MoneyInput`, `{ "amount": "4.90", "currencyCode": "EUR" }`, answered as a money snapshot), `flatRateShippingLabel` and `flatRateShippingTaxRate` (a decimal string, 0 or more).
- `POST /api/checkout/links` and `PUT /api/checkout/links/:id` accept `cartTemplateLines`, and `GET /api/checkout/links/:id` returns it. On `PUT` the list is the full desired list in order: lines not named are deleted, named lines are updated, new lines are created; without the key the lines stay as they are. Each line needs a `productId`, a `quantity` from 1 to 10000 and a `currencyCode`; `unitPriceOverride` is an optional gross `MoneyInput` in the line currency. At most 100 lines, all in one currency (`422` otherwise). Lines are accepted only on `simple_checkout` links (`422` on `cartTemplateLines` for a pay link).
- The pricing fields of a `simple_checkout` link (`pricingMode` and its amounts) are no longer required; they are stored as sent.
- Link saves with `cartTemplateLines` commit the link, ordered line changes and action history together. Their returned operation restores the entire aggregate on undo/redo; stale aggregate replay returns `409 checkout_link_aggregate_conflict`. A failed child/history write leaves no partial save. Header-only writes leave lines unchanged, while an explicit empty list clears them.
- `audit_logs` is an optional dependency for cart-line history. If its scoped replay capabilities are unavailable, aggregate line changes answer `503 checkout_link_history_unavailable` before mutation; header-only and unchanged empty-list saves remain available.
- Four new undoable commands: `checkout.cartTemplate.create`, `checkout.cartTemplate.update`, `checkout.cartTemplate.delete` and `checkout.cartTemplate.reorder`, with the events `checkout.cartTemplate.created`, `.updated`, `.deleted` and `.reordered`.

### Sessions from a link

- `POST /api/checkout/sessions` now also accepts `{ "source": "link", "slug": "<link slug>" }`. It seeds a `pay_link` cart in the link's tenant and organization with the link's sales channel and template lines, in their order; a line with `unitPriceOverride` is priced at that fixed gross price, the others at the catalog price for the buyer (a logged-in customer of the link's organization) or for a guest. It ignores `X-Cart-Token`. With a valid `X-Checkout-Session-Token` of the same link it resumes that live session and seeds no second cart. The body takes no other keys (`400 invalid_request`), so a buyer cannot add lines.
- New refusals, in the §9.2 body `{ "error": "<code>", "message": "…" }`:

| Status | Code | When |
|---|---|---|
| `404` | `not_found` | Unknown, deleted, not published or `pay_link`-type slug, or a link of another tenant behind this store host |
| `403` | `link_password_required` | The link has a password and the request has no valid access cookie from `POST /api/checkout/pay/:slug/verify-password` |
| `422` | `link_unavailable` | The link has no lines, lines in more than one currency, or a line the cart refuses |
| `409` | `link_usage_limit_reached` | The link has no completion left (`maxCompletions`) |
| `422` | `sales_channel_unresolved` | The link has no sales channel |

- **Duplicate product lines.** Rows with the same product and resolved variant must both use catalog pricing or the same fixed gross price. Conflicting explicit rows are rejected by admin validation and before cart creation; a conflicting implicit/default-variant merge returns `422 link_unavailable`. Equal-price duplicates remain supported.

- **Pay-link slots.** A slot of a link with `maxCompletions` is reserved when the buyer submits the session (step CH4), never when a session is created. Creating a session only checks that a slot is still free and writes no counter.
- **Delivery.** A link session is quoted the link's flat rate (in the session currency only) instead of the store flat rate, and the link tax rate applies to its delivery options. When `flatRateShippingLabel` is set it replaces the translated flat-rate label.

### Phase A pay page

- `GET /api/checkout/pay/:slug` and `POST /api/checkout/pay/:slug/submit` answer their existing not-found `404` for a `simple_checkout` link, also for an admin preview; such a link opens only through `POST /api/checkout/sessions`. `POST /api/checkout/pay/:slug/verify-password` keeps working for it, because the link session needs its access cookie. Before this change a `simple_checkout` link opened as an ordinary pay page with its own price; if you relied on that, switch the link to `pay_link`.
