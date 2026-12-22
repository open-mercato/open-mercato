# Execution plan — r5-cg5b-order-credit-lifecycle-proofs

- **Date:** 2026-12-22
- **Branch:** `fix/r5-cg5b-order-credit-lifecycle-proofs`
- **Base:** `main` (`origin/main` at `2b41bedf4e`)
- **Mode:** Spec-implementation run
- **Source spec:** `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md` (§6.5 "Order lifecycle", §11 "Order-lifecycle subscribers", §13 Phase 3, §14 Phase 3 row CG5b)
- **Plan card:** `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` §9.3 "CG5b" (re-scoped by RL-33; part file `.ai/plans/wave8-parts/CG5b.md`, section 3)
- **Wave tracker:** #13851
- **Claim run:** `f407ada8-7d2d-4850-bf27-b038de7fa285`

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec amendment: SA4c/SA4d delivery, no floor, ledger note and cache, §13 and §14 lines | inline | done | 9f72e3e29d |
| 1 | 1.2 | Flush the credit-account CRUD cache after a committed lifecycle pass | inline | done | 25ae8a6b05 |
| 1 | 1.3 | Unit proofs for every lifecycle path and the four subscriber ids | inline | done | 1375aaf4d8 |
| 2 | 2.1 | Real-Postgres proofs: cancel path, #9073 revivals, stale deliveries, race, two cycles, isolation | inline | done | e464aacafa |
| 2 | 2.2 | Playwright TC-CGRP-041: real-command lifecycle with a primed credit-account list | inline | done | 790d3ad237 |
| 2 | 2.3 | Drop the no-op cache flush: the credit-account list computes exposure on every read | inline | done | af01438a41 |
| 3 | 3.1 | Spec §18 changelog entry for CG5b | inline | done | f9d6d6963e |
| 3 | 3.1-review-fix | TC-CGRP-041: run the cache-hit check only when the CRUD cache answers (local `.env` turns it off) | inline | done | (this commit) |

## Goal

Prove main's order-lifecycle credit handler (#13000, refined by CG5a #13351) against every spec §13 order-lifecycle case, check the reported stale credit-account list after a lifecycle release or reinstatement (not reproducible; see Finding), and add the spec lines main is missing.

## Scope

- `packages/customer-groups/src/modules/customer_groups/lib/orderCreditLifecycle.ts` — the cache flush (Step 1.2, removed again in Step 2.3; net: unchanged from main).
- Tests: `lib/__tests__/orderCreditLifecycle*.test.ts`, `services/__tests__/customerCreditService.concurrency.integration.test.ts` (`describe('order credit lifecycle'`), `__integration__/TC-CGRP-041-order-credit-lifecycle.spec.ts`.
- Spec `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md` (first and last commit).

## Non-goals

- No change to `customerCreditService`, the four subscriber files' metadata, notifications, CG4's panel, sales, promotions, wms_sales or checkout.
- No exposure floor (RL-68 = A).
- No cache flush for checkout reserve/release or `settleCredit` callers (CH6a / settlement integration).
- No i18n, migration, route, DI key, event id or subscriber id change. No upgrade-notes fragment (internal fix).
- Not touching `customer_groups/services/customerPurchaseApprovalService.ts` (CA7 runs in parallel and edits it).

## Already on main (prove, do not re-add)

Paths relative to `packages/customer-groups/src/modules/customer_groups/` at `origin/main` `2b41bedf4e`.

| Spec §13 / §6.5 rule | On main | New proof in this PR |
|---|---|---|
| Four persistent subscribers, ids kept | `subscribers/order-cancelled-credit.ts:3-7`, `order-deleted-credit.ts:3-7`, `order-confirmed-credit.ts:3-7`, `order-revived-credit.ts:3-7` | unit `it.each` metadata (1.3) |
| One `em.fork()` transaction, advisory lock via `tx.execute` | `lib/orderCreditLifecycle.ts:113-115` | unit (1.3), PG race (2.1) |
| Status re-read with tenant, org, `deleted_at is null`; `isCancelledOrderStatus` | `lib/orderCreditLifecycle.ts:116-121` | unit `canceled`/`cancelled` (1.3), PG stale deliveries (2.1) |
| `deleted` acts only on a missing row; `cancelled` only when cancelled; `reinstate` only live | `lib/orderCreditLifecycle.ts:121-122` | unit (1.3), PG (2.1) |
| Reservations by `linkedOrderId` | `lib/orderCreditLifecycle.ts:124-128`; index `data/entities.ts:396` | unit (1.3) |
| Release through `releaseCredit` (`release:<key>`, open amount) with note `order_<action>` | `lib/orderCreditLifecycle.ts:137-139`; `services/customerCreditService.ts:583` | unit (1.3), PG cancel path 100/40 → −60 (2.1) |
| Reinstatement reserves `negateMoney(release.amount)` under `reinstate:<key>`, `sourceType 'order'`, linked | `lib/orderCreditLifecycle.ts:67-94` | unit (1.3), PG cancel path → +60 (2.1) |
| Unlinked reinstate entry linked on replay | `lib/orderCreditLifecycle.ts:68-71,93` | unit (1.3) |
| Second cycle nests key `reinstate:reinstate:<key>` | follows from `lib/orderCreditLifecycle.ts:49,67` | unit (1.3), PG two cycles (2.1), TC-CGRP-8406 two cycles |
| Batched reads | `lib/__tests__/orderCreditLifecycle.test.ts:15-73` | — |
| Events after commit | `lib/orderCreditLifecycle.ts:143` | unit order check with the flush (1.2) |
| Refusal reported + notified once per order after commit | `lib/orderCreditLifecycle.ts:82-89,144-146`; `lib/creditReinstatementNotification.ts:30,40` | unit (1.3); PG case on main |
| Other failure reported and rethrown | `lib/orderCreditLifecycle.ts:147-153` | unit (1.3) |
| CG4 labels `order_cancelled` / `order_deleted` | `widgets/injection/credit-panel/CreditLedgerTable.tsx:83-85` | — |
| SA4c persistent cancel, fenced replay re-delivers same `transitionId` | `packages/core/src/modules/sales/lib/orderLifecycleEvents.ts:47-65` | unit replay (1.3) |
| SA4d create/convert undo → `sales.order.deleted`; create redo → `sales.order.revived` | `packages/core/src/modules/sales/commands/documents.ts:8374,9063,8296` | TC-CGRP-041 (c) (2.2) |

## Known differences from the card (R4: spec wins)

1. Files and ids: main has four subscribers and one lib handler; the card's three files with `handleOrderCreditRelease` and the telemetry code `customer_groups.order_confirmed_credit_reinstate_refused` are void. The revived subscriber is spec D-R5-CG9 and the card predates it.
2. Release reason: the card's `<eventId>:<orderNumber>` (`48b8575fbf`) is dropped; main and CG4 use `order_cancelled` / `order_deleted`. The spec gains the sentence (1.1).
3. Test location and runner: `subscribers/__tests__/*.pg.test.ts` + `test:pg-concurrency` is obsolete (RL-2). Real-PG cases go into the existing `describe('order credit lifecycle'` block, run by `yarn workspace @open-mercato/customer-groups test:pg-integration`.
4. The `CustomerPurchaseApproval` import / entities note is void (CG6 on main).
5. New, not on the card: the credit-account cache flush (RL-33), the exposure-floor sentence (RL-10 / RL-68 = A).
6. Labels move from `feature · skip-qa · risk-high` to `bug · needs-qa · risk-medium`: the fix changes what `GET …/credit-accounts` returns.
7. Docs text: the part file names the cache resource `customer_groups.credit_account`; the code's `CREDIT_ACCOUNT_RESOURCE_KIND` is the canonical tag form of that id (`customer.groups.credit.account`). The spec sentence names both.

## Audit report rows (spec-level audit on main)

`.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`: C5 / O1 (order lifecycle accepted into §6.5 and §11, `isCancelledOrderStatus` instead of literals — done on main), row 19 (lifecycle subscribers — resolved by #13000), O3 (exposure floor allowed for adjust/settle/undo — extended to lifecycle releases by RL-68 = A), row 106 (every catch reports — the new flush catch reports). No no-go verdict for this step. `.ai/analysis/pre-implement-r5-cg5b.md` does not exist.

## Finding: the stale-list defect does not exist (2026-12-22)

The prompt's negative control (TC-CGRP-041 without the flush, one-shot ephemeral, `ENABLE_CRUD_API_CACHE=true` exported — locally `apps/mercato/.env` sets it to `false`, which made the first attempt invalid — sqlite cache) **passed**, with every primed read answering `x-om-cache: hit` (`checkpoint-1-checks.md`). Root cause: `makeCrudRoute` runs `hooks.afterList` on a cache hit too (`packages/shared/src/lib/crud/factory.ts:2731`, cache-hit branch), and the credit-account route's `afterList` (`api/customer-groups/credit-accounts/crud.ts:355-363`) replaces `exposure` and `available` with `getAccountExposures` from the ledger on every read. A lifecycle pass writes only ledger rows and leaves the account row (and its `updated_at`) unchanged (PG case (i)), so the cached payload holds nothing a lifecycle pass can make stale. The flush from Step 1.2 had no observable effect, so Step 2.3 removes it and corrects the spec bullet; TC-CGRP-041 now asserts the primed read is an `x-om-cache: hit` before each transition. Restoring the flush is `git revert` of Step 2.3's commit if the owner still wants it as hygiene.

## Owner decisions

- **D-CG5b-1 / RL-68 = A (2026-12-22):** no floor on a lifecycle release; spec §6.5 "No floor" bullet; no code.

## Implementation Plan

### Phase 1 — Spec and cache fix

#### Step 1.1 — Spec amendment: SA4c/SA4d delivery, no floor, ledger note and cache, §13 and §14 lines
The five "Docs prerequisites" items of the part file.

#### Step 1.2 — Flush the credit-account CRUD cache after a committed lifecycle pass
In `lib/orderCreditLifecycle.ts`: after `emitPendingCreditEvents`, one `invalidateCrudCache(container, CREDIT_ACCOUNT_RESOURCE_KIND, { id, tenantId, organizationId }, tenantId, 'subscriber:customer_groups:order-credit-lifecycle:<action>')` per distinct `creditAccountId` of the drained events; narrow `{ resolve }` adapter typed `Pick<AwilixContainer, 'resolve'>`; failure reported as `customer_groups.credit_cache_invalidation_failed` and not rethrown. Unit tests for the cache rules.

#### Step 1.3 — Unit proofs for every lifecycle path and the four subscriber ids
Cancelled, deleted, reinstate, errors, metadata cases from the prompt.

### Phase 2 — Real-command proofs

#### Step 2.1 — Real-Postgres proofs: cancel path, #9073 revivals, stale deliveries, race, two cycles, isolation

#### Step 2.2 — Playwright TC-CGRP-041: real-command lifecycle with a primed credit-account list
(a) #8404 cancel + undo, (b) #9073 Canceled → On hold → Confirmed, (c) SA4d create undo (+ redo through `redoOk`).

### Phase 3 — Changelog

#### Step 2.3 — Drop the no-op cache flush: the credit-account list computes exposure on every read
Revert the flush in `lib/orderCreditLifecycle.ts` to main, drop the cache unit cases (keep a rollback-emits-nothing case), correct the §6.5 bullet and the §13/§14 lines, assert `x-om-cache: hit` on the primed list in TC-CGRP-041.

#### Step 3.1 — Spec §18 changelog entry for CG5b

## Gate

- `yarn workspace @open-mercato/customer-groups test orderCreditLifecycle`, full `yarn workspace @open-mercato/customer-groups test`, `… typecheck`, `… test:pg-integration` (testcontainers throwaway), `yarn workspace @open-mercato/core test module-decoupling moved-ecommerce-modules-compat`, `yarn check:module-coupling --fail`, `yarn lint`.
- Playwright one-shot `TC-CGRP-041|TC-CGRP-8406`; one run of TC-CGRP-041 (a) with the flush disabled (not committed) to show the stale list.

## Risks

- The flush runs in the worker process; the integration runner uses the sqlite cache strategy, shared across processes, so the flush reaches the app's list cache. A per-process memory cache would not be reached by any worker-side flush (pre-existing limitation of every worker-side invalidation).
- Checkout reserve/release and `settleCredit` callers still leave the list stale (CH6a).

## External References

- none (`--skill-url` not passed). Reference PR #8268 used only as a source of test scenarios.
