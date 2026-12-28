# Execution plan — r5-sa4c-order-transition-fence

**Date:** 2026-12-18
**Branch:** `feat/r5-sa4c-order-transition-fence`
**Mode:** Spec-implementation run (step SA4c of the eComm Release 5 re-landing plan, a new card)
**Claim run id:** `f17a3c19-fa02-4e3e-bcd6-a06937d91af9`
**Source spec:** `.ai/specs/2026-03-19-checkout-simple-checkout.md` (v2.4.16): §3.2 "→ sales", §7.2 step 5b, the `suppressStaffNotification` mapping row and the paragraph under the table, step 8a, paid completion step 2, "Fencing at the write boundary" row 2; §7.3 the 5c–8a row, "Confirmation boundary", "Transition fencing", "Durable cancellation event"; §9.2; §12.1 `compensating`; §14a rows 3 and 26, upgrade step 1; §15 R25, R33, R37; §16 "Happy-path B2C", "Confirm and cancel race (R33)", "Cancellation event lost before enqueue (R37)" (their `sales` half), the cross-module `sales` row; changelog D-R5-CH8, D-R5-CH1
**Plan card:** `.ai/plans/wave6-parts/SA4c.md` "Card (for plan §9.5)" (primary checkout, untracked); plan §7.5/§7.6 first bullet. Model: SA4b #12969 (`2bccd51720`). Tracking issue #13099.
**Owner decisions (2026-12-18, plan §7.3 RL-39/RL-40):** DEC-SA4c-1 = new column `sales_orders.staff_notification_deferred`; DEC-SA4c-2 = the create-undo `sales.order.deleted` is a separate card SA4d, not here.

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec amendment: §14a rows 3 and 26, upgrade step 1, §16 cross-module sales row | inline | done | 9fb99833b7 |
| 1 | 1.2 | Schema: expectedStatusEntryId and suppressStaffNotification inputs, two sales_orders columns, migration, snapshot, data-exit | inline | done | 6f70fd7608 |
| 1 | 1.3 | Order status transition helper and the staff notification helper | inline | done | 9fe6cc0944 |
| 1 | 1.4 | Lifecycle events: transitionId, the enqueue-only cancel mode and the cancellation replay | inline | done | 75fee5dc3b |
| 1 | 1.5 | Fenced sales.orders.update: 409 order_status_conflict, replay, 503 order_event_not_enqueued | inline | done | 5c6bcad1b7 |
| 1 | 1.6 | Typecheck fix: type the enqueue-only emit options with the event bus EmitOptions | inline | done | 89b638e2de |
| 2 | 2.1 | suppressStaffNotification on create, transition state on create and undo restore | inline | done | b6cc71c037 |
| 2 | 2.2 | Transition state on the payment and shipment status writes | inline | done | 50b8ce11cc |
| 2 | 2.3 | OpenAPI: the new inputs and the 409/503 answers on the order routes | inline | done | 04cafba0eb |
| 2 | 2.4 | Real-Postgres proofs: fence races, replay, 503, scope, migration | inline | done | 204988b121 |
| 2 | 2.5 | Playwright API spec TC-SALES-R5-SA4c | inline | done | f7e2e2741d |
| 2 | 2.6 | Upgrade note fragment and spec changelog entry | inline | done | 0b795d5ccf |
| 3 | 3.1-review-fix | Move the transition helpers into lib/orderLifecycleEvents.ts (Enterprise Contribution Guard: no new non-test core module files) | inline | done | 1bf6ad9ea9 |
| 3 | 3.2-review-fix | Flush the side effects before the 503, more transition-state tests, subscriber and optimistic-lock notes | inline | done | b896896f16 |

## Goal

`sales.orders.update` (and `PUT /api/sales/orders`) accept an optional `expectedStatusEntryId`, compared by status value with the status read under the order row lock: a mismatch writes, emits, notifies and logs nothing and answers `409 order_status_conflict` with the current status. A fenced cancel that transitions answers only after the persistent queue accepted `sales.order.cancelled` (`503 order_event_not_enqueued` otherwise, status committed); a fenced cancel that finds the order already cancelled enqueues the event again with the stored `transitionId`. Every `sales.order.cancelled` carries `transitionId`, stored in `sales_orders.cancellation_transition_id`. `sales.orders.create` (and `POST /api/sales/orders`) accept `suppressStaffNotification`: the `sales.order.created` staff notification of a non-confirmed order moves to its first confirmation, remembered in `sales_orders.staff_notification_deferred`. Without the new inputs nothing changes.

## Scope (paths under `packages/core/src/modules/sales/` unless stated)

- `commands/documents.ts`: `expectedStatusEntryId` in `documentUpdateFieldsSchema` (not an edit), quote rejection, the fence/replay/503 in `updateOrderCommand`, the transition helper in update/create/`restoreOrderGraph`, `suppressStaffNotification` in `createOrderCommand`, the notification block moved to a helper, snapshot fields.
- `data/validators.ts`: `suppressStaffNotification` on `orderCreateSchema`, omitted from `orderUpdateSchema`.
- `data/entities.ts` `SalesOrder`: `cancellationTransitionId`, `staffNotificationDeferred`; migration + snapshot (two columns only); `data-exit.ts`.
- `lib/orderLifecycleEvents.ts`: `applyOrderStatusTransitionState`, `notifyStaffOfCreatedOrder` (first added as `lib/orderStatusTransition.ts`; moved in review-fix 3.1, see Decisions).
- `lib/orderLifecycleEvents.ts`: `transitionId`, `requireCancelledEnqueue`, `emitOrderCancelledReplay`.
- `commands/payments.ts`, `commands/shipments.ts`: the helper at the four `documentStatusEntryId` writes.
- `api/documents/factory.ts`: OpenAPI.
- i18n (5 locales): `sales.documents.errors.order_status_conflict`, `sales.documents.errors.order_event_not_enqueued`, `sales.quotes.expected_status_unsupported`.
- Tests (unit, real-PG, Playwright), upgrade-note fragment, checkout spec amendment and §21 entry.

## Non-goals

- `sales.order.deleted` on the undo of `sales.orders.create` / quote convert (#12943 note 5, DEC-SA4c-2 → SA4d).
- Any change in `packages/checkout`, `packages/promotions`, `packages/customer-groups`, `wms_sales`.
- A confirm that awaits its enqueue; a fence on quotes; a staff UI for the fence; reordering the cancel guards relative to `beforeTransactionalWrite`.

## Implementation Plan

### Phase 1 — contract, helpers, the fence

- **1.1 Spec amendment: §14a rows 3 and 26, upgrade step 1, §16 cross-module sales row.** The four inserts of the part file's "Docs prerequisites".
- **1.2 Schema: expectedStatusEntryId and suppressStaffNotification inputs, two sales_orders columns, migration, snapshot, data-exit.** Validators, the quote `400 sales.quotes.expected_status_unsupported` (i18n in 5 locales), entity columns, `yarn db:generate` (keep only the two columns), snapshot, `data-exit.ts`. Unit tests on the schemas and the quote rejection.
- **1.3 Order status transition helper and the staff notification helper.** `lib/orderStatusTransition.ts`; unit test `lib/__tests__/orderStatusTransition.test.ts`.
- **1.4 Lifecycle events: transitionId, the enqueue-only cancel mode and the cancellation replay.** `lib/orderLifecycleEvents.ts`; additions to `lib/__tests__/orderLifecycleEvents.test.ts`.
- **1.5 Fenced sales.orders.update: 409 order_status_conflict, replay, 503 order_event_not_enqueued.** Fence right after `lockOrderForTotalsWrite`, replay under the lock, the transition helper after `applyDocumentUpdate`, awaited enqueue after commit, deferred notification after commit; i18n in 5 locales; unit test `commands/__tests__/documents.status-fence.test.ts`.

- **1.6 Typecheck fix: type the enqueue-only emit options with the event bus EmitOptions.** The module emitter's `EmitOptions` (`@open-mercato/shared`) does not declare `deliverInline`; the bus forwards it unchanged, so the options are typed with `@open-mercato/events/types` `EmitOptions` instead of widening the shared type (found at checkpoint 1).

### Phase 2 — the other paths, proofs, docs

- **2.1 suppressStaffNotification on create, transition state on create and undo restore.** `notifyStaffOfCreatedOrder` replaces the inline block; the deferred flag; the helper at header build and in `restoreOrderGraph`; snapshot fields restored only on recreate. Unit test `commands/__tests__/documents.suppress-staff-notification.test.ts`.
- **2.2 Transition state on the payment and shipment status writes.** Four call sites; additions to `commands/__tests__/payments-shipments.order-lifecycle-events.test.ts`.
- **2.3 OpenAPI: the new inputs and the 409/503 answers on the order routes.**
- **2.4 Real-Postgres proofs.** `commands/__tests__/documents.status-fence.integration.test.ts` (cases a–h), `migrations/__tests__/Migration<ts>_sales_order_transition_fence.integration.test.ts`.
- **2.5 Playwright API spec TC-SALES-R5-SA4c.**
- **2.6 Upgrade note fragment and spec changelog entry.**

## Already on main (proved, not re-added)

- Plan §7.6 "undoing an order delete … promotion usage stays reverted": closed. `emitOrderLifecycleEventsForTransition` emits `sales.order.revived` for `restoredFromDeletion` to any live status (`lib/orderLifecycleEvents.ts` L61–77); `undoOrderGraph` passes `restoredFromDeletion` (`commands/documents.ts` L5604–5618 on `bde665a5ee`); subscribers `promotions/subscribers/order-revived-usage-reinstate.ts`, `customer_groups/subscribers/order-revived-credit.ts`, `wms_sales/subscribers/sales-order-revived-rehold.ts`.
- The `wms` half of "Durable cancellation event": `releaseInventoryForCancelledOrder` re-reads the order under the per-order lock and skips a live order (`wms_sales/lib/salesOrderInventoryAutomation.ts`, WS1 #12775). No wms change.
- Every subscriber of `sales.order.cancelled` and every wildcard subscriber is persistent (checked on `bde665a5ee`): `wms_sales/sales-order-cancelled-release.ts`, `customer_groups/order-cancelled-credit.ts`, `promotions/order-cancelled-usage-revert.ts`, `business_rules/crud-rule-trigger.ts`, `workflows/event-trigger.ts`, `agent_orchestrator/process-event-trigger.ts`, `webhooks/outbound-dispatch.ts`. So an enqueue-only emit (`deliverInline: false`) skips no `sales.order.cancelled` subscriber; the ephemeral `sales.order.*` WMS enricher-cache invalidator is covered by the same request's `sales.order.updated`.

## Card vs spec differences (rule R4 — the spec wins)

- None found so far.

## Clarifications (spec silent; logged for the reviewer)

- `transitionId` is minted on every path that writes a cancelled status (update, create as cancelled, the undo re-cancel or a restore from deletion as cancelled, the payment and shipment `documentStatusEntryId` writes), not only on the fenced cancel.
- The deferred notification is claimed by the same helper on every confirming path (update, undo restore, payments, shipments), under the row lock that path already holds (`lockOrderForTotalsWrite`, `lockOrderForUndo`, `lockOrdersForPaymentProjection`, `assertShipmentOrderStatusAllowed`).
- A `503` is raised out of `execute` after the commit and the other post-commit effects, so the command bus writes no audit entry for that cancel; the status-change note records it, and the caller's retry is a replay that writes nothing.
- Review fix 3.2: the bus treats any throw from `execute` as a rollback (it drains the queued CRUD side effects and records the operation `rolled_back`), so before the `503` the command flushes its own side effects (`flushCrudSideEffects`, skipped inside a caller's transaction, whose owner flushes or rolls back). The operation record still reads `rolled_back` and no audit entry or undo exists for that cancel; the spec's 503 clarification accepts the audit gap.
- Ephemeral `sales.order.*` subscribers (`wms:invalidate-enricher-cache-sales-order`) do not run for the enqueue-only fenced emit or the replay (spec §10: no subscriber on the caller's path); the same request's `sales.order.updated` CRUD event still invalidates that cache, and a replay changes nothing.
- The optimistic-lock header is checked inside `lockOrderForTotalsWrite`, before the fence; fenced callers do not send it (documented, ordering unchanged).
- Declined in review: a restore from deletion as cancelled mints a new `transitionId` (the card's rule: it re-enters cancelled from a deleted order, whose delete already emitted `sales.order.deleted`); a bulk import with `skipNotifications` that confirms a deferred order drops the owed notification, as a bulk create drops the create notification.
- An order cancelled before this release has no stored `transitionId`; its replay omits it and mints none (the replay writes nothing).
- A redo replays the logged input, fence included; a redo whose fence no longer matches answers `409`.
- An order created as `confirmed` with `suppressStaffNotification` is notified at create (that is its first confirmation).
- The undo snapshot carries both columns; `restoreOrderGraph` writes them only when it recreates a deleted order, `applyOrderSnapshot` leaves them alone.
- Ambient transactions: when `sales.orders.update` runs inside a caller's transaction (`ctx.transactionLifetime`), its em fork joins the outer transaction, so the awaited enqueue of a fenced cancel happens before the outer commit. Checkout's fenced calls run standalone (§7.3); no new mode was added.
- `createModuleEvents` emit returns silently when no event bus is registered; a fenced cancel then answers `200` without an enqueue. Every app registers the bus, so this edge stays as is.
- `data-exit.ts`: the data-exit guard passes with or without the two columns; both were added to `sales:sales_order` allowFields so an export stays complete.
- The `503` retry contract: the caller retries the same request (expected `draft`); the order is then cancelled, so the fence replays the event and answers `409 canceled`. The OpenAPI 503 description says so.

## Decisions

- Step 1.6: the enqueue-only options are typed with `@open-mercato/events/types` `EmitOptions` (which declares `deliverInline`) instead of widening the shared module-emitter `EmitOptions`.
- Pre-commit template drift: `.husky/pre-commit` runs `template:sync:fix`, which would pull main's pre-existing drift (`packages/create-app/template/src/modules/example/__integration__/TC-EXAMPLE-015-specialized-registries.spec.ts`) into every commit; that file is `skip-worktree` in this worktree and stays out of the PR.
- `applyOrderStatusTransitionState` and `notifyStaffOfCreatedOrder` live in `lib/orderLifecycleEvents.ts`, so `commands/payments.ts` and `commands/shipments.ts` can call them without importing `commands/documents.ts`. They were first added as a new `lib/orderStatusTransition.ts`; the Enterprise Contribution Guard blocks new non-test files under `packages/core/src/modules/` for non-core-team authors, so review-fix 3.1 moved them into the existing file.

## Risks

- `commands/documents.ts` is shared with open PRs #12879, #10806, #12437, #9641; `shipments.ts` with #11674 — textual overlap only.
- Split line (R2): past ~850 code lines, stop and split (SA4c-1 fence/replay/transitionId/503, SA4c-2 suppressStaffNotification).

## External References

- none (`--skill-url` not used)
