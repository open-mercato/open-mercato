# Execution Plan — r5-ca4a-cart-admin-api

**Date:** 2026-12-17
**Slug:** r5-ca4a-cart-admin-api
**Branch:** feat/r5-ca4a-cart-admin-api
**Base:** `origin/main` at `86c38d62e4` (F3 #10010, CA0b, CA2b #12746 and CA3 #12950 merged)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.13) — §4.1 (`grand_total_gross_amount`, `kind`, `proposed_to_cart_id`, `email`, `note`, Indexes), §5.2 trigger 7, §6a.4 absence and refusal table (Admin re-price row), §8.1, §8.4, §10.1, §10.2, §10.3, §14 (Phase 4a gate, I15, `TC-CART-ADM-01…06`, `TC-CART-TRUST-07`), §15 (admin total column, CA4a), §15a, §16a, §18
**Re-landing plan:** step CA4a of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-13, RL-14, RL-34, RL-35; wave-5 pack section 6)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: the admin-route slice of `d9663a84bf`, `537d07d430`, `007cd899e7`, `34e9bcfd81`, `2efd2b45b8`, `7c4bd49a7b`
**Tracking issue:** #12949
**Claim run id:** 4c22a399-af25-4d93-bb3f-64285b7fbae6

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Schema: generated `grand_total_gross_amount`, two indexes, migration, snapshot (+ core compat copy), money allowlist | inline | done | c75e19b80b |
| 1 | 1.2 | `cart.reprice`: `admin_reprice` trigger, trigger-scoped abandoned acceptance (pre-check and under the lock), refreshed-fields branch | inline | done | c294dacf54 |
| 1 | 1.3 | Libs: admin caller of `storedBuyerRefresh`, `buildCartResponseEnvelope` `kind` + admin line option, `adminCartScope` | inline | done | 303b575f8e |
| 1 | 1.4 | `GET /api/cart/carts` list (kind/proposal branch, lineCount, customerName via DI), validators, ADM-06 enumeration test | inline | done | 653d77d1f0 |
| 1 | 1.5 | `GET /api/cart/carts/:id` detail | inline | done | 696e6bf16d |
| 2 | 2.1 | `POST /api/cart/carts/:id/reprice` (header, WithGuards, 409 embed, refresh table, error mapping) | inline | done | 5f03e59e6e |
| 2 | 2.2 | i18n: `cart.admin.errors.*` in five locales | inline | done | 525b13c491 |
| 2 | 2.3 | Real PostgreSQL: TRUST-07 and the generated column | inline | done | 790dadba9c |
| 2 | 2.4 | Playwright: `TC-CART-ADM-01-05-admin-api.spec.ts` | inline | done | 0a9550bce5 |
| 2 | 2.5 | Upgrade fragment and spec changelog | inline | done | b795048889 |

`Exec` is `inline` for every Step: the run is itself a delegated session and the Steps share `commands/cart.ts`, `lib/cartView.ts` and the route files.

## Goal

Staff can list carts (baskets, and proposals with `cart.proposals.view`), read one cart with its lines, merge history and admin-only fields, and force a whole-cart re-price (trigger 7) through three ACL-guarded routes. A stored generated column backs the sort by total.

## Owner decisions (2026-12-17)

- **D-CA4a-1 (RL-34) = A.** Plain generated `numeric` column, one `.ai/money-allowlist.json` entry (entity + migration, pattern `grand_total_gross_amount`), dated spec line. The list row returns the decimal string next to `currencyCode`.
- **D-CA4a-2 (RL-35) = include.** `unitPriceOverride` on admin detail lines only; the public §10.1 view is unchanged.
- Confirmations applied: abandoned accepted only for `trigger: 'admin_reprice'`; the admin refresh never writes `customer_user_id`, `tax_mode` or `currency_code`; a non-storefront cart without a buyer is not refreshed, a storefront guest cart is refreshed with its `storeId` alone; the twelve untranslated Release-4 strings move to CA4b.

## Differences from the card and the reference (spec wins, R4)

| # | Card / reference | This PR |
|---|---|---|
| 1 | `packages/core/src/modules/cart`; core test gate | `packages/cart/src/modules/cart`; `yarn workspace @open-mercato/cart test` |
| 2 | `numeric(16,4)` over the float key | Unbounded `numeric` over `coalesce(grandTotalGrossAmountExact, grandTotalGrossAmount)` (I3) |
| 3 | One index `(tenant_id, status, grand_total_gross_amount)` | Plus `(tenant_id, organization_id, kind, last_activity_at)` (K6) |
| 4 | `kind` literal `basket` | `kind=proposal` ships with `cart.proposals.view` (D-R5-CA4, ADM-02) |
| 5 | Storefront-only 503, local `tryResolveStoreContextService`, both ids passed | §6a.4 admin row via CA3's `lib/storedBuyerRefresh.ts` (admin caller), `customerUserId` alone (D-R5-SF2) |
| 6 | Abandoned accepted for every trigger | Only for `admin_reprice`, in the pre-check and under the lock (CA0b) |
| 7 | Refresh writes `customerUserId`, currency from refresh | Never `customerUserId` (§8.4), `taxMode`, `currencyCode` |
| 8 | Scope keyed on `cart.storeId` | Only for `cart.channel === 'storefront'` (I7) |
| 9 | `enforceCommandOptimisticLock` + guard-file row | `enforceCommandOptimisticLockWithGuards`; no guard row |
| 10 | Bare 409 | 409 embeds the current §10.1 cart (§8.1, ADM-05) |
| 11 | Value import of `CustomerEntity` | `tryResolve(container, 'CustomerEntity')`; `null` name when absent |
| 12 | Jest only | Playwright ADM-01…05, jest ADM-06, real-PG TRUST-07 (I15) |
| 13 | Live approval read | `approval: null` (CA7) |
| 14 | de/pl Release-4 strings | moved to CA4b |
| 15 | `UPGRADE_NOTES.md` | fragment `upgrade-notes/unreleased/2026-12-17-cart-admin-api.md` (R9) |

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md`:
- **K6 / V20 / V21 / I13** — `kind=proposal` list and detail, both indexes (Steps 1.1, 1.4, 1.5).
- **I3** — exact basis, unbounded numeric (Step 1.1, proven on real PG in Step 2.3).
- **I7** — scope only for a storefront cart (Step 2.1).
- **I12** — the `awaitingApproval` filter, the column and the live approval stay with CA7 (4b).
- **I15** — integration suites in this slice (Steps 2.3, 2.4).
- No step audit `.ai/analysis/pre-implement-r5-ca4a.md` exists in the primary checkout.

From the run folders: CA2b left TRUST-07 and the override exclusion proof under `admin_reprice`; CA0b left the in-lock `assertCartActiveUnderLock` re-check, which needs the trigger-scoped form; CA3 landed `lib/storedBuyerRefresh.ts` with a per-caller refusal map, extended here with an `admin_reprice` caller.

## Readings recorded

- A cart needs a refresh when it has a buyer (`customerUserId` or `customerId`) or is a `storefront` cart. A storefront guest cart is refreshed with its `storeId` alone, to get its current scope.
- The route-enumeration test walks every `route.ts` under `api/`; outside `api/current/**` the only mutating export is `POST api/carts/[id]/reprice`. CA9b's `api/proposals/**` gets a named, empty exclusion list that CA9b fills in.
- ADM-02's proposal rows come from a DB fixture (no API creates one before CA8/CA9b).
- List rows use the §10.2 camelCase names (a `transformItem`), so `grandTotalGrossAmount` sits next to `currencyCode`.
- The detail keeps the §10.1 `cart.approval` from the envelope unchanged and adds a top-level `approval: null`, the shape slice CA7 makes live.
- `addedByActorType`/`addedByActorId` were already on every line view (`CartLineSnapshot`); only `unitPriceOverride` is admin-only.

## Implementation Plan

### Phase 1
- **1.1** `Cart.grandTotalGrossAmount` (`@Property({ generated, columnType: 'numeric' })`, not hidden, `OptionalProps`), two `@Index`. `yarn db:generate`, keep only this migration; snapshot; core compat snapshot copy; `.ai/money-allowlist.json` entry.
- **1.2** `CartPriceChangeReason` gains `'admin_reprice'`; `applyCartRepriceTriggerFields` admin branch writes only present fields among buyerDigest, customerId, customerIds, customerGroupIds, priceKindId; pre-check and in-lock check accept `abandoned` only for `admin_reprice`; revisibility condition includes it. Tests in `commands/__tests__/cart.test.ts`.
- **1.3** `storedBuyerRefresh` gains caller `admin_reprice` (503 `store_misconfigured`, else 409) and returns the service's `assortmentScope` (the lock ignores it). `buildCartResponseEnvelope({ kind, includeAdminLineFields })`. `lib/adminCartScope.ts`.
- **1.4** validators, `api/carts/route.ts`, tests, `routeEnumeration.test.ts`.
- **1.5** `api/carts/[id]/route.ts` and tests.

### Phase 2
- **2.1** `api/carts/[id]/reprice/route.ts` and the TRUST-07 unit matrix.
- **2.2** i18n.
- **2.3** `api/carts/__tests__/adminReprice.realCommands.integration.test.ts`.
- **2.4** `__integration__/TC-CART-ADM-01-05-admin-api.spec.ts`.
- **2.5** upgrade fragment, spec rev entry (next free number at final rebase).

## Risks

- Parallel CA10a edits the spec changelog: take the next free rev number at the final rebase.
- `build:app` OOM under parallel load: retry with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`.
- Playwright needs a running app and database; if not runnable here, CI is its first run.
