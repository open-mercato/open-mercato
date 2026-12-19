# Execution Plan — r5-ch2a-delivery-rate-quoting

**Date:** 2026-12-19
**Slug:** r5-ch2a-delivery-rate-quoting
**Branch:** feat/r5-ch2a-delivery-rate-quoting
**Base:** `origin/main` at `b384c4819b` (CH1b #13102 merged)
**Source spec:** .ai/specs/2026-03-19-checkout-simple-checkout.md (v2.4.17) — §3.3, §3.4, §4.3, §5.3, §9.0, §9.2, §9.3, §13 rate-limit row 4, §14a rows 18/23/24, §15 R10, §16, §17 CH2a; SPEC-029 §5.1.1
**Re-landing plan:** step CH2a of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-3, RL-7, RL-9, RL-35, RL-51…53; §7.6 checkout bullets); wave-7 pack part `CH2a`
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: `aac84cb6ad` (route, deliveryRateQuote, deliveryRateCache, deliveryAddress, constants hunk, rate-limit config), `efc2335eb9` (ecommerce patch schema and mergeStoreSettings), `6357f3931b` (currency drop, deliveryRateQuote hunks only).
**Tracking issue:** #13311 (wave 7)
**Claim run id:** 34aa5842-a8e7-4cfd-887e-1be0c3205ecf

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec text: checkout §4.3, §5.3, §9.0, §9.3, §14a, §16, §17 and SPEC-029 §5.1.1/§21 docs prerequisites | inline | done | f9e717a67b |
| 1 | 1.2 | ecommerce: optional settings.shipping (validators + mergeStoreSettings + tests) | inline | done | 6362aa63dd |
| 1 | 1.3 | wms: getPrimaryWarehouseAddress and the wmsWarehouseLookupService DI key | inline | done | 6e4d5bc8dd |
| 1 | 1.4 | checkout plumbing: @open-mercato/cache dependency, constants, rate-limit config, delivery_unavailable, i18n | inline | done | 0fe1b4208d |
| 1 | 1.5 | checkout lib/deliveryAddress.ts: §5.3 address mapping and cache hashes | inline | done | 1c9863513a |
| 2 | 2.1 | checkout lib/deliveryRateQuote.ts: computeDeliveryOptions; store context on resolveCurrentSession | inline | done | 42f77f309c |
| 2 | 2.2 | checkout lib/deliveryRateCache.ts: best-effort 5-minute cache | inline | done | f54abd38fc |
| 2 | 2.3 | Route GET /api/checkout/sessions/current/delivery-options with openapi and tests | inline | done | 9851550576 |
| 2 | 2.4 | Integration spec TC-CHKT-057, upgrade-notes fragment, spec changelog v2.4.19 | inline | done | 4bb70d69c4 |
| 2 | 2.4-review-fix | Review M1/N1: report swallowed delivery-quote and cache errors; tolerate an unparsable cart updatedAt | inline | done | (this commit) |

## Goal

`GET /api/checkout/sessions/current/delivery-options` returns carrier rates (organization's enabled shipping integrations, primary-warehouse origin, one default parcel) or the store's flat rate for the buyer's current session, and `422 delivery_unavailable` when neither exists.

## Scope

Steps 1–9 of the wave-7 CH2a implementation prompt map 1:1 to rows 1.1–2.4 above (prompt Step N = row N in order). Three packages: checkout, ecommerce, core `wms` (two existing files).

## Non-goals

POST /sessions/current/delivery, quoted_totals, §5.2 invalidation, delivery promotions, `costGross`/`deliveryDiscount`, payment-methods (CH2b); link flat-rate columns, `sales_channel_id`, their write path and form (CH3, D-CH2a-2); catalog package weights (D-CH2a-1); per-store/per-link provider lists; a store-settings UI for the flat rate; re-validation at submit (CH4/CH5a); any cart file; `ci.yml`; `lib/cartPeer.ts`.

## Owner decisions (plan §7.3)

- D-CH2a-1 = A (RL-51): one default parcel 1 kg, 30×20×10 cm; no cart-line or catalog read.
- D-CH2a-2 = A (RL-52): link flat-rate columns go to CH3; no migration here.
- D-CH2a-3 = A (RL-53): `wmsWarehouseLookupService` added here inside the existing `wms/lib/primaryWarehousePolicy.ts` and `wms/di.ts` (no new core runtime file; Enterprise Contribution Guard).
- RL-9: `@open-mercato/cache` declared in `packages/checkout/package.json`.

## Differences from the card / reference (R4: the spec wins)

- D1. Peer reads go through services (D-R5-CH5): `lib/cartLinesPeer.ts`, `lib/warehousePeer.ts`, `lib/storeSettingsPeer.ts` and `lib/linkFlatRate.ts` are not ported. Origin from `wmsWarehouseLookupService` (tryResolve); store flat rate from the request's resolved store context; cart from CH1b's `view`.
- D2. Carrier quoting is gated on `wmsWarehouseLookupService`, not on `wmsReservationService` (§3.3).
- D3. Providers come from the integrations registry (`getAllIntegrations()`, `hub === 'shipping_carriers'` with a `providerKey`, `integrationStateService.isEnabled` true), not from `listShippingAdapters()` (that value import would add a coupling pair checkout→shipping_carriers). A missing `integrationStateService` means no providers.
- D4. A missing or incomplete shipping address is not a `422`: no carrier call, only the flat rate (§5.3).
- D5. Address mapping is the spec's (§5.3) from CH1b's `checkoutSessionAddressSchema` keys; no alias list.
- D6. Money: session currency resolved once with `resolveCurrency`; carrier numbers become `Money` rounded half-up to the currency's places; the store flat rate is a decimal string read into `Money` and dropped if it has too many places; `cost` is a decimal string at the currency's places; an unresolvable session currency is `422 delivery_unavailable` plus `reportError`.
- D7. Response: `{ options: { deliveryMethodCode, providerKey, serviceCode, label, cost, currencyCode, estimatedDays, source }[], evaluatedAt }`. `costGross` and `deliveryDiscount` move to CH2b. The shipping tax rate stays on the internal cached option.
- D8. The flat-rate label is translated (`checkout.delivery.flatRateLabel`) when the response is built; the cache keeps the key.
- D9. Cache key cart hash = sha256(cartId + view.updatedAt), not a hash of lines (no line read).
- D10. Ecommerce lives in `packages/ecommerce`; the store update route is `PUT /api/ecommerce/stores` (id in body); gate `yarn workspace @open-mercato/ecommerce test`.
- D11. `EcommerceStoreSettings.shipping` is optional (`.optional()`, never `.prefault()`); amount is a decimal string, never a JSON number.
- D12. Link flat-rate columns and their migration leave the card (D-CH2a-2).
- D13. Upgrade notes are a fragment under `upgrade-notes/unreleased/`.
- D14. Nothing touches the step machine; no session-status gate on the GET.
- D15. `computeDeliveryOptions(container, { session, storeContext })` takes no translator: the flat-rate option carries `labelKey`, and the route translates it when the response is built, so the cache never holds a translated label (the prompt lists the translator as an input and also forbids a cached translation; the second wins).
- D16. `resolveRequestStoreScope` now delegates to a new `resolveRequestStoreContext`, which `resolveCurrentSession` calls once and returns as the additive `storeContext` field; the 404 rule is unchanged.
- D17. A carrier rate with a negative, non-finite or missing amount or service code is dropped with a warning; providers are deduplicated by `providerKey`; a failed `isEnabled` read skips that provider.
- D18. The checkout §21 entry is v2.4.19, not v2.4.18: SA3 (#13164) took v2.4.18 on main (the prompt allows renumbering).
- D19. TC-CHKT-057's carrier case runs only where the example module's `example_mock_shipping` integration exists and the organization has no primary warehouse without a full address (it never rewrites a shared warehouse); otherwise it skips with the reason.

## Audit findings carried (spec-level audit on main)

- S14 currency drop (kept, Must keep). S19 peer reads → services (D1). S20 money → Money handling (D6). S29 optional store key and link columns → D11, D12. No step audit `.ai/analysis/pre-implement-r5-ch2a.md` exists.

## Risks

- Split line ~1,250 code lines (R2). Estimate ~620.
- `wms` is also edited by AV3 (wmsReservationService.ts, different file); `yarn.lock` also edited by AV3: whoever merges second rebases.
- The Playwright spec may not run locally; the PR body says so if CI is its first run.

## External References

None (`--skill-url` not used).
