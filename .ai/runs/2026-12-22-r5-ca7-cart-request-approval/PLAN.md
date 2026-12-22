# Execution Plan — r5-ca7-cart-request-approval

**Date:** 2026-12-22
**Slug:** r5-ca7-cart-request-approval
**Branch:** feat/r5-ca7-cart-request-approval
**Base:** `origin/main` at `738ba3ac46` (CA1, CA2, CA3 #12950, CA4a #13020, CA5 #13129, CA6 #13348, CA8 #13312, CG6 #12745, CG7, CG8 #13165 merged)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.18 on main; this PR adds rev 10.19) — §4.1, §7.4, §8.1, §8.4, §9, §9.1, §9a.3–§9a.7, §10, §10.1, §10.2, §11, §12, §13 R20/R26, §14 TC-CART-APR-03/07/08/11/12/13, BIND-01, SWP-02, ADM-01/04, RL-01, LOCK-07, §15 CA7 row, §15a, §16a, §18
**Also read:** .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md §6 (DI table, EntityManager binding, requestApproval / withdrawApproval / getApproval, §6.5 identity, error codes, RL-13 changelog)
**Re-landing plan:** step CA7 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-37, RL-41, RL-61, RL-62, RL-64, RL-65; wave-8 pack section 1)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: approval slice of `0b80e92d0c` with fixes `b43d5bd6a1`, `6147955884`, and the approval parts of `a3fc38973e`
**Tracking issue:** #13851 (wave 8)
**Claim run id:** 1a6612ef-c1c1-4af3-a5cb-c51d9eb719ec

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec rev 10.19 (cart) and the customer-groups §6 eligibility line (docs prerequisites) | inline | done | 3a70820a45 |
| 1 | 1.2 | `carts.awaiting_approval_since`: entity, migration, snapshot, data-exit, CartSummary | inline | done | 7c03e02519 |
| 1 | 1.3 | `lib/approvalGate.ts` request-root reader, error shape, `approvalCovers`; `lib/approvalLifecycle.ts` | inline | done | f05077ca62 |
| 1 | 1.4 | customer_groups: optional read-only `checkRequestEligibility` | inline | done | e1761252e9 |
| 1 | 1.5 | `cart.approval.request` command in two locked steps | inline | done | b1d2ffa94c |
| 1 | 1.6 | `POST /api/cart/current/request-approval` route and coverage rows | inline | done | 99da4d7451 |
| 2 | 2.1 | Four persistent approval subscribers on one shared handler | inline | done | 3ec8ab840f |
| 2 | 2.2 | Post-commit withdrawals: merge source and quote conversion (RL-37 policy) | inline | done | 3ac3f974d1 |
| 2 | 2.3 | Sweeps: stale-flag bound in abandonment, expiry and purge withdrawals, workers | inline | done | b3ad9e4174 |
| 2 | 2.4 | RL-62: a same-holder lock with a different purpose switches it after fresh checks | inline | done | 0ddedb56c0 |
| 2 | 2.5 | Live `CartView.approval`, `approvalRequest`, `awaitingApprovalSince`; admin list filter and detail | inline | done | 1c4de4d685 |
| 3 | 3.1 | Real-PostgreSQL suites: request approval, lifecycle, sweeps, LOCK-07 switch | inline | done | c4657532b8 |
| 3 | 3.2 | Playwright TC-CART-APR-03-11 and the BIND-01 request-approval row | inline | done | 03c1975f3b |
| 3 | 3.3 | Module AGENTS.md, module-dependencies docs page, upgrade note | inline | done | 94b6cedd7e |
| 3 | 3.4-review-fix | Review: withdraw the new approval on a step-2 lock timeout; no awaiting flag for an approval decided before it is linked | inline | done | 2d8a8851e7 |

`Exec` is `inline` for every Step: the run is itself a delegated session and the Steps share `lib/approvalGate.ts`, `lib/approvalLifecycle.ts`, `commands/lock.ts` and the race harness.

## Goal

An identified buyer requests purchase approval for a basket through `POST /api/cart/current/request-approval` (command `cart.approval.request`). The cart keeps that approval in step with its lifecycle: merge source, expiry, purge and quote conversion withdraw a pending approval after commit; four persistent subscribers clear `awaiting_approval_since` on the decision events; `mark-abandoned-carts` skips a basket awaiting approval until the flag is stale. `CartView.approval` becomes a live read, and `CartView.approvalRequest` says before the click when a request cannot succeed. RL-62: a same-holder `cart.lock` with a different purpose switches `lock_purpose` after the fresh-lock checks for the new purpose.

## Owner decisions

- **D-CA7-1 = A (RL-64, 2026-12-22).** Two locked steps: decide under the cart lock (factory reads only), call the request-root `customerPurchaseApprovalService` with the lock released, write `approval_id` / `awaiting_approval_since` under the lock after a re-check; withdraw this call's fresh approval if the cart moved meanwhile.
- **D-CA7-2 = A plus prevention (RL-65, 2026-12-22).** `409 approval_requires_company_buyer` for `invalid_buyer`; `CartView.approvalRequest { requestable, notRequestableReason: 'company_required' }` from a new optional, read-only `checkRequestEligibility` on customer_groups' approval service, which `requestApproval` itself calls. The terms-form warning about person buyers is issue #13847 (not this PR).
- **RL-62 = C (2026-12-20)**, **RL-37 (2026-12-18)**, **RL-41 = A**, **RL-61 = A**: built as recorded in the pack.
- **Non-blocking confirmations applied as the pack states:** RL-62 details (default path only, refused switch keeps the old lock, null purpose extends, omitted purpose is `order`); RL-37 single DI value, fail closed to withdraw; stale bound read by name from `moduleConfigService`; no `Idempotency-Key` handling; cart amounts stay decimal strings + `currencyCode`; `cart.approval.requested` neither persistent nor broadcast; the request writes `approval_id` and `awaiting_approval_since` only.
- **Spec rev:** 10.19 (free on main at `738ba3ac46`).

## Differences from the card and the reference (spec wins, R4)

| # | Card / reference | This PR |
|---|---|---|
| 1 | `packages/core/src/modules/cart` | `packages/cart/src/modules/cart`; `yarn workspace @open-mercato/cart …` |
| 2 | `import { isCustomerPurchaseApprovalServiceError } from customer_groups`, `ctx.resolve('customerPurchaseApprovalService')` | No import edge (RL-61): local structural `CartApprovalService`, `isApprovalServiceError` by shape, `tryResolveCustomerPurchaseApprovalService` in `lib/approvalGate.ts` |
| 3 | No cart lock in `cart.approval.request`; one plain flush | Two locked steps (D-CA7-1 = A); the service is never called while the cart lock is held |
| 4 | `amountGross: String(number)` + `currencyCode`, `Number()` compare | `Money` built with `createMoney(goodsGrossExact, resolveCurrency(…))`; `approvalCovers` with `compareDecimals` (RL-13, I3) |
| 5 | Withdrawals inside the merge / conversion transaction (`applyCartTransitions`) | After the command commits, best-effort, `reportError` (I9); flag cleared after the withdrawal |
| 6 | Subscriber logs and swallows a failed write | `reportError` and rethrow (I10, R10); malformed payload / other subject is terminal |
| 7 | `mark-abandoned-carts` skips any flagged basket | Stale-flag bound: approval expiry (moduleConfigService, default 14) + 24 h; predicate repeated in the update; stale flag cleared (I10) |
| 8 | Sweep signature `(em, scope, approvalService, now)` | `CartSweepOptions` gains `approvalService` / `approvalExpiryDays`; `purgeExpiredCarts` gains a trailing optional `options` (RL-41) |
| 9 | `invalid_buyer` surfaces as a 500 | `409 approval_requires_company_buyer` (D-CA7-2) + `CartView.approvalRequest` |
| 10 | Quote conversion always withdraws | RL-37 DI value `cartQuoteConversionApprovalPolicy` (default withdraw; unregistered or throwing → withdraw) |
| 11 | Extend always keeps `lock_purpose` | RL-62 purpose switch on the default path |
| 12 | Route passes the Idempotency-Key? (none) / spec §10 says "accepted" | Header accepted and ignored, as in `current/promotions/route.ts`; the command is idempotent while pending |
| 13 | `CartView.approval = { id, status }` | `{ id, status, amountGross, currencyCode, qualifies }`, read live; `null` without the service or for a foreign subject |
| 14 | Admin list without the filter | `awaitingApproval=true|false` filter and the `awaitingApprovalSince` row field (§10.2 Phase 4b) |
| 15 | Spec §9a.4 "customer groups lists only the first three reasons" | Stale: `cart_converted_as_quote` is in customer_groups since CG6; spec text updated, no customer_groups change for it |
| 16 | "No change in packages/customer-groups" (card) | One optional read `checkRequestEligibility` in `services/customerPurchaseApprovalService.ts` + its unit test + one spec line (RL-65). Nothing else in customer_groups |
| 17 | APR-13 "merge rolled back after its locked step keeps the approval" and APR-08 "undo of a merge does not restore a withdrawn approval" on real PostgreSQL | Proven by unit tests in `commands/__tests__/merge.test.ts` ("withdraws nothing when the merge is refused before commit", "undo does not restore a withdrawn approval"); the PG suite covers the committed paths |
| 18 | APR-11 Playwright rows for `423 cart_locked` and `503 approval_service_unavailable` | Unit-tested in the command and route tests; the Playwright spec covers 200, repeat, 400, 404, 409 ×3 |
| 19 | Playwright specs run locally | Not run (no running app in this worktree); CI is their first run |

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md`:
- **K3 approval × lifecycle** — §7.4, §9a.4 table, §12. Withdrawal timing (I9); `cart_converted_as_quote` reason (I11). → Steps 2.2, 2.3.
- **K4 guest + request route** — D-R5-12; `approval_service_unavailable` (I14). → Steps 1.5, 1.6.
- **K5 no abandonment while pending** — §4.1, §9a.5, §12. Stuck flag on a lost delivery (I10). → Steps 2.1, 2.3.
- **K7 `cart.approval.requested`** — §11. → Step 1.5.
- **X14 `awaiting_approval_since`** — cross-spec column. → Step 1.2.
- **I9 (Important)** — withdraw after the merge commits, best-effort and idempotent (`approval_not_pending` settled), `awaiting_approval_since` cleared in the same post-commit step; the same for `markConverted` on a quote outcome. → Step 2.2.
- **I10 (Important)** — the subscriber rethrows; best-effort sweep catches call `reportError`; `mark-abandoned-carts` ignores a flag older than the tenant's approval expiry plus a margin. → Steps 2.1, 2.3.
- **I11 (Important)** — `requestApproval({ scope, buyer: { customerIds }, requestedBy, … })`; `cart_converted_as_quote` reason (already in customer_groups). → Steps 1.5, 2.2.
- **I14 (Important)** — `503 approval_service_unavailable` documented in §15a. → Step 1.5.
- "During implementation": I9 post-commit withdrawals; I10 subscriber rethrow + `reportError` + the stale-flag bound; I15 integration specs per slice (APR). → Steps 2.1–2.3, 3.1, 3.2.
- No step audit `.ai/analysis/pre-implement-r5-ca7.md` exists in the primary checkout.

From the run folders: CA6 rows 2 (local structural readers), 4 (factory-only reads under the lock), 7 (refusal after the re-price), 9 (helpers in `approvalGate.ts`); CA5 (sweep options, trailing optional); CA8 Non-goals (`awaitingApprovalSince`, approvalService in sweeps/purge → CA7); CA1 (purpose, LOCK-07).

## Already on main (proved, not re-added)

- `Cart.approvalId`, `Cart.requiresApproval` (data/entities.ts); live `requiresApproval` in every totals phase, the gate in `cart.lock` and its 409 bodies (CA6).
- `cart.approval.requested` declared in `events.ts` (never emitted before this PR).
- customer_groups accepts `cart_merged`, `cart_expired`, `cart_purged`, `cart_converted_as_quote` (`data/entities.ts:27`, CG6).
- CG8's notification subscribers on the four `customer_groups.approval.*` events (ids `customer_groups:approval-*-notification`); the cart subscribers use `cart:approval-*`.
- The persistent `cart.cart.merged` / `.adopted` emits and the proposal expiry / purge branches (CA8), kept.

## Implementation Plan

### Phase 1 — contract and request
- **1.1** Cart spec rev 10.19 from the pack's "Docs prerequisites" items 1–13; customer-groups spec §6 `checkRequestEligibility` line + changelog (item 7a).
- **1.2** `Cart.awaitingApprovalSince` (`awaiting_approval_since timestamptz null`), migration via `yarn db:generate` (one add column), snapshot with only this column, `data-exit.ts` column, `CartSummary.awaitingApprovalSince` + `toCartSummary`. Tests: data-exit, cart summary.
- **1.3** `lib/approvalGate.ts`: `CartApprovalService` (structural), `tryResolveCustomerPurchaseApprovalService`, `isApprovalServiceError`, `approvalCovers` (+ `approvalQualifies` refactored onto it), approval-expiry config constants, `checkRequestEligibility` structural member. `lib/approvalLifecycle.ts`: `withdrawPendingCartApproval`, `clearAwaitingApproval`, `CartQuoteConversionApprovalPolicy`. Tests.
- **1.4** customer_groups `checkRequestEligibility` (optional on the interface, implemented by the default service, used by `requestApproval`). Unit test.
- **1.5** `commands/approval.ts` `cart.approval.request`; `cartRequestApprovalRequestSchema`. Unit tests (call order vs. lock phases, every refusal).
- **1.6** `api/current/request-approval/route.ts` (promotions route shape, OpenAPI with every §10 error); rows in `packages/core/src/__tests__/optimistic-lock-command-coverage.test.ts` and `command-interceptor-http-coverage.test.ts`; `yarn generate`.

### Phase 2 — lifecycle
- **2.1** `lib/approvalDecidedSubscriber.ts` + `subscribers/approval-{approved,rejected,expired,withdrawn}.ts`. Tests.
- **2.2** `commands/merge.ts` post-commit source withdrawal (`cart_merged`) + clear; `commands/lock.ts` `markConverted` quote outcome via `cartQuoteConversionApprovalPolicy` (registered in `di.ts`). Tests in merge.test.ts / lock.test.ts.
- **2.3** `lib/sweepers.ts`: options `approvalService` / `approvalExpiryDays`; abandon stale bound; expire withdraw + clear; purge withdraw before delete (trailing `options`). Workers pass them. Tests in sweepers.test.ts and workers/__tests__.
- **2.4** `commands/lock.ts` RL-62 purpose switch; `freshLockNeedsRouteContext`. lock.test.ts cases.
- **2.5** `lib/cartView.ts` live approval, `approvalRequest`, `awaitingApprovalSince`; `api/carts/route.ts` field + filter (+ validators); `api/carts/[id]/route.ts` live approval. Tests: cartView, admin routes.

### Phase 3 — proofs and docs
- **3.1** Harness `// --- CA7 … --- end CA7` block (customer tables for requestApproval's buyer check, `seedPendingApproval`, `readApprovalRow`, `requestApproval` runner); `approvalRequest.realCommands.integration.test.ts`; sweepers PG SWP-02 4b half; `approvalGate.realCommands.integration.test.ts` LOCK-07 switch cases.
- **3.2** `__integration__/TC-CART-APR-03-11-request-approval.spec.ts`; BIND-01 request-approval row.
- **3.3** Module `AGENTS.md`; `apps/docs/docs/architecture/module-dependencies.mdx`; `upgrade-notes/unreleased/2026-12-22-cart-request-approval.md`.

## Non-goals

Checkout's request route and resume subscribers (CH6b); notifications and e-mail (CG8, merged); admin pages and the approval badge (CA4b, #8415, #8416); proposal acceptance's target recompute (CA9a); a `cartService.requestApproval` facade method; locale keys for the new codes (R6: nothing in cart reads them); any customer_groups change beyond `checkRequestEligibility`; the customer_groups terms-form warning (#13847).

## Risks

- `cart.lock` purpose switch is a behaviour change of a STABLE DI method with no in-repo caller before CH4; an omitted purpose means `order`, so a same-holder re-lock without purpose over a quote lock now runs the gate. Documented in the upgrade note.
- Shared files with CH2b (core coverage tests) and open #13611 / #13175: trivial conflicts, keep both sides.
- customer_groups track: CG5b works in `lib/orderCreditLifecycle.ts`; this PR touches only `services/customerPurchaseApprovalService.ts` and its unit test there, plus one spec line.
- The two-step request reads the total in step 1; a line added between the steps can leave a too-small approval (D-R5-3, the lock gate re-checks; the buyer re-requests).
