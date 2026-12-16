# Execution plan — r5-ws1-order-hold-lifecycle

**Date:** 2026-12-16
**Slug:** r5-ws1-order-hold-lifecycle
**Branch:** feat/r5-ws1-order-hold-lifecycle
**Base:** main
**Mode:** Spec-implementation run
**Source spec:** .ai/specs/2026-08-14-availability-contract.md (§4.4 "Order lifecycle inverses (D-R5-RM3, step WS1)", §12, §13 Phase 3 WS1, §15)
**Card:** step WS1 of .ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md (proposed in §7.5/§7.6; card text: .ai/plans/wave4-parts/WS1.md in the primary checkout)

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 0 | 0.1 | WS1-0 availability spec text (owner answers RL-24 B, RL-25 A) | inline | done | b7e80d24e6 |
| 1 | 1.1 | Per-order hold lifecycle lock and lock-free bodies under the existing entry points | inline | done | 3f701fcc2e |
| 1 | 1.2 | Release order holds on sales.order.deleted | inline | done | 9fb4e74bb6 |
| 1 | 1.3 | Re-hold order holds on sales.order.revived | inline | done | 01b90e82c2 |
| 1 | 1.4 | Real-Postgres lifecycle suite and wms_sales in test:pg-integration | inline | done | 22a6c5b8e1 |
| 1 | 1.5 | Playwright TC-WMS-045 order delete and revive holds | inline | done | d0fb7c2050 |
| 1 | 1.6 | Upgrade note and spec changelog | inline | done | 4ff51a5e10 |
| 1 | 1.6-review-fix | Report a failed lock rollback to telemetry | inline | done | (this commit) |

## Goal

An order's `order` stock holds follow its status: delete releases them, a revival out of a cancelled status and the undo of a delete hold them again, and every handler that writes an order's holds serializes on one per-order advisory lock and acts on the order row it reads after taking the lock (D-R5-RM3, stock half).

## Scope

- `packages/core/src/modules/wms_sales/lib/salesOrderInventoryAutomation.ts`: `withOrderHoldLifecycleLock`, lock-free `reserveMissingOrderHolds` / `releaseActiveOrderHolds`, the two existing entry points under the lock, new `releaseInventoryForDeletedOrder` and `reholdInventoryForRevivedOrder`.
- `packages/core/src/modules/wms_sales/subscribers/sales-order-deleted-release.ts`, `sales-order-revived-rehold.ts` (persistent).
- `packages/core/package.json`: `wms_sales` in the `test:pg-integration` alternation.
- `upgrade-notes/unreleased/2026-12-16-wms-sales-order-hold-lifecycle.md`.
- Tests: unit (`lib/__tests__/salesOrderInventoryAutomation.test.ts` + em mocks of sibling suites), real-Postgres `lib/__tests__/salesOrderHoldLifecycle.integration.test.ts`, Playwright `__integration__/TC-WMS-045-order-delete-revive-holds.spec.ts`.
- Spec: the WS1-0 text (Step 0.1) and a dated §18 line "WS1 implemented".

## Non-goals

- Any `sales` file: the restore emission (`restoredFromDeletion`, open PR #12644 item 21); `sales.order.deleted` on the undo of `sales.orders.create` / quote convert (plan gap, a `sales` card).
- Topping up a revived non-`confirmed` order's shortfall when stock arrives (the re-evaluation stays `confirmed`-only).
- `sourceTargetQuantity` and the source-variant lock (AV2b); the `'checkout'` source (AV1); the read path (W2, merged).
- Trimming holds on line edits (#10895 / #10896); the top-up idempotency fix (#11064 / #11084).
- Credit (CG5b), promotion usage (PR1c, merged). No i18n, migration, ACL or UI change.

## Prerequisites verified on origin/main (2026-12-16)

- SA2a #12307: `await emitOrderDeletedEvent(order)` in `deleteOrderCommand`; `sales.order.revived` in `sales/events.ts` and `sales/lib/orderLifecycleEvents.ts`; `restoreOrderGraph` `previousStatus` null on recreate; `undoOrderGraph` emits for the transition.
- W1b #12308: `alreadyReleased` in `wmsReservationService.ts`; `isInvalidReservationStateError` in the automation.
- #11280: `releaseInventoryForCancelledOrder` with `if (order && !isCancelledOrderStatus(order.status)) return`.
- WS1-0: NOT on main when the run started. Per the owner's instruction it lands as the first commit of this PR (Step 0.1), with RL-24 = B and RL-25 = A (plan §7.3).
- `restoredFromDeletion`: NOT on origin/main (open PR #12644) → the on_hold delete-undo Playwright leg is not added; the path stays inert until #12644 merges.

## Implementation Plan

### Phase 0 — Docs prerequisite

#### Step 0.1 — WS1-0 availability spec text (owner answers RL-24 B, RL-25 A)
The "Docs prerequisites" text of the WS1 part file, items 1–7, applied to `.ai/specs/2026-08-14-availability-contract.md`.

### Phase 1 — Implementation

#### Step 1.1 — Per-order hold lifecycle lock and lock-free bodies under the existing entry points
- `withOrderHoldLifecycleLock(ctx, orderId, work)`: `em.fork()`, explicit `begin()`, first statement `execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', ['wms_sales_order_hold_lifecycle:' + orderId])` on that fork, then `work()`, `commit()`; rollback + rethrow on error.
- Split `reserveMissingOrderHolds(ctx, scope, order, { automation })` and `releaseActiveOrderHolds(ctx, scope, orderId, { reason })`.
- `reserveInventoryForConfirmedOrder` / `releaseInventoryForCancelledOrder` keep signatures and gates; the order is re-read inside the lock.
- Unit tests: em mocks gain fork/begin/execute/commit/rollback; lock statement exactly once per entry point, before any command; the re-evaluation takes it once per order.

#### Step 1.2 — Release order holds on sales.order.deleted
- `releaseInventoryForDeletedOrder(payload, ctx)`: trusted scope (ctx first, payload fallback), toggle, lock, re-read; row exists → debug log and nothing; otherwise release every active `order` row with reason `sales.order.deleted`. Report + rethrow real failures.
- `subscribers/sales-order-deleted-release.ts` (`wms:sales-order-deleted-release`, persistent).
- Unit tests per the prompt.

#### Step 1.3 — Re-hold order holds on sales.order.revived
- `reholdInventoryForRevivedOrder(payload, ctx)`: trusted scope, toggle, lock, re-read; missing/cancelled → nothing; RL-24 B gate on released rows with `releasedReason` `sales.order.cancelled|sales.order.deleted`; `reserveMissingOrderHolds` with automation `sales.order.revived` (RL-25 A shortfall). Report + rethrow.
- `subscribers/sales-order-revived-rehold.ts` (`wms:sales-order-revived-rehold`, persistent).
- `wms/lib/inventoryRead.ts`: `WarehouseInventoryReservation` also picks `metadata` (additive, needed to read `releasedReason`).
- Unit tests per the prompt.

#### Step 1.4 — Real-Postgres lifecycle suite and wms_sales in test:pg-integration
- `lib/__tests__/salesOrderHoldLifecycle.integration.test.ts` under `OM_PG_INTEGRATION=1`, template `wms/lib/__tests__/wmsReservationService.integration.test.ts`: cases (1)–(4) of the prompt.
- `packages/core/package.json`: `wms_sales` next to `wms` in the alternation; `--listTests` proof.

#### Step 1.5 — Playwright TC-WMS-045 order delete and revive holds
- Confirm → cancel → on_hold → confirmed → DELETE → undo; second order draft → cancel → draft holds nothing.

#### Step 1.6 — Upgrade note and spec changelog
- `upgrade-notes/unreleased/2026-12-16-wms-sales-order-hold-lifecycle.md`; spec §18 "WS1 implemented" + logged differences.

#### Step 1.6-review-fix — Report a failed lock rollback to telemetry
Self-review (om-auto-review-pr): the rollback catch in `withOrderHoldLifecycleLock` logged without `reportError` (AGENTS.md: a catch that records an error must also report it). Adds the report and a unit test.

## Differences from the prompt / plan (R4 log)

- Spec-driven addition (roadmap ADR-6 "serialize per order"): the two existing entry points (`reserveInventoryForConfirmedOrder`, `releaseInventoryForCancelledOrder`) take the lock too, which covers the confirmed and cancelled subscribers, the stock-increase re-evaluation and `wms.sales-order.re-run-reservation`.
- WS1-0 is not a separate docs PR: owner instruction 2026-12-16, first commit of this PR.
- Lock transaction: explicit `begin()`/`commit()`/`rollback()` on a dedicated fork, not `em.transactional(cb)`. Verified in `@mikro-orm/core` 7.1.14: `transactional()` goes through `TransactionManager`, which publishes the fork via `TransactionContext.create` (AsyncLocalStorage); a command that resolves the global `em` and calls `transactional()` inside `cb` would get the lock transaction back (`getContext()`), and with the default `NESTED` propagation run as a savepoint inside it. `begin()` on a fork created with `useContext: false` (the `fork()` default) stores the transaction only on that fork and publishes nothing.
- `withOrderHoldLifecycleLock` takes `(ctx, orderId, work)`: the prompt's `scope` argument is not part of the key and the helper does not use it.
- `WarehouseInventoryReservation` (wms `inventoryRead.ts`) gains `metadata` in its `Pick` so the RL-24 gate can read `releasedReason` through `loadInventoryReservations` as the prompt asks. Additive type widening in one `wms` file.
- TC-WMS-045 does not assert the release reason `sales.order.deleted`: `GET /api/wms/inventory/reservations` does not return `metadata`. The unit and real-Postgres suites assert it.
- The on_hold delete-undo Playwright leg is not added: `restoredFromDeletion` is not on origin/main (#12644).

## Findings from the audits that concern this step

- Roadmap audit, Important 2 ("ADR-4, ADR-6 and R6 stop at cancel releases"): an order's stock must follow its current status (cancel or delete releases; revival re-holds) and handlers serialize per order. This step closes the stock half; credit stays with CG5b.
- SA2a PLAN: `sales.order.deleted` is emitted by `deleteOrderCommand` after its side effects (hard delete via `em.remove`); the undo of a delete recreates the row with `previousStatus: null`, so `undoOrderGraph` emits `sales.order.confirmed` for a `confirmed` restore and nothing for other statuses until #12644. Step 1.5 of SA2a added the stale-cancel skip that this step keeps.
- W1b PLAN: the command keeps `409 invalid_reservation_state` for an already-released row; the service returns `alreadyReleased`. The automation writes through the commands only.

## Risks

- Pool use: each running order-hold handler holds the lock transaction's connection plus the command's. The events worker defaults to concurrency 1 (`WORKERS_EVENTS_CONCURRENCY`); operators who raise it should size the pool.
- `required − active` counts only `active` rows (spec text); an order with `allocated` rows that is cancelled and revived could be topped up beyond its allocation. Same rule as the confirmed automation; not changed here.
- Open PRs #11084 and #10896 edit the reserve body this step splits; whichever merges second rebases. AV2b rebases onto WS1.
- Real-Postgres suite: run locally only if a throwaway Postgres is available; otherwise CI is its first run.

## External References

- None (`--skill-url` not passed).
