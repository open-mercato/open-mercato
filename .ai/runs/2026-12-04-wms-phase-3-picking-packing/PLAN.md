# Plan — wms-phase-3-picking-packing

**Source spec:** `.ai/specs/2026-04-15-wms-phase-3-picking-packing.md`
**Branch:** `feat/wms-phase-3-picking-packing`
**Base:** `upstream/main` (`738c4db75b`). The fork `origin/main` is an ancestor and 6601 commits behind, so the task branch is cut from upstream.

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Add pack_location_id to warehouse validators, CRUD, and the warehouse form | inline | done | 5020f21 |
| 1 | 1.2 | Reject the pack location in ASN receive | inline | done | 03ed26f |
| 1 | 1.3 | Add wave and pick-task entities, list/detail, and draft CRUD | dispatch | done | be159a7 |
| 1 | 1.4 | Add wave release and cancel, and the allocate bucket filter | dispatch:capable | done | 17de235 |
| 2 | 2.1 | Assign, start, confirm, and short with the ledger, locks, and idempotency keys | dispatch:capable | done | ef0ff46 |
| 2 | 2.2 | Require scan codes to match the task source | dispatch | done | 50b948b |
| 2 | 2.3 | Create the packing task when this wave's picks for the order finish | dispatch:capable | done | f144d86 |
| 2 | 2.4 | Undo confirm, short, and cancel while packing is still open | dispatch:capable | done | 3cac3fe |
| 2 | 2.5 | Apply order cancellation to open picks and picked stock | dispatch:capable | done | f6b90fd |
| 3 | 3.1 | Packing list, detail, start, and complete without moving stock | dispatch | done | 33c8c4c |
| 3 | 3.2 | Sales subscriber creates or claims a shipment and links it | dispatch:capable | done | 46d94a8 |
| 3 | 3.3 | Ship writes type ship and fulfills the reservation portion | dispatch:capable | done | 7031fae |
| 3 | 3.4 | Block delete and item changes after a shipment is claimed | dispatch:capable | done | 0885c1e |
| 4 | 4.1 | Request a label and record printed or failed for that request id | dispatch | done | 210dcf1 |
| 4 | 4.2 | Project fulfillment summary and the picking and packing queues | dispatch | done | f14c0bd |
| 5 | 5.1 | Cover release and confirm idempotency (INT-01, INT-02, INT-03, INT-11) | dispatch | done | 349e1d8 |
| 5 | 5.2 | Cover short, packing complete, and ship (INT-04, INT-05, INT-07, INT-08) | dispatch | done | dbdfe85 |
| 5 | 5.3 | Cover the sales shipment link and claim races (INT-06, INT-16, INT-22, INT-23, INT-24, INT-25) | dispatch:capable | done | edf8fba |
| 5 | 5.4 | Cover pick undo and concurrent packing creation (INT-13 through INT-21, INT-26) | dispatch:capable | done | 987be7a |
| 5 | 5.5 | Cover order cancellation and label races (INT-09, INT-27 through INT-35) | dispatch:capable | done | 9b30f77 |
| 5 | 5.6 | Cover the sales enricher and the pick-pack-ship UI (INT-10, INT-12) | dispatch | done | 76a23dc |

## Goal

A warehouse lead can release reserved sales-order stock into a pick wave, a picker moves that stock onto one pack location, a packer confirms it, and ship is the only command that decrements on-hand. Sales creates the shipment from `wms.packing.completed`.

## Scope

- `packages/core/src/modules/wms` — `Warehouse.pack_location_id`, pick waves, pick tasks, packing tasks, commands, events, queues.
- `packages/core/src/modules/sales` — subscriber on `wms.packing.completed`, `create-for-packing` / `claim-for-packing`, claimed-shipment guards, `_wms.fulfillmentSummary`.
- `packages/core/src/modules/shipping_carriers` — soft-optional subscriber on `wms.packing.label_requested`.
- Integration tests named in the spec's Testing Strategy, in the same change.

## Non-goals

- Movement type `pack`, carton entities, pack-quantity variance, automatic re-waves.
- A `shipping` module or `shipping.shipment.created` / `shipping.shipment.dispatched`.
- Re-emitting `wms.putaway.completed`.
- Wave strategy enums (batch, zone, route).
- Closing issue #388. That issue is the whole WMS module, not this phase.

## Risks

- Confirm must relocate stock, not decrement it. Ship is the only on-hand decrement (INT-03, INT-07).
- One live packing task per `(wave, order)`. A second wave packs only its own picks (INT-19).
- Claimed shipments reject delete and item edits with `409 shipment_claimed` (INT-23, INT-24).
- Order cancel must not strip stock already sitting allocated on the pack location (INT-27, INT-28, INT-30).

## External references

None.

## Implementation Plan

### Phase 1: Pack location and wave release

- **1.1 Add pack_location_id to warehouse validators, CRUD, and the warehouse form.** Nullable UUID on `Warehouse`. The location must be an active staging location in the same warehouse when release runs. Form warns when the selected location already has on-hand. Optimistic `updated_at` stays on the warehouse edit.
- **1.2 Reject the pack location in ASN receive.** `target_staging_location_id` equal to the warehouse pack location returns `409 pack_location_not_inbound`.
- **1.3 Add wave and pick-task entities, list/detail, and draft CRUD.** `PickWave` and `PickTask` with the spec indexes, including the partial unique live-task index. Draft create/update/delete only. Tasks are not publicly created. ACL: `wms.manage_pick_waves`, `wms.execute_picks`.
- **1.4 Add wave release and cancel, and the allocate bucket filter.** `wms.inventory.allocate` gains optional `buckets`. Release allocates only `reserved` order buckets, inserts one task each, and is idempotent on the client key. A second release without that key is `409 wave_already_released`. Cancel is allowed only while every created pick is still `open`.

### Phase 2: Confirm and short

- **2.1 Assign, start, confirm, and short with the ledger, locks, and idempotency keys.** Lock order is wave, task, reservations by id, balances by id. Confirm and the picked part of a short relocate onto the pack location. The short remainder returns to reserved on the source unless `order_cancelled_at` is set. Replay returns the original `movementId`.
- **2.2 Require scan codes to match the task source.** A scan that does not resolve to the task's source location or variant is rejected and writes nothing.
- **2.3 Create the packing task when this wave's picks for the order finish.** Same transaction as the confirm, short, or cancel that makes those picks terminal, and only when picked quantity is positive. Lines reference only that wave's picks.
- **2.4 Undo confirm, short, and cancel while packing is still open.** Compensating pick movement, `movement_attempt` increments, packing task is soft-deleted. `409 pick_undo_blocked` when the remainder or cancelled quantity is no longer reserved on the source, or when packing is `done` or `shipped`.
- **2.5 Apply order cancellation to open picks and picked stock.** `sales.order.cancelled` cancels open picks, releases only reserved buckets, and creates one packing task for already picked quantity. A reservation with a non-cancelled pick returns `409 release_blocked_by_wave`.

### Phase 3: Pack, sales link, and ship

- **3.1 Packing list, detail, start, and complete without moving stock.** Complete sets `quantity_packed` equal to `quantity_picked`, status `done`, and emits `wms.packing.completed` with lines. Complete is not undoable.
- **3.2 Sales subscriber creates or claims a shipment and links it.** `sales.shipments.create-for-packing` or `claim-for-packing`, then `wms.packing-tasks.link-shipment`. Public metadata edits do not clear `wms_packing_task_id`. Replay does not create a second shipment.
- **3.3 Ship writes type ship and fulfills the reservation portion.** Refuses a missing link with `409 shipment_link_missing` and leaves balances unchanged.
- **3.4 Block delete and item changes after a shipment is claimed.** Both created and claimed shipments return `409 shipment_claimed`. A metadata-only update still saves.

### Phase 4: Labels and sales projection

- **4.1 Request a label and record printed or failed for that request id.** Emission of `wms.packing.label_requested` is gated by `wms_integration_shipping_shipments`. A callback for another `labelRequestId` writes nothing. `shipping_carriers` is soft-optional.
- **4.2 Project fulfillment summary and the picking and packing queues.** Sales order detail gains only `_wms.fulfillmentSummary`. Queues show the short warning state.

### Phase 5: Spec integration coverage

- **5.1** through **5.6** land the spec rows WMS-P3-INT-01 through INT-35, including the UI path INT-12. Fixtures use phase 1 reservations and a staging pack location. Unit coverage from the spec's Testing Strategy lands beside the command it locks.

## Decisions

- Branch from `upstream/main`, not `origin/main`, because the fork main cannot be the PR base against `open-mercato/open-mercato`.
- Issue #388 stays open. The spec lists it as related; this run was started from the spec path, not from that issue.
