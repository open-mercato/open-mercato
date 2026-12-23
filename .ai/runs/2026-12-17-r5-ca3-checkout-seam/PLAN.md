# Execution Plan — r5-ca3-checkout-seam

**Date:** 2026-12-17
**Slug:** r5-ca3-checkout-seam
**Branch:** feat/r5-ca3-checkout-seam
**Base:** `origin/main` at `146e75f63f` (CA1 #12389, CA2 #12567, CA2b #12746, CA0b #12309 merged)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.12) — §3.1a reads exposed to checkout (rev 10, 10.1 D-R5-CA6, 10.2 D-R5-CA14, 10.4 D-R5-CA18), §4.1 lock and conversion columns, §6a.4 absence and refusal table (lock row), §8.3, §9.1 in full, §11 `cart.cart.converted`, §14 `TC-CART-LOCK-03…13`, `TC-CART-TRUST-06`, `TC-CART-CONC-09`, §15 CA3 row and migration table, §15a, §16a
**Consumer contract:** checkout spec §3.3, §6, §9.0, §16 rows 11–12; `packages/checkout/src/modules/checkout/lib/cartCheckoutView.ts` (CH1a, #12586)
**Re-landing plan:** step CA3 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-13, RL-15, RL-22; wave-5 pack section 4)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: `4e97db75cd` (lock context, `toSalesSnapshots`), `d9663a84bf` (conversion inputs: `lineMap`, `validateConversionLineMap`, the payload). Everything else is new work.
**Tracking issue:** #12949
**Claim run id:** 6869eb1e-2d16-40d6-8725-973fab46d159

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec text: checkout view rules, checkout token read, D-CA3-3 drafts sentence, §8.3 exception, §16a DI row, changelog | inline | done | b1e0694142 |
| 1 | 1.2 | Schema: checkout_attempt, converted_checkout_attempt, converted_document_id/kind with check; migration and snapshot | inline | done | c4c1d89491 |
| 1 | 1.3 | Attempt fence on lock, extendOnly, unlock, markConverted and the stale-lock sweep | inline | done | 91469d30e9 |
| 1 | 1.4 | lock({ request }) route context, storefront 400, I7 store/customer assertion, context dropped for non-storefront carts | inline | done | cd385ce764 |
| 1 | 1.5 | Lock-time stored-buyer identity refresh (lib/storedBuyerRefresh.ts, TRUST-06) | inline | done | 7e58401827 |
| 1 | 1.6 | getCheckoutView and resolveCheckoutCartByToken on cartService | inline | done | 581d7cd73f |
| 1 | 1.7 | Real-PostgreSQL checkpoint: LOCK-13 fence half, CONC-09 different attempts, TRUST-06 | inline | done | cac130b5eb |
| 2 | 2.1 | Sales snapshot: shared order-discount draft builder, toSalesSnapshots, appliedCodes, getSalesSnapshot | inline | done | 7080b1d004 |
| 2 | 2.2 | Conversion: lineMap validation, conversion identity, replay with alreadyConverted, converted payload | inline | done | f4f2433a7b |
| 2 | 2.3 | Code release on conversion | inline | done | 00b255e800 |
| 2 | 2.3b | Fix found by LOCK-06: a gift-code application row names its gift line and survives a later re-price | inline | done | c5927f719d |
| 2 | 2.4 | Real-PostgreSQL conversion side: LOCK-06, LOCK-11, rest of LOCK-13 | inline | done | 6903c3dae0 |
| 2 | 2.5 | Upgrade fragment | inline | done | 9d18e28d4d |
| 2 | 2.5b | Gate fix: mirror the cart migration snapshot into core's moved-module compat copy | inline | done | d4aed49156 |
| 2 | 2.6-review-fix | Review fixes: attempt cap, document id check, release before events, parsed line map, facade context skip, upgrade note | inline | done | 3d93749884 |

`Exec` is `inline` for every Step: the run is itself a delegated session, and every Step edits the same three files (`commands/lock.ts`, `lib/cartService.ts`, `lock.test.ts`).

Steps 1.1–1.7 are what checkout CH1b needs (attempt fence, `lock({ request })`, the lock-time refresh, `getCheckoutView`, the token read). They are complete and green (unit + real PostgreSQL) before Step 2.1 starts, so a run that stops after 1.7 leaves a coherent, reviewable branch.

## Goal

Checkout's in-process seam on `cartService`, in one PR (D-CA3-1): the attempt fence, a lock that resolves the storefront context from the request and refreshes a non-storefront buyer's identity, the checkout view, a tenant-less token read for checkout, the sales snapshot of a locked cart, a conversion that validates and emits the line map, conversion replay, and the release of the cart's code reservations on conversion.

## Owner decisions (2026-12-17, plan §7.3 RL-27/28/29/35, wave-5 pack)

- **D-CA3-1 (RL-27) = one PR.** Steps ordered so the CH1b part lands first.
- **D-CA3-2 (RL-28) = yes.** `resolveCheckoutCartByToken({ token })` ships here.
- **D-CA3-3 (RL-29) = B.** One order-discount draft builder extracted from `lib/promotionContext.ts`, used by the totals phase and by the snapshot over the `ResolvedEffect` each order-scope row stores; no new column; §3.1a sentence reworded.
- **RL-35.** `getCheckoutView?`, `resolveCheckoutCartByToken?`, `getSalesSnapshot?` are optional members of `CartService`; `CartServiceImpl` implements all three.
- Confirmations applied: code release on conversion ships here (spec §15, `TC-CART-LOCK-05`); `getCheckoutView` returns `null` for unknown, out-of-scope and proposal carts; `companyId` = the `customer_ids` entry that is not `customer_id`; the lock-time refresh applies to a `pay_link` cart with a buyer; no separate `Money` field on a snapshot line; conversion clears `checkout_attempt` and keeps the other lock columns.

## Differences from the card and the reference (spec wins, R4)

| # | Card / reference | This PR |
|---|---|---|
| 1 | Paths `packages/core/src/modules/cart`; gate `yarn workspace @open-mercato/core test` | `packages/cart/src/modules/cart`; `yarn workspace @open-mercato/cart test` |
| 2 | Card scope: lock context, snapshot, lineMap only (~340 / ~600) | Spec §15 CA3 row: plus `getCheckoutView`, the attempt fence and its columns, conversion replay and its columns, `appliedCodes`, exact drafts, TRUST-06, I7, code release; D-CA3-2 adds the token read |
| 3 | Reference `cartService.lock` resolves a context from any request | Only for `channel === 'storefront'` (I7); the store/customer assertion answers the uniform `404`; a non-storefront cart's `routeContext` is dropped before the re-price |
| 4 | Reference snapshot rebuilds adjustments from row amounts with `Number()` and no `metadata.taxRate` | D-CA3-3: the shared builder over the row's stored effect, exact amounts and `metadata.taxRate` |
| 5 | Reference `getSalesSnapshot` is a required member | Optional member (RL-35) |
| 6 | Card "Not in this PR": code release → CA5 | Spec §15 / `TC-CART-LOCK-05`: ships here; CA5 keeps sweeps and merge release |
| 7 | Reference local `try/catch` around `resolveCartRouteContext` | Facade catches only `CartStoreContextUnavailableError`; `StorefrontResolutionError` mapped to its own status and code; the identity refresh uses `tryResolve` |
| 8 | `UPGRADE_NOTES.md` | Fragment `upgrade-notes/unreleased/2026-12-17-cart-checkout-seam.md` (R9) |

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md`:
- **I7** — a scope from a request is applied only to a storefront cart (Step 1.4).
- **I8 / V19** — no recovery-lock seam; recovery only unlocks, converts or extends (D-R5-CA10). Nothing to build; Step 1.4 proves extends need no context.
- **N12 / risk row "rebuilt adjustments"** — adjustments from the shared builder (Step 2.1), pinned by LOCK-06 on real PostgreSQL (Step 2.4).
- No step audit `.ai/analysis/pre-implement-r5-ca3.md` exists in the primary checkout.

From the run folders: CA1 left one holder predicate (`isLockHeldBy` / `lockHolderWhere`) for the attempt; CA2b's `resolveTrustedCartBuyerIdentity` keeps its behaviour (the lock caller passes `customerUserId` alone, so it gets its own helper `lib/storedBuyerRefresh.ts`).

## Implementation Plan

### Phase 1 — what CH1b needs

- **1.1** Spec text per the wave-5 pack "Docs prerequisites" (rev 10.13 placeholder, renumbered at the final rebase).
- **1.2** Four nullable `Cart` fields in `OptionalProps`; `yarn db:generate`, only these columns, plus the hand-written `carts_converted_document_check`; snapshot regenerated.
- **1.3** `checkoutAttempt?` on the three inputs (positive safe integer, else `400 [internal]`); pair predicate in `isLockHeldBy`/`lockHolderWhere`; fresh lock writes it, unlock and sweep clear it, conversion copies it; omitted session id on an attempt-scoped lock = uniform `404`. Tests in `lock.test.ts`, `sweepers.test.ts`.
- **1.4** `CartServiceLockInput` with `request`; channel read before resolving; storefront 400 in `cart.lock` fresh path; I7 assertions; context dropped for non-storefront. Tests in `lock.test.ts` and new `lib/__tests__/cartService.test.ts`.
- **1.5** `lib/storedBuyerRefresh.ts` (create; CA4a adds its mapping); lock caller: not registered → stored identity, no method → `503`, refusal → `409 cart_buyer_unresolvable`; call before the advisory lock, fields written in the locked phase before `prepareCartReprice`.
- **1.6** `getCheckoutView` and `resolveCheckoutCartByToken`; `cartService.typecheck.ts` compile checks.
- **1.7** `checkoutSeam.realCommands.integration.test.ts` (LOCK-13 fence half, CONC-09 attempts); TRUST-06 rows in `trustedPath.realCommands.integration.test.ts`; full cart unit suite, typecheck, checkout tests, pg suites.

### Phase 2 — conversion side

- **2.1** `buildOrderDiscountDraft` exported from `promotionContext.ts`; `lib/toSalesSnapshots.ts`; `getSalesSnapshot`.
- **2.2** `lineMap` schemas and `validateConversionLineMap`; conversion identity; replay; payload.
- **2.3** `promotionsService.releaseCode` per distinct code after commit; best effort with `reportError`.
- **2.4** LOCK-06, LOCK-11, rest of LOCK-13 on real PostgreSQL.
- **2.5** Upgrade fragment; full gate.

## Risks

- **Size:** spec slice ~930 code / ~2,450 tests (owner accepted one PR, D-CA3-1).
- **Live at once:** the lock-time refresh and the storefront 400 apply to any in-process `cart.lock` caller; none exists in the repo.
- **Parallel cart cards:** CA10a and CA4a touch `lib/cartService.ts`, `cartService.typecheck.ts`, `cartService.test.ts`, entities/snapshot and the spec changelog; CA3 merges first.
- **Real-PG suites need Docker (testcontainers).**
