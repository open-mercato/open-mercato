# Execution plan — r5-sa4d-order-create-undo-lifecycle

**Date:** 2026-12-19
**Branch:** `fix/r5-sa4d-order-create-undo-lifecycle`
**Mode:** Spec-implementation run (step SA4d of the eComm Release 5 re-landing plan, a new card, RL-40)
**Claim run id:** `4bdce0fc-1247-4353-823e-10700f552d5a`
**Source specs:** `.ai/specs/2026-08-14-ecommerce-suite-roadmap.md` ADR-6 "Order lifecycle (D-R5-RM2, D-R5-RM3, D-R5-RM4)"; `.ai/specs/2026-08-14-availability-contract.md` §4.4 "Order lifecycle inverses (D-R5-RM3, step WS1)", §12 "Order lifecycle inverses (step WS1, D-R5-RM3)". Consumers read, not changed: customer-groups §6.5 "Release on delete", SPEC-055 §Order Lifecycle Usage Subscribers.
**Plan card:** `.ai/plans/wave7-parts/SA4d.md` "Card (for plan §9.5)" (primary checkout, untracked); plan §7.3 RL-40, §8 row SA4d. Tracker #13311. Refs #12943 (note 5).
**Owner decisions:** RL-40 / DEC-SA4c-2 = B (create undo and convert undo emit `sales.order.deleted`, the create redo emits `sales.order.revived`). Owner addendum 2026-12-19: this PR also fixes #13306, #13307, #13308 (claimed for SA4d).

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec amendment: roadmap ADR-6, availability §4.4 and §12, dated changelog lines | inline | done | 34efba6098 |
| 2 | 2.1 | Shared order-graph cleanup; create undo removes the delete's child rows, emits sales.order.deleted and clears the index | inline | done | 519743a922 |
| 2 | 2.2 | Convert undo uses the shared cleanup and emits sales.order.deleted | inline | done | 85eeeec8a6 |
| 2 | 2.3 | Create redo emits sales.order.revived and sends no staff notification or sales.order.created | inline | done | ffdf10e912 |
| 2 | 2.4 | Quote conversion emits the lifecycle event of its initial status | inline | done | e53600e361 |
| 3 | 3.1 | Real-Postgres proofs through the real command bus | inline | done | aa42a1c021 |
| 3 | 3.2 | Playwright API spec TC-SALES-R5-SA4d | inline | done | a45cf1ad73 |
| 3 | 3.3 | Events docs row and upgrade-note fragment | inline | done | 97aecc55bb |

## Goal

The audit-log undo of `sales.orders.create` and of `sales.quotes.convert_to_order` behaves like a delete for the order-lifecycle consumers (wms holds, customer-group credit, promotion/code usage): it removes the same child rows the delete removes, emits `sales.order.deleted` after the commit with the delete's payload and options, and clears the query index. The redo of an undone create behaves like the undo of a delete: it emits `sales.order.revived` (plus `.confirmed` / `.cancelled` as today) and neither re-notifies staff nor re-emits `sales.order.created`. A quote conversion emits the lifecycle event of the order's initial status, like a create.

## Scope (paths under `packages/core/src/modules/sales/` unless stated)

- `commands/documents.ts` only for runtime code (Enterprise Contribution Guard: no new runtime file): order-graph cleanup helpers shared by `deleteOrderCommand`, `createOrderCommand.undo` and `convertQuoteToOrderCommand.undo`; `createOrderCommand.execute` replay path; `convertQuoteToOrderCommand.execute` post-commit emit.
- Tests: `commands/__tests__/documents.create-undo-lifecycle.test.ts` (unit, new sibling), `commands/__tests__/documents.create-undo-lifecycle.integration.test.ts` (real PG, new sibling), `__integration__/TC-SALES-R5-SA4d-order-create-undo-lifecycle.spec.ts` (Playwright API).
- Docs: the two specs (step 1.1), `apps/docs/docs/framework/modules/sales/events.mdx`, `upgrade-notes/unreleased/2026-12-19-sales-order-create-undo-lifecycle-events.md`.

## Non-goals

- Any change in `packages/promotions`, `packages/customer-groups`, `wms_sales`, `wms`, `availability`, `packages/checkout`.
- New event ids, payload fields, routes, DI keys, migrations, i18n keys.
- Loosening `assertOrderGraphUndoCurrent` or the audit-log "latest undoable entry" rule.

## Implementation Plan

### Phase 1 — Docs first

#### 1.1 Spec amendment: roadmap ADR-6, availability §4.4 and §12, dated changelog lines
Apply the part file's "Docs prerequisites", adjusted for #13306 (see Deviations): the conversion emits its initial status's event, and the redo of a conversion runs the conversion again and emits what it emits.

### Phase 2 — Code (`commands/documents.ts`)

#### 2.1 Shared order-graph cleanup; create undo removes the delete's child rows, emits sales.order.deleted and clears the index
- Extract from `deleteOrderCommand` three helpers in `documents.ts`: `loadOrderGraphRows` (the delete's child-row read), `deleteOrderGraphRows` (the delete's in-transaction cascade, without removing the header) and `queueOrderGraphDeletionSideEffects` (the delete's post-emit index block). The delete keeps its exact order of operations.
- `createOrderCommand.undo`: inside `withVerifiedOrderGraph`, read the graph rows and run the shared cascade instead of the adjustments/lines-only delete (#13307), then remove the order. After the commit: `emitOrderDeletedEvent(order)`, then the shared index block (no CRUD `events`, so `orderCrudEvents` does not fire `sales.order.deleted` again).
- Nothing is emitted when the order is already gone, when the undo is stale, or when the transaction rolls back.
- `CustomFieldValue` rows: the delete leaves them, so the create undo leaves them too (owner addendum rule; said on #13307). `setRecordCustomFields` reconciles per key, so the redo does not duplicate them.

#### 2.2 Convert undo uses the shared cleanup and emits sales.order.deleted
- `convertQuoteToOrderCommand.undo`: the removal of the converted order uses `loadOrderGraphRows` + `deleteOrderGraphRows` (adds the order's notes and the order creation-key mark, which the delete has). Its existing `CustomFieldValue` removal stays (preserve behaviour).
- After the commit, when `removedOrder` is set: `await emitOrderDeletedEvent(removedOrder)` before the existing `queueConvertedOrderIndex(ctx, "deleted", removedOrder)`. The branch without `orderSnapshot` is unchanged.

#### 2.3 Create redo emits sales.order.revived and sends no staff notification or sales.order.created
- `createOrderCommand.execute`: `emitOrderLifecycleEventsForTransition({ order, previousStatus: null, restoredFromDeletion: replayingCreate })`.
- When `replayingCreate`: skip `notifyStaffOfCreatedOrder` and pass no `events` to the order's `emitCrudSideEffects` (index only) (#13308). A legacy log entry without `after` still redoes as a fresh create (unchanged).

#### 2.4 Quote conversion emits the lifecycle event of its initial status
- `runConversion`: `applyOrderStatusTransitionState(order, { previousStatus: null, nextStatus: order.status })` (mints the cancellation `transitionId` for a cancelled conversion, as the create does).
- After the commit: `emitOrderLifecycleEventsForTransition({ order, previousStatus: null })` — inside the `deferAfterTransactionCommit` callback on the caller-transaction path (quote accept), after the index side effect on both paths (#13306). A draft conversion emits nothing new; the redo re-runs `execute`, so it emits the same.

### Phase 3 — Proofs and docs

#### 3.1 Real-Postgres proofs through the real command bus
New `commands/__tests__/documents.create-undo-lifecycle.integration.test.ts` (same harness as `documents.creation-key.integration.test.ts`, `emitSalesEvent` as a `jest.fn`): cases a–h of the prompt, plus #13306 (confirmed conversion → `confirmed`; undo → `deleted`; redo → `confirmed`), #13307 (tag + custom field value → undo → no tag rows; redo → back), #13308 (one `sales.order.created` CRUD event and one staff notification across create → undo → redo).

#### 3.2 Playwright API spec TC-SALES-R5-SA4d
`__integration__/TC-SALES-R5-SA4d-order-create-undo-lifecycle.spec.ts`, modelled on `wms_sales/__integration__/TC-WMS-045-order-delete-revive-holds.spec.ts`.

#### 3.3 Events docs row and upgrade-note fragment

## Deviations / clarifications (prompt vs spec vs code)

- Part-file docs text says "The redo of a conversion runs the conversion again and emits nothing". With #13306 in scope the conversion emits its initial status's event, so its redo emits that too. The spec text says so instead.
- #13307 asks for the "create with a tag, an address, a note and a custom field value" real-PG case. `sales.orders.create` writes tags and custom field values only; an address or note added afterwards changes the graph, so `assertOrderGraphUndoCurrent` refuses the undo (existing rule, not loosened). The real-PG case covers tag + custom field value; the shared cascade covers addresses, notes, shipments and payments for free; the unit test proves the cascade runs on the create undo.
- `CustomFieldValue`: the delete leaves them, so the create undo leaves them (owner addendum). The convert undo already removed them before this PR and keeps doing so.
- The convert undo keeps its order-only index side effect (`queueConvertedOrderIndex`), as the prompt says.

## Risks

- Three existing consumers move stock, credit and promotion usage on a staff undo path. They are state-based and already proven on the delete path.
- Textual overlap with open PRs #10806, #13109, #13275, #12879 on `documents.ts`.

## External References

None (`--skill-url` not passed).
