---
pr: 13341
spec: 2026-03-19-checkout-simple-checkout
---

## Checkout delivery options and the store flat rate (#13341)

Adds the delivery-rate quote of the checkout session (Release 5, Phase B.3, step CH2a). Everything here is additive. No database migration.

### Route

- New buyer route `GET /api/checkout/sessions/current/delivery-options`, no staff auth. It reads the session token from the `X-Checkout-Session-Token` header only, like the other `/current` routes, and answers the same `404` body for an unknown token, another buyer, a cart that is gone and another tenant's session.
- `200 { options: [{ deliveryMethodCode, providerKey, serviceCode, label, cost, currencyCode, estimatedDays, source }], evaluatedAt }`. `cost` is a net money amount `{ amount, currencyCode }` (`serializeMoney` / `MoneyInput`; precision from `/api/currencies/currencies`) in the session currency. `source` is `carrier` or `flat_rate`.
- Without a carrier rate and without a store flat rate in the session currency it answers `422 { "error": "delivery_unavailable", "message": "…" }`.
- Answers are cached for 5 minutes per session, shipping address and cart version through the `cache` service. Without a cache service every request is quoted afresh.

### Rate limit

| Env prefix | Default | Key | When the limiter is missing |
|---|---|---|---|
| `RATE_LIMIT_CHECKOUT_DELIVERY_OPTIONS` (`_POINTS`, `_DURATION`, `_BLOCK_DURATION`) | 30 / 60 s | session token hash | `503` (fail-closed) |

### Carriers

- Carriers are quoted only for an organization that has an active primary `wms` warehouse with a full address (line 1, city, postal code, country) and at least one enabled shipping integration (`hub: 'shipping_carriers'`). Every enabled integration is asked; there is no per-store provider list.
- Each cart is sent as one default parcel: 1 kg, 30×20×10 cm.
- A rate in another currency than the session is dropped. Without carriers, or when every carrier fails, the store flat rate is offered.
- New DI key `wmsWarehouseLookupService` (`getPrimaryWarehouseAddress({ tenantId, organizationId })`) in `wms`.
- `integrationStateService` gains `resolveEnabledStates(integrationIds, { tenantId, organizationId })`, which returns a `Map<integrationId, boolean>` from one scoped query, with the integration's default state when no row is stored. Checkout reads every shipping integration's state through it in one statement per quote. A replacement `integrationStateService` without the method still works: checkout then reads the states concurrently through `isEnabled`.

### Store setting

- `EcommerceStoreSettings` gains the optional key `shipping: { flatRate: MoneySnapshot | null, taxRate: "<decimal string 0–100>" | null }`.
- Send `flatRate` as a `MoneyInput` (on `POST` and `PUT /api/ecommerce/stores`) (`{ "amount": "9.90", "currencyCode": "EUR" }`). The route resolves it against an active currency of the organization and stores a `MoneySnapshot` (`{ amount, currencyCode, currencyDecimalPlaces }`); an unknown currency or more decimal places than the currency allows answers `400` on `settings.shipping.flatRate`. A `currencyDecimalPlaces` sent by the client is ignored.
- Set it through `PUT /api/ecommerce/stores` with `settings.shipping`. The whole `shipping` object is replaced, as with `contact` and `seo`; a `PUT` without `settings.shipping` keeps the stored value.
- The key now appears in store responses and in the public storefront context.
- Rolling back after a store saved `shipping`: older code validates store settings strictly, so it serves that store's settings as defaults until the `shipping` key is removed from the row.
