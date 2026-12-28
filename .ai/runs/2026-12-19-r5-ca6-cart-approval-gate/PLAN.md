# Execution Plan — r5-ca6-cart-approval-gate

**Date:** 2026-12-19
**Slug:** r5-ca6-cart-approval-gate
**Branch:** feat/r5-ca6-cart-approval-gate
**Base:** `origin/main` at `b384c4819b` (CA0 #10008, CA0b #12309, CA1, CA2b #12746, CA3 #12950, CA4a #13020, CA5 #13129, CG1, CG6 #12745, F4 merged)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.16 on main; this PR adds rev 10.18) — §3 dependency paragraph, §8.1, §9.1 "Order of checks on a fresh lock" and "Purpose binding", §9a.1, §9a.2, §9a.3, §9a.6 (§9a.4 boundary only), §13 R17, §14 TC-CART-APR-01/02/04/05/06/09/10, TC-CART-B2B-03, TC-CART-CONC-09, TC-CART-LOCK-07 (gate clause), §15 CA6 row + Phase 4b gate, §15a, §16a, §18
**Also read:** .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md §6 (DI keys `customerGroupsService`, `customerPurchaseApprovalServiceFactory`; G26), SA3 consumer changelog
**Re-landing plan:** step CA6 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-61; wave-7 pack section 4)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: the gate slice of `4a056a7764` with fixes `007cd899e7`, `0a712d3242`, `bb0873db17`, `a3fc38973e`, `880b3ad4a1`
**Tracking issue:** #13311 (wave 7)
**Merge order:** after #13312 (CA8, cart spec rev 10.17)
**Claim run id:** 95ea23da-31f7-4790-89b6-6ca4a5f2e49a

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec rev 10.18: optional customer_groups peer, gate under the lock (docs prerequisites) | inline | done | c06f56c501 |
| 1 | 1.2 | `lib/approvalGate.ts`: structural readers, exact-decimal formula, child-scope terms, factory-only approval read | inline | done | 4726cba5d1 |
| 1 | 1.3 | Totals phase recomputes `requiresApproval` on the caller's em (`reprice.ts`, `cart.ts`, `lines.ts`) | inline | done | fa16d1bc0a |
| 1 | 1.4 | `cart.lock` gate in the locked step: refusal after the re-price commits | inline | done | 86b16b3442 |
| 1 | 1.5 | `customer_groups` in `optionalRequires`, capability label, dependency-guard cases | inline | done | 767d916277 |
| 2 | 2.1 | Race harness: opt-in customer_groups + currencies registration, seed helpers; pool-exhaustion suites | inline | done | 6584b16302 |
| 2 | 2.2 | Real-command approval-gate suite (APR-01/02/04/05/06/09/10, B2B-03, LOCK-07 gate clause, cross-tenant) | inline | done | 67d3006855 |
| 2 | 2.3 | Real-command races: line mutation vs lock, login merge vs lock | inline | done | 7745b8ab4e |
| 2 | 2.4 | Playwright TC-CART-APR-01 requires-approval flag on a tenant of its own | inline | done | f4675cb0f0 |
| 2 | 2.5 | Module AGENTS.md and upgrade note | inline | done | be2ed9c1ca |
| 2 | 2.6-merge-fix | After merging origin/main (CA8 #13312): proposal unit container answers `customerGroupsService` | inline | done | 50c1645471 |
| 2 | 2.7-review-fix | Review: only the cart's own approval qualifies; approval read on a full pool; lapsed-lock and no-backfill notes; guard regex; type rename | inline | done | 61796dd017 |

`Exec` is `inline` for every Step: the run is itself a delegated session and the Steps share `lib/approvalGate.ts` and the race harness.

## Goal

Every command that changes `Cart.totals` recomputes `Cart.requiresApproval` from the buyer's customer-group terms, on the caller's transactional `em` and on exact decimals (§9a.1, §9a.2). A fresh `cart.lock` with purpose `order` refuses an over-threshold cart unless its approval qualifies (§9a.3); purpose `quote` and every extend skip the gate (§9a.6). `requiresApproval` becomes live in every cart read.

## Owner decisions

- **D-CA6-1 = A (RL-61, recorded 2026-12-19).** `customer_groups` is an optional peer: `optionalRequires`, `tryResolve` by DI name with local structural types, no import from customer_groups; #10153's guard test stays and gains two cases; spec §3/§15 amended.
- **Non-blocking confirmations applied as the pack states:** the `409 cart_requires_approval` body keeps `amountGross` (decimal string) + `currencyCode` (RL-13); a refused lock still commits its re-price; without the approval factory an over-threshold cart cannot lock (fail closed), without customerGroupsService nothing is gated; proposal carts get `requiresApproval` like baskets; one more `resolveTerms` per cart mutation on the connection already held.
- **Spec rev:** 10.18 (CA8 #13312 holds 10.17 and is open). If CA6 merges first, renumber on rebase.

## Differences from the card and the reference (spec wins, R4)

| # | Card / reference | This PR |
|---|---|---|
| 1 | `packages/core/src/modules/cart`; core gate | `packages/cart/src/modules/cart`; `yarn workspace @open-mercato/cart …` |
| 2 | Static `createCustomerGroupsService` import, type imports from customer_groups, `container.resolve('customerGroupsService')` | No import edge (D-CA6-1 = A, #9189 guard): `tryResolve` with local `CartTermsReader` / `CartApprovalReader` types |
| 3 | `createCustomerGroupsService(em, baseCurrencyServiceFactory(em))` under the lock | Child DI scope with `em` rebound to the caller's em; customer_groups' scoped `customerGroupsService` and currencies' transient `baseCurrencyService` build from it |
| 4 | Transaction-bound approval helper falls back to the request-root service | Factory only (`customerPurchaseApprovalServiceFactory(em)`); absent factory → no approval qualifies (fail closed) |
| 5 | Float compare, `approval.currencyCode`, `Number(approval.amountGross)` | Exact decimals (`grandTotalGrossAmountExact`, `compareDecimals`); `amountGross` is a `Money` (RL-13) |
| 6 | `tryResolveCustomerGroupsService` swallows any error | `tryResolve`: unregistered → `false`; a registered reader that fails propagates |
| 7 | Gate as a throwing phase inside the lock transaction (rolls back the re-price) | Gate in phase 2 after the flagged-line check; refusal recorded, re-price and recomputed `requiresApproval` commit, 409 thrown after `emitSideEffects` (main's `cart_has_unavailable_lines` pattern) |
| 8 | Lock recomputes totals with its own `buildCartPromotionsAndTotalsPhases` call | Main's lock already re-prices in phase 1 (`prepareCartReprice`), whose totals phase now sets `requiresApproval` from fresh terms on the lock's em |
| 9 | Helpers in `lib/adminCartScope.ts` | `lib/approvalGate.ts` (adminCartScope imports nothing from another module) |
| 10 | Race harness ported | Extended (on main since CA0b); customer_groups registration opt-in |
| 11 | `customer_groups` hard `requires` (spec §3/§15) | `optionalRequires` + capability label `cart.optionalRequires.customer_groups` |

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md`:
- **K1 amount basis** — §9a.1; name the `…Exact` field and the decimal comparison (I3). → Step 1.2.
- **K2 compute + gate** — §9a.2, §9a.3, §9.1 order of checks; the concurrency invariant (I1). → Steps 1.3, 1.4, 2.3.
- **I1** — `cart.lock` recomputes totals and `requires_approval` under the lock and changes status by compare-and-set. Main has the lock/CAS (CA0/CA1); this PR adds `requires_approval` to it.
- **I3** — §9a.1 names `grandTotalGrossAmountExact` (float fallback only when absent); comparisons use `compareDecimals`. → Step 1.2.
- **I11 (last bullet)** — `resolveTerms` carries `customerId` and `organizationId`. → Step 1.2.
- **D-R5-12** — guest cart over a default-group threshold → `approval_requires_identified_buyer`. → Steps 1.4, 2.2 (APR-06).
- **D-R5-23** — `purpose: 'quote'` skips the gate. → Steps 1.4, 2.2 (APR-09).
- **D-R5-29** — no channel exempt; pay_link/api use the §6a.4 identity. → Step 2.2 (APR-10).
- "During implementation": I15 integration specs per slice (APR). → Steps 2.2, 2.4.
- No step audit `.ai/analysis/pre-implement-r5-ca6.md` exists in the primary checkout.

From the run folders: CA0 rows 4–5 (em argument, under-lock residual) → the em reaches the totals phase (Step 1.3); CA1 (purpose, LOCK-07 gate clause) → Step 1.4/2.2; F4 (base currency on the transaction connection) → child-scope rebinding (Step 1.2) proven by Step 2.1's second pool suite.

## Already on main (proved, not re-added)

- `Cart.requiresApproval`, `Cart.approvalId`, `Cart.lockPurpose` (data/entities.ts). No entity change, no migration, no encryption map, `privacy.ts` / `data-exit.ts` unchanged.
- `purpose` input, `lock_purpose`, `409 cart_lock_purpose_mismatch`, extend keeps the purpose (CA1).
- Re-price, visibility pass, flagged-line check under the cart lock; stored-buyer refresh (CA0, CA3, CA2b).
- `requiresApproval` in reads: `CartView.requiresApproval`, admin list column + filter, admin detail.

## Implementation Plan

### Phase 1 — gate
- **1.1** Spec text from the wave-7 pack "Docs prerequisites" at rev 10.18: §3, §15 file manifest (two sentences), §9a.1 resolution-under-lock bullet, §9a.3 rev note, §18 entry, header "Revised".
- **1.2** `lib/approvalGate.ts`: `CartTermsReader`, `CartApprovalReader`, `computeGoodsGrossExact`, `computeRequiresApproval`, `approvalQualifies`, `resolveCartTermsReader(container, em?)`, `resolveCartRequiresApproval(container, cart, goodsGrossExact, { em }?)`, `tryResolveTransactionBoundApprovalService(container, em)`. Tests `lib/__tests__/approvalGate.test.ts`.
- **1.3** `buildRecomputeCartTotalsPhase(…, currencyDecimalPlaces, em?)` sets `cart.requiresApproval` after `cart.totals`; `prepareCartReprice` and `buildCartPromotionsAndTotalsPhases` pass their em. Tests in `lib/__tests__/reprice.test.ts`.
- **1.4** `commands/lock.ts` phase 2 gate after the flagged-line check; refusal returns before the CAS, re-price commits, `plan.emitSideEffects()` runs, 409 thrown, no `cart.lock.acquired`. Tests in `commands/__tests__/lock.test.ts` describe "cart.lock — approval gate (§9a.3)".
- **1.5** `index.ts` `optionalRequires: ['customer_accounts', 'customer_groups']`; capability label in five cart locales + `packages/core/src/compat/locales/cart/*.json`; `yarn generate`; two new guard cases.

### Phase 2 — proofs and docs
- **2.1** Harness: customer_groups entities + Currency in the ORM schema; `customerGroups?: true` registers the real customer_groups and currencies `register`; `seedGroupTerms`, `seedBaseCurrency`, `seedApproval`, `setCartApprovalId`, in a delimited CA6 block. Ports `approvalGate.pool-exhaustion.integration.test.ts` and `approvalGate.baseCurrencyFallback-pool-exhaustion.integration.test.ts` plus a control case.
- **2.2** `commands/__tests__/approvalGate.realCommands.integration.test.ts`.
- **2.3** `lockVsLineMutation.realCommands.integration.test.ts`, `loginMergeVsLock.realCommands.integration.test.ts` (ports).
- **2.4** `__integration__/TC-CART-APR-01-requires-approval-flag.spec.ts` on a tenant of its own (or skipped with the reason recorded).
- **2.5** Cart `AGENTS.md` (Phase 4 bullet + Gotcha) and `upgrade-notes/unreleased/2026-12-19-cart-approval-gate.md`.

## Non-goals

CA7 (request route, `awaitingApprovalSince`, live `CartView.approval`, withdrawals, subscribers, request-root reader), CH4/CH6 (checkout's lock call, API-level APR suites), any change in `packages/customer-groups` or `packages/core/src/modules/currencies`, locale keys for the two 409 codes (R6), CA9a harness members.

## Risks

- Every cart mutation does one more `resolveTerms`; under the lock it stays on the held connection. `TC-CART-CONC-06` is the load check.
- Shared files with CA8 (#13312): harness, spec header/§18, AGENTS.md bullet, cart i18n. Kept in separate blocks; rebase is mechanical.
- The awilix child scope relies on customer_groups' `customerGroupsService` being `.scoped().proxy()` and currencies' `baseCurrencyService` being transient. A change there would silently move the read off the lock's connection; the pool-exhaustion suites catch it.
