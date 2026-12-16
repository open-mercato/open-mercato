# Execution Plan — r5-ca2b-cart-trusted-path

**Date:** 2026-12-16
**Slug:** r5-ca2b-cart-trusted-path
**Branch:** feat/r5-ca2b-cart-trusted-path
**Base:** `origin/main` at `60340bed37` (F1, F3, CA2 #12567 merged)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.11) — §3.1a "Trusted command context (X10)", §4.2 `unit_price_override`, §6a.4 (rev 10 "Buyer identity on the trusted path", rev 10.5 "Absence and refusal, per cart caller", "The trusted pay-link seeding path" steps 1–4 with the rev 10.3 guest fallback), §14 `TC-CART-TRUST-01…05`, §15 CA2b row and migration note, §15a `buyer_resolution_unavailable` / `cart_buyer_unresolvable`, §16a DB schema row
**Related specs:** SPEC-029 §6.3 (callers table, pay-link row); checkout spec §4.3 "Seeding a cart from a template" steps 2–4 (the CH3 caller, not built here)
**Re-landing plan:** step CA2b of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-13 applies, RL-22 answered 2026-12-16: D-CA2b-1 = **A**)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: Step 2.9 `0ac273199e` (the D-R5-22 half: `commands/cart.ts`, the `cart.test.ts` describe "authenticated path — §6a.4/D-R5-22 trusted buyer-identity fill"), Step 3.5 `5bcf30e047` (cart files only), fix `2efd2b45b8` (the `cart.ts` one-liner). Reference migration `Migration20261027210000_cart.ts`.
**Claim run id:** a3528403-76af-4eb7-bf24-4525e73f2176

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Shared StorefrontResolutionError marker check in lib/storefrontResolutionError.ts | inline | done | a7d4f40ac1 |
| 1 | 1.2 | cart.create trusted path: resolveForBuyer identity, absence and refusal table, pay-link guest fallback, N1, systemActor | inline | done | fd54f0f45a |
| 1 | 1.3 | CartLine unit_price_override MoneyColumns and basis, migration and snapshot | inline | done | 219e585b30 |
| 1 | 1.4 | cart.lines.add override pricing, update and undo keep it, bulkAdd refuses it | inline | done | 0557e8173b |
| 1 | 1.5 | Re-price keeps the override, evaluated at execution time | inline | done | ecde7f8ce2 |
| 2 | 2.1 | Real-PostgreSQL TRUST-01…05 suite on the CA0b harness | inline | done | b2fa2110a8 |
| 2 | 2.2 | TRUST-02 HTTP half: public line bodies refuse unitPriceOverride | inline | done | 105ee8781c |
| 2 | 2.3 | Upgrade note and spec rev 10.12 | inline | done | 5cd4b0569e |
| 2 | 2.4-gate-fix | Gate fixes: money check type members, core compat snapshot copy | inline | done | 6c672ea1c1 |
| 3 | 3.1-review-fix | Review fixes: override lines store both unit sides (M1), override privilege scoped to the cart's tenant/org (m2), merge-replace undo test (m3) | inline | done | (this commit) |

`Exec` is `inline` for every Step: the run is itself a delegated session, and Steps 1.2–1.5 share one design (the identity table, the override shape and its pricing helper).

## Goal

`cart.create` on its trusted (non-storefront) path resolves a named buyer's company, groups, price kind, tax mode and digest through `storeContextService.resolveForBuyer`, with the spec's per-caller absence and refusal answers. A system context can create `pay_link` carts only, and such a cart falls back to a guest cart whenever identity is unavailable. That context can seed pay-link lines with a merchant-fixed unit price (`unit_price_override`) that no re-price, quantity update or undo overwrites.

## Scope (packages/cart/src/modules/cart unless stated)

- `lib/storefrontResolutionError.ts` (new): `isStorefrontResolutionError` (marker `Symbol.for('@open-mercato/ecommerce/StorefrontResolutionError')`), moved out of `lib/currentCartRoute.ts`; both files use it.
- `data/validators.ts`: optional `tenantId` on `cartCreateInputSchema`.
- `commands/cart.ts`: `resolveTrustedCartBuyerIdentity` (soft `tryResolve` of `storeContextService`, the absence/refusal table, the pay-link guest fallback), the identity fill in `createCartCommand`, `resolveTrustedCartScope` (N1), the `systemActor` branch of `requireChannelFeature`.
- `data/entities.ts`: `CartLine.unitPriceOverride` (`@Embedded(() => MoneyColumns, { prefix: 'unit_price_override_', nullable: true })`) and `unitPriceOverrideBasis` (`unit_price_override_basis` text null). Migration from `yarn db:generate` (fresh timestamp, only these four columns) and snapshot.
- `lib/unitPriceOverride.ts` (new): the stored override, its tax-rate source and its price snapshot, shared by `commands/lines.ts` and `lib/reprice.ts`.
- `commands/lines.ts`: `unitPriceOverride?: { amount: Money; basis: 'net' | 'gross' } | null` on `CartLinesAddInput`; `assertUnitPriceOverrideAllowed` (403 unless `ctx.systemActor === true` and `cart.channel === 'pay_link'`, before any pricing work); input checks (400 for another currency, an unknown basis or a negative amount); override pricing in both branches of `cart.lines.add`; `cart.lines.update` keeps the override; add-undo restores the previous override; `.bulkAdd` refuses an entry carrying `unitPriceOverride` (400) and keeps an existing line's override when it merges into it.
- `lib/reprice.ts`: the override branch inside the per-line closure of `buildCartLineRepricePhases`.
- `AGENTS.md` (cart): rule "Always" #3 names the override line.
- Tests: `lib/__tests__/storefrontResolutionError.test.ts`, `commands/__tests__/cart.test.ts`, `commands/__tests__/lines.test.ts`, `lib/__tests__/reprice.test.ts`, `commands/__tests__/trustedPath.realCommands.integration.test.ts` (+ harness extension), a route test for the TRUST-02 HTTP half.
- `upgrade-notes/unreleased/2026-12-16-cart-trusted-buyer-identity.md`; cart spec rev 10.12.

## Non-goals

- `'admin_reprice'` and the admin re-price identity refresh (CA4a, TRUST-07); the lock-time refresh (CA3, TRUST-06); `awaitingApprovalSince` (CA7); `requiresApproval` in the totals recompute (CA6).
- The checkout caller: `lib/payLinkCartSeed.ts`, `CheckoutLinkCartTemplate`, session create from a link (CH3).
- Override support in `.bulkAdd`.
- `PATCH /api/cart/current` and the guest-digest gap (plan §7.6).
- `cart.merge` copying override lines (pack note; a pay-link cart is never a merge source today).
- No route change: every public line body is already `.strict()`.

## Owner decision

- **D-CA2b-1 = A (RL-22, 2026-12-16).** `MoneyColumns` embed (`unit_price_override_amount`, `unit_price_override_currency_code`, `unit_price_override_currency_decimal_places`) plus `unit_price_override_basis`; command input `{ amount: Money, basis }`. Cart spec §4.2, the §15 CA2b gate and migration note, §16a DB schema row and §6a.4 step 2 are amended in this PR.
- Confirmations that stand (the prompt applies them): `pos` follows the `api`/`agent` row; `.bulkAdd` refuses the override; the N1 mismatch answers `403`; the refusal warning names the cart id.

## Differences from the card and the reference (spec wins, R4)

| # | Card / reference | This PR |
|---|---|---|
| 1 | Paths `packages/core/src/modules/cart`; gate `yarn workspace @open-mercato/core test` | `packages/cart/src/modules/cart` (#11938); `yarn workspace @open-mercato/cart test` |
| 2 | Local `tryResolveStoreContextService` try/catch | `tryResolve` from `@open-mercato/shared/lib/di/tryResolve` (spec "taken with `tryResolve`", core AGENTS.md "Cross-Module Coupling"); a construction error now propagates instead of reading as "not registered" |
| 3 | `resolveTrustedCartBuyerIdentity` returns `null` when the service or the method is missing; a `StorefrontResolutionError` escapes unmapped | §6a.4 absence/refusal table (rev 10.5, D-R5-CA19): `api`/`agent`/`pos` — not registered → trusted-input fallback, no method → `503 buyer_resolution_unavailable`, refusal → the error's own status and code; nothing persisted in either refused case |
| 4 | — | Pay-link guest fallback (rev 10.3, D-R5-CA16): not registered, no method or refusal → a guest cart (no customer ids, groups or price kind, digest `''`, the caller's tax mode); a refusal is logged as a warning with the new cart's id |
| 5 | Input `tenantId` is the tenant source for a system context | N1: the tenant is `ctx.auth.tenantId`, or `ctx.tenantId` (else `organizationScope.tenantId`) for a `systemActor` context; an input `tenantId` is only checked and a mismatch is `403`, before anything is resolved or persisted |
| 6 | `storeId: null` passed to `resolveForBuyer` | `storeId` passed only when the cart has one (§6a.4) |
| 7 | jsonb `{ amount: string, basis }` column | D-CA2b-1 = A: `MoneyColumns` + basis; input `{ amount: Money, basis }`; a `Money` in another currency than the cart's is `400`. New migration name: the SQL differs from the reference's `Migration20261027210000_cart`, as the admin total column did (§15 migration note) |
| 8 | Override line stores `taxRatePercent: null` | §4.2: the tax rate the catalog resolves for the product (the line's price rows as usual), falling back to the variant's, then the product's own `tax_rate` when no row resolves or the winning row carries no rate |
| 9 | Only `buildCartLineRepricePhases` excludes the override line, eagerly | Excluded from catalog unit-price re-resolution inside the per-line closure (AGENTS.md rule #3); the re-price refreshes the line's tax rate from the catalog and recomputes its totals from the override (§4.2 "every re-price"). `cart.lines.update` never re-resolves an override line and never answers not-priceable. Undo of `cart.lines.add` restores the previous override |
| 10 | Override on `cart.lines.add` only, `.bulkAdd` silently has no field | `.bulkAdd` refuses an entry carrying `unitPriceOverride` with `400`; a plain add or bulk entry that merges into an override line keeps its override |
| 11 | `Number(override.amount)` | The amount reaches `salesCalculationService` as an exact decimal string |
| 12 | `UPGRADE_NOTES.md` | Fragment `upgrade-notes/unreleased/2026-12-16-cart-trusted-buyer-identity.md` (R9) |

## Implementation decisions

- **Identity fill (1.2).** `resolveForBuyer` gets `storeId` only when the cart has one and the named `customerUserId`/`customerId` only when set; `currencyCode` stays the caller's input; `taxMode` is the resolved one, else the caller's; a returned `assortmentScope` is never applied (`assortmentScopeHash` stays null). Only a marked `StorefrontResolutionError` is mapped; any other error from the service propagates unchanged.
- **Refusal logging (1.2).** `api`/`agent`/`pos`: a refusal is logged (tenant, organization, channel, code) before the `CrudHttpError` is thrown; no cart exists, so no cart id. `pay_link`: the warning is logged after the flush with the new cart's id, tenant, organization and code; the link id reaches the audit entry through the caller's `reason` (no input field).
- **N1 (1.2).** The input `tenantId` check applies to every trusted caller, not only a system context: a staff principal naming another tenant is `403` too. A system context takes the tenant from `ctx.tenantId`, else `organizationScope.tenantId` (what `buildTrustedCommandContext` sets).
- **Override input checks (1.4).** Besides the currency (`400`), an unknown basis and a negative amount are `400` too; the stored amount is `moneyToColumns(money).amount`, with the Money's own currency decimal places.
- **Tax rate (1.4/1.5).** At add: the resolved row's rate, else the variant's, then the product's `tax_rate`. At re-price: the resolved row's rate, else the line's stored rate (set from variant/product at add); no extra product read per re-price. `cart.lines.update` keeps the stored rate.
- **Merges (1.4).** An add carrying an override that merges into an existing line replaces that line's price with the override; the merged outcome then carries `beforeUnitPriceOverride` (optional, trusted path only) so `buildLog` writes it into the undo payload and undo restores it (also after command-bus recovery, which re-runs `buildLog` from the stored result). A plain add or `.bulkAdd` entry that merges into an override line keeps the override and prices from it.
- **View (1.4).** `nextTier` is `null` for an override line and `resolveLinePrice` is not called for it; the override never appears in `CartLineSnapshot` / the §10.1 view.
- **Re-price (1.5).** The override line is not filtered eagerly: inside the per-line closure it is re-snapshotted from the override (no row, kind, tier), `pricedAt` moves, totals are recomputed with exact strings only (no `Number()` amounts), it is `touched` and yields no `priceChanges` entry.
- **Migration (1.3).** `yarn db:generate` also emitted pre-existing drift for `forms`, `query_index`, `wms` on main; discarded (AGENTS.md coding-agent exception). The cart migration adds exactly the four columns.

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md` (verdict: conditional, no no-go):
- **X2 / D-R5-22** — the trusted path stored `customer_ids = [customerId]`, no groups, no price kind: fixed in Step 1.2.
- **V17 / N1** — the trusted pay-link tenant came from a command-input field: replaced by the context's tenant, the input only checked (Step 1.2).
- **N2 / R22** — `systemActor` is a generic flag set by other modules' workers; "a system actor creates `pay_link` carts only" is enforced in `cart.create` itself (Step 1.2, TRUST-02).
- **I7** — no scope resolved from a request is applied to a non-storefront cart: `cart.create` uses `resolveForBuyer` for identity only and never applies a returned `assortmentScope`. The lock and admin re-price parts are CA3/CA4a.
- **I8 / V19** — the recovery-lock seam is not built here (CA3 territory; recovery only unlocks or extends since D-R5-CA10).
- No step audit `.ai/analysis/pre-implement-r5-ca2b.md` exists in the primary checkout.

From the run folders on main: F3 (`resolveForBuyer?` optional; callers fail closed and map refusals to their own codes — honoured), CA2 (the one-direction reprice guard and `assertBuyerIdentityChangeAllowed` in `commands/cart.ts` — untouched).

## Implementation Plan

### Phase 1 — Trusted path and override

- **1.1 Shared StorefrontResolutionError marker check in lib/storefrontResolutionError.ts.** Move the private check from `lib/currentCartRoute.ts`; `currentCartRoute.ts` keeps its mapping. Unit test of the marker check (marked object, unmarked error, primitives).
- **1.2 cart.create trusted path: resolveForBuyer identity, absence and refusal table, pay-link guest fallback, N1, systemActor.** `data/validators.ts` `tenantId`; `commands/cart.ts`. `cart.test.ts`: the two reference describes (adapted: `storeContextService` option of `makeCtx`, tenant from the context), the absence/refusal rows for `api` and one `pos` case, the four pay-link guest cases, N1 match/mismatch, a refusal never escaping as a `StorefrontResolutionError`, `storeId` only when the cart has one.
- **1.3 CartLine unit_price_override MoneyColumns and basis, migration and snapshot.** Entity fields; `yarn db:generate`, keep only the four `cart_lines` columns; snapshot.
- **1.4 cart.lines.add override pricing, update and undo keep it, bulkAdd refuses it.** `lib/unitPriceOverride.ts`, `commands/lines.ts`. `lines.test.ts`: the reference describe "unitPriceOverride — D-R5-19" ported to `Money`, plus the catalog tax rate (row rate, product fallback), merge branch, currency mismatch, update keeps the override, add-undo restores it, remove-undo keeps it, `.bulkAdd` refuses the field and keeps an existing override.
- **1.5 Re-price keeps the override, evaluated at execution time.** `lib/reprice.ts`; AGENTS.md rule #3. `reprice.test.ts`: the override case, including an override set by an earlier phase of the same cycle.

### Phase 2 — Proofs and records

- **2.1 Real-PostgreSQL TRUST-01…05 suite on the CA0b harness.** `commands/__tests__/trustedPath.realCommands.integration.test.ts`; the harness gains an optional `storeContextService` registration and a `cart.create` path.
- **2.2 TRUST-02 HTTP half: public line bodies refuse unitPriceOverride.** Route unit test: `POST /api/cart/current/lines` and `/lines/bulk` with `unitPriceOverride` answer `400` and dispatch no command.
- **2.3 Upgrade note and spec rev 10.12.** Fragment; spec changelog rev 10.12 and the §4.2, §6a.4 step 2, §15 and §16a text under answer A; header `Revised`.

## Risks

- **Size (R2):** estimate ~300 code / ~950 tests. Split rule: past ~600 code or ~1,900 test lines, stop and propose CA2b-1 (identity seeding, N1, `systemActor`, guest fallback) / CA2b-2 (`unit_price_override`, migration, line and re-price handling).
- **Live at once:** the identity fill applies to every principal holding a `cart.channel.*` feature that names a buyer. A DI replacement of `StoreContextService` without `resolveForBuyer` now answers `503` for such a create (upgrade note).
- **Real-PG suites need Docker (testcontainers);** without it CI is their first run.
- **Shared machine:** several wave-4 worktrees build at once; the disk filled once during setup.
