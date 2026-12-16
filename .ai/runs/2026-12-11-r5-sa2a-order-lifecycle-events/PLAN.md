# Execution plan — r5-sa2a-order-lifecycle-events

**Date:** 2026-12-11
**Branch:** `feat/r5-sa2a-order-lifecycle-events`
**Mode:** Spec-implementation run (step SA2a of the eComm Release 5 re-landing plan)
**Claim run id:** `a0105217-c767-4fba-88a7-31b753a65c4d`
**Source spec:** none of its own; consumers `.ai/specs/SPEC-055-2026-02-23-promotions-module.md`, `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md`, `.ai/specs/2026-08-14-ecommerce-suite-roadmap.md`, `.ai/specs/2026-03-19-checkout-simple-checkout.md`
**Plan card:** `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` §9.5 "SA2a" (untracked, primary checkout) + wave-2 prompt pack §6

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Shared isCancelledOrderStatus with sales re-export | inline | done | 62a85860ad |
| 1 | 1.2 | Lifecycle helper in sales lib with persistent emits and sales.order.revived | inline | done | e1a33840cd |
| 1 | 1.3 | Order-graph undo and delete emit lifecycle events | inline | done | c9e8b52386 |
| 1 | 1.4 | Payment and shipment status writes emit lifecycle events | inline | done | c3703ccfba |
| 1 | 1.5 | wms skips a stale cancelled-order release | inline | done | f5450fdd57 |
| 2 | 2.1 | Real-Postgres proof of the update hook and lifecycle emits | inline | done | 6cb9358288 |
| 2 | 2.2 | Upgrade note fragment and spec changelog lines | inline | done | fa8854dc29 |
| 3 | 3.1-review-fix | Await lifecycle enqueue right after commit, before other side effects | inline | done | cc08512b92 |
| 3 | 3.2-review-fix | wms uses the shared isCancelledOrderStatus | inline | done | 6f2bbbd99c |

## Goal

`sales` emits its order lifecycle events (`sales.order.confirmed`, `.cancelled`, `.deleted`, new `.revived`) as persistent events with trusted tenant/organization scope on every path that changes an order's status — `sales.orders.update`, the 7 order-graph undo handlers, delete, and the payment/shipment status writes — so the PR1b/PR1c/CG5b subscribers get durable, at-least-once delivery.

## Scope

- `packages/shared/src/lib/sales/orderStatus.ts` (+ test): `isCancelledOrderStatus` (D-R5-CG10, D-R5-PR7). `sales/lib/orderCancellationGuard.ts` re-exports it.
- `sales/lib/orderLifecycleEvents.ts`: `emitOrderLifecycleEventsForTransition` moved out of `commands/documents.ts`; emits `{ persistent: true, tenantId, organizationId }`; emits `sales.order.revived` on any exit from a cancelled status when `previousStatus` is known.
- `sales/events.ts`: declare `sales.order.revived` (lifecycle).
- `sales/commands/documents.ts`: `restoreOrderGraph` returns `{ order, previousStatus }` (captured before `applyOrderSnapshot`, null on recreate); `undoOrderGraph` emits after its transaction; `deleteOrderCommand` emits `sales.order.deleted` after its side effects.
- `sales/commands/payments.ts`, `sales/commands/shipments.ts`: capture the locked status before the write in `create`/`update`, emit after commit.
- `wms/lib/salesOrderInventoryAutomation.ts`: `releaseInventoryForCancelledOrder` skips when the order row exists and is not cancelled.
- Tests: ported `documents.delete-undo-lifecycle.test.ts` (extended) and `documents.update-before-transactional-write.test.ts` (adapted to `rawInput`); lib unit tests; payment/shipment cases; wms case; real-PG `documents.order-lifecycle-events.integration.test.ts`.
- Upgrade-notes fragment; dated changelog lines in SPEC-055 and the customer-groups spec.

## Non-goals

- Subscribers that react (PR1b, PR1c, CG5b).
- Quote approval hunks 1–5, 8, 10 (SA3); `sales.payments.create` `operationKey` (SA2b).
- Stock release on delete / re-hold on revival to statuses other than confirmed (availability track, D-R5-RM3).
- The checkout `sales` contract (`expectedStatusEntryId` / `409 order_status_conflict`, awaited enqueue + replay / `503 order_event_not_enqueued`, `transitionId` + `sales_orders.cancellation_transition_id`, `suppressStaffNotification`, `creationKey`, `salesDocumentLookupService`) — no plan card owns it yet (plan §7.5).
- `sales.order.deleted` from the undo of `sales.orders.create` / convert (follow-up).
- Payment/shipment *undo* handlers that restore an order status (not named by the prompt).

## Card vs spec differences (rule R4 — the spec wins)

| Card (plan §9.5) | Spec / prompt on main | Followed |
|---|---|---|
| Lifecycle emits payload unchanged, not persistent | D-R5-PR3, D-R5-CG8, D-R5-RM4: `confirmed`/`cancelled`/`deleted` persistent; trusted scope in emit options | spec |
| No `sales.order.revived` | D-R5-PR7, D-R5-CG9: new persistent `sales.order.revived` on every exit from a cancelled status | spec |
| Port the `beforeTransactionalWrite(em, parsed)` hunk | Already on main (#10266) with `rawInput`; only prove it | main |
| Only the order-graph undo + delete paths | SPEC-055 RR9, checkout §16: every status path, incl. payments/shipments `documentStatusEntryId` | spec |
| `isCancelledOrderStatus` stays in sales | D-R5-CG10: moves to `@open-mercato/shared`, re-exported by sales | spec |
| wms release unchanged | checkout §7.3: wms release re-reads the order status (redelivery tolerance) | spec |
| `Fixes #8404, #8406` | co-owned with CG5b/PR1b/PR1c: `Refs` only | prompt |
| `UPGRADE_NOTES.md` entry | upgrade-notes fragment (R9 since 2026-12) | prompt |

## Audit findings that concern this step

- SPEC-055 audit D3 / R1: emits are inline-only → resolved by D-R5-PR3 (persistent emits, this step).
- SPEC-055 audit R8: cancel then delete — the revert depends on `sales.order.deleted`, emitted from this step on.
- SPEC-055 audit "PR1c prerequisites": its claim that `sales.orders.update` has no hook is outdated (hook on main since #10266); `sales.order.deleted` has no emitter → this step.
- Customer-groups audit C5 / O1: release on delete and reinstate on confirmed/revival → resolved by D-R5-CG7…CG10; this step provides the emits.
- PR1c's readiness was no-go in the SPEC-055 audit; that verdict does not concern SA2a. No step audit `.ai/analysis/pre-implement-r5-sa2a.md` exists.

## Implementation Plan

### Phase 1 — emits

#### Step 1.1 — Shared isCancelledOrderStatus with sales re-export
Add `packages/shared/src/lib/sales/orderStatus.ts` (`isCancelledOrderStatus`, same trim-and-compare semantics as `orderCancellationGuard.ts`) + unit test; `orderCancellationGuard.ts` re-exports it.

#### Step 1.2 — Lifecycle helper in sales lib with persistent emits and sales.order.revived
Move `emitOrderLifecycleEvent`/`emitOrderLifecycleEventsForTransition` to `sales/lib/orderLifecycleEvents.ts`; emit options `{ persistent: true, tenantId, organizationId }`; `sales.order.revived` when `previousStatus` is cancelled and the next status is not; declare the event; add `emitOrderDeletedEvent`. Catches log and `reportError`. Unit tests.

#### Step 1.3 — Order-graph undo and delete emit lifecycle events
`restoreOrderGraph` → `{ order, previousStatus }`; `undoOrderGraph` emits after the transaction; `deleteOrderCommand` emits `sales.order.deleted`. Port + extend `documents.delete-undo-lifecycle.test.ts`; port `documents.update-before-transactional-write.test.ts` adapted to `rawInput`; revival through an intermediate status.

#### Step 1.4 — Payment and shipment status writes emit lifecycle events
Capture the locked status before the write in `sales.payments.create`/`.update` and `sales.shipments.create`/`.update`; emit after commit. One test per path.

#### Step 1.5 — wms skips a stale cancelled-order release
`releaseInventoryForCancelledOrder` re-reads the order: skip when it exists and is not cancelled; a missing row still releases. Test case.

### Phase 2 — proof and docs

#### Step 2.1 — Real-Postgres proof of the update hook and lifecycle emits
`commands/__tests__/documents.order-lifecycle-events.integration.test.ts` (template `documents.create-undo.integration.test.ts`): the hook runs while the row is locked (`for update nowait` from a second connection fails), a rejecting hook leaves status and totals unchanged, cancel → undo → delete → undo emits the expected ids in order.

#### Step 2.2 — Upgrade note fragment and spec changelog lines
`upgrade-notes/unreleased/2026-12-11-sales-persistent-order-lifecycle-events.md`; dated "SA2a implemented" lines in SPEC-055 and the customer-groups spec; `yarn generate` (no generated file expected to change).

## Risks

- Behaviour change for existing persistent subscribers of these ids (wms reserve/release, webhooks, workflows, business_rules, agent_orchestrator): they move from inline to the events worker under single-delivery; installs without a worker see them delayed. Documented in the upgrade note.
- Diff size: prompt estimate ~130 code lines; stop and propose moving payments/shipments to their own card past ~260 (R2).
- `wms` is touched by W1b in parallel; this step's change is a small guarded early return.

## External References

None (`--skill-url` not passed).
