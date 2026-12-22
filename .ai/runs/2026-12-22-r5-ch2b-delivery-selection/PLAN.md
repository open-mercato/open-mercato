# Execution Plan — r5-ch2b-delivery-selection

**Date:** 2026-12-22
**Slug:** r5-ch2b-delivery-selection
**Branch:** feat/r5-ch2b-delivery-selection
**Base:** `origin/main` at `cd20585870` (CH2a #13341 merged)
**Source spec:** .ai/specs/2026-03-19-checkout-simple-checkout.md (v2.4.19) — §3.3, §3.4, §4.1, §5.2–§5.5, §7.1 checks 7/10, §7.2 "Money" and step 2, §9.0, §9.2, §9.3, §11, §12.1 "Gateway route activation", §13, §16, §17 CH2b, §21 v2.4.19; cart spec §3.1a and §6; SPEC-055 "deliveryCost basis" and "Resolved Effect Types"
**Re-landing plan:** step CH2b of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; R1–R14; §7.3 RL-23, RL-26, RL-35, RL-51, RL-52, RL-69, RL-70; §7.6 checkout bullets); wave-8 pack part `CH2b` (`.ai/plans/wave8-parts/CH2b.md`, primary checkout)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: original Step 2.13 `aac84cb6ad` (delivery route, `commands/delivery.ts` logic, `promotionsDeliveryEvaluation.ts`, the gateway block of `paymentMethods.ts`, the payment-methods route, their tests) and fix `c8b9531a76` (Finding 3 only).
**Tracking issue:** #13851 (wave 8)
**Claim run id:** 4f6f5cc4-91e5-42a7-9311-37b31106e00a

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec text: checkout §4.1, §5.2, §5.4, §5.5, §9.3, §11, §16, §17 and cart §3.1a docs prerequisites | inline | done | 7456e0b3d7 |
| 1 | 1.2 | cart: optional cartService.getCheckoutPricingInput read | inline | done | d95ead583e |
| 1 | 1.3 | checkout plumbing: payment_method_unavailable, select schemas, Money view shapes, invalidation_reason column, async buildInput | inline | done | 4a14857a67 |
| 1 | 1.4 | checkout lib/deliveryPricing.ts and lib/promotionsDeliveryEvaluation.ts | inline | done | 493983437d |
| 1 | 1.5 | GET delivery-options gains costGross and deliveryDiscount | inline | done | f3bf6bd86f |
| 2 | 2.1 | POST /sessions/current/delivery through checkout.session.update | inline | done | 0ebca597e4 |
| 2 | 2.2 | §5.2 invalidation: address change, cart change on GET, review entry re-pricing | inline | done | d6a8da711e |
| 2 | 2.3 | Payment methods listing and POST /sessions/current/payment | inline | done | 0c082af642 |
| 2 | 2.4 | Guards, generate and the upgrade-notes fragment | inline | done | d7e2b5432e |
| 3 | 3.1 | Integration specs TC-CHKT-058 and TC-CHKT-059 | inline | done | 95fe2f4075 |
| 3 | 3.2 | Checkout spec §21 v2.4.20 and cart spec rev line | inline | done | e3fabf56da |

Prompt Step N maps to row N in table order (prompt Step 1 = 1.1 … Step 11 = 3.2).

## Goal

The buyer selects a delivery method at a server-resolved price with the delivery promotion applied, sees `costGross` and `deliveryDiscount` on every option, gets the full `quoted_totals` (also on entering review), and lists and selects a gateway payment method. Address and cart changes invalidate the quote.

## Scope

Packages: checkout (routes, command, libs, entity + one migration, i18n, openapi, tests, integration specs), cart (one optional read on `CartService`, its builder in `lib/toSalesSnapshots.ts`, typecheck guard, tests), specs (checkout + cart), one upgrade-notes fragment. Nothing in promotions, sales or payment_gateways changes.

## Non-goals

`on_account`, `request_quote`, `unavailable`, `purchaseOrderNumber` (CH6a); the §12.1 gateway activation gate (CH5a, D-CH2b-2 = A); `deliveryWindowId` (plan gap: no sales delivery-window read); link carts and link flat rates (CH3, RL-52); catalog weights / more parcels (RL-51); per-store or per-link carrier and gateway lists; submit, rate and evaluation re-validation, step 6c (CH4/CH5a); any change to promotions or to the cart's totals; `lib/cartPeer.ts` / `cartLinesPeer.ts`; a `checkout.session.selectDelivery` command.

## Owner decisions

- **D-CH2b-1 = A (RL-69, 2026-12-22).** New nullable column `checkout_sessions.invalidation_reason` (`address_changed | cart_changed`); one migration; snapshot gains exactly that column.
- **D-CH2b-2 = A (RL-70, 2026-12-22).** `GET /payment-methods` lists every configured gateway descriptor that supports the session currency (narrowed to the link's provider for a link session); the §12.1 gate lands with CH5a.

## Differences from the card / reference (R4, logged)

1. No `lib/cartPeer.ts`, no `cartLinesPeer.ts`, no raw peer-table reads (D-R5-CH5). The cart is read through the new optional `cartService.getCheckoutPricingInput` (RL-35 pattern). `getSalesSnapshot` cannot serve selection: it answers only for a live lock held by `(checkoutSessionId, checkoutAttempt)`.
2. Codes passed to promotions are every entered code on the cart (distinct non-null `code_id` among `CartPromotionApplication` rows, with `code_type`), never `appliedCodes` (rev 10.7 excludes a zeroed code-gated free-shipping promotion — c8b9531a76 Finding 3, Must keep).
3. No `checkout.session.selectDelivery` command and no `commands/delivery.ts`: §11 lists delivery and payment as inputs of `checkout.session.update`. Pricing runs in the route (buildInput) before the command, never inside the row-locked transaction; the command refuses a computation priced against another `updatedAt` with the platform optimistic-lock 409.
4. Full `quoted_totals` (goodsGross, deliveryCost gross, deliveryDiscount magnitude, payableGross from `salesCalculationService`, currencyCode, appliedPromotionIds, cartUpdatedAt, evaluatedAt), not the reference's partial one; one function `lib/deliveryPricing.ts` `priceDelivery` for CH4 to reuse.
5. Money shapes: `MoneySnapshot` stored, `Money` in lib code, `serializeMoney` over HTTP; `CheckoutShippingMethodSnapshot` / `CheckoutQuotedTotals` types change (always null on main before).
6. `POST /sessions/current/payment` ships here (spec §9.0/§17, audit D2), body `{ paymentMethodCode }` only; PO number is CH6a's.
7. `auth` is registered on a real Awilix child scope (`container.createScope()`), never on the request container itself.
8. `deliveryWindowId` is rejected by the strict schema (plan gap).

## Implementation details decided during the run

- Cart spec rev 10.20 (main has 10.18, CA7 #13852 takes 10.19).
- `cartService.getCheckoutPricingInput` is an optional member (`CartService` replacements without it keep compiling); it reads the basket with no lock and returns `CartSalesSnapshot` + `promotion { items, buyer, codes }` where `codes` are every entered code (zeroed codes included), `items` exclude gift and flagged lines.
- Migration `Migration20261222150136_checkout` (single ALTER from `yarn db:generate`; unrelated core output deleted), snapshot +1 column.
- `priceDelivery`: one `calculateDocumentTotals` over a lone shipping adjustment (net + `metadata.taxRate`) gives `costGross`; promotions get that gross as `deliveryCost`; payable = grand total gross of cart lines + cart adjustments + shipping + a gross-only `kind: 'discount'` adjustment with the same tax rate. Discount magnitudes of the selected method's effects are summed and capped at `costGross`.
- Deviation from the part: without the cart pricing input, `costGross` is still derived by `sales` (the part says `costGross = cost`); only `deliveryDiscount = 0` and `quotedTotals = null` fall back. `sales` is always present when checkout runs, so a net cost shown as gross would be wrong for no reason. Missing `salesCalculationService` answers 503 `checkout_sessions_unavailable`.
- `promotionsService` is resolved from `container.createScope()` with `auth: asValue({ tenantId, orgId })`; the request container never gains `auth`.
- `runCurrentSessionWrite.buildInput` may be async and receives the container; it runs after the mutation guards, before the command.
- `lib/sessionDeliveryOptions.ts` holds the option re-resolution shared by `GET …/delivery-options` and `POST …/delivery` (same address and cart hash, same cache).
- The stale-computation check compares the row's `updatedAt` with the session `updatedAt` the route priced against (`resolved.session.updatedAt`); a difference is `CrudHttpError(409, buildOptimisticLockConflictBody(...))`.
- Cart-change clear: `lib/quotedTotalsInvalidation.ts`, `em.execute(sql, params, 'run')` pinned to the stored `cartUpdatedAt`; the response is a copy with the cleared state. Proven on PostgreSQL (testcontainers, own throwaway DB).
- A pay-link session whose link is gone or has no `gatewayProviderKey` lists no methods. The gateway code stored by `POST …/payment` is the provider key.
- Address comparison is canonical JSON with sorted keys (key order alone is not a change).
- TC-CHKT-058/059: the delivery promotions are gated by a product rule on a fixture product so they never reach another spec's cart; the review-entry and two-gateway cases skip with a reason when the app has no (or fewer than two) configured gateways.

## Risks

- Cart overlap with CA7 #13852 (cart spec rev number, `cartService.ts`): whoever merges second rebases; this PR takes rev 10.20 (CA7 has 10.19).
- Checkout i18n conflicts with bot PRs #13807/#13809: mechanical.
- Real-Postgres suite and Playwright specs may run first in CI (R7).

## External References

None (`--skill-url` not passed).
