# Notify — 2026-12-04-wms-phase-3-picking-packing

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-04T14:55:42Z — run started
- Brief: Implement the spec at .ai/specs/2026-04-15-wms-phase-3-picking-packing.md
- External skill URLs: none
- Engine: om-auto-create-pr-loop (steps: 21, --loop: no)
- Base branch decision: cut from upstream/main at 738c4db75b. origin/main is an ancestor and 6601 commits behind, so it is not the PR base.
- Issue #388 (feat: WMS module) is related in the spec and is not the subject of this run.

## 2026-12-04T15:05:00Z — blocker
- Draft PR opened: https://github.com/open-mercato/open-mercato/pull/11674
- Atomic claim did not acquire. Creating a git commit on `open-mercato/open-mercato` returns HTTP 404. Authenticated user `mkadziolka` has `pull: true` and `push: false` on that repo.
- No `in-progress` label, assignee, or claim comment was posted. Implementation has not started.

## 2026-12-04T15:20:00Z — claim on fork, step 1.1 in the worktree
- Lock acquired: `mkadziolka/open-mercato` `refs/om-locks/pr-11674` @ `9430eedda665fa681d14021db04901e5139a6817`, run `20ede4b6-e9c1-44dd-8314-8c9d1888bc8a`.
- Comment: https://github.com/open-mercato/open-mercato/pull/11674#issuecomment-7415297159
- Upstream assignee and `in-progress` returned 403.
- Step 1.1 is uncommitted. Validator and warehouse-dialog tests passed. Command tests cannot import `@open-mercato/kms-driver-vault/client`.

## 2026-12-04T15:30:00Z — step 1.1 landed
- Commit `5020f21` stores `pack_location_id`, rejects a non-staging location on update, and adds the warehouse edit field with an on-hand warning.
- Targeted tests: validators, WarehouseEditDialog, configuration.primaryWarehouse, configuration.packLocation — all passed.
- Next: step 1.2, reject that location in ASN receive.

## 2026-12-04T15:40:00Z — step 1.2 landed
- Commit `03ed26f` makes ASN receive return `409 pack_location_not_inbound` when the target is the warehouse pack location. No stock is written.
- Targeted tests: asn-receive-serial and asn-receive-putaway-lock passed (13).
- Next: step 1.3, pick wave and pick task entities with draft CRUD.

## 2026-12-04T16:00:00Z — step 1.3 landed
- Commit `be159a7` adds `PickWave` and `PickTask`, draft-only wave CRUD, list/detail routes, and ACL `wms.manage_pick_waves` / `wms.execute_picks`.
- Targeted tests: pick-waves.draft, featureGuard, setup, validators — 67 passed.
- `yarn db:generate` also emitted an unrelated forms drop and pre-existing idempotency columns. Those were discarded. The snapshot gained only the two new tables.
- Next: step 1.4, wave release and cancel, and the allocate bucket filter.

## 2026-12-04T16:10:00Z — step 1.4 landed
- Commit `17de235` releases a draft wave into open pick tasks and cancels a wave whose picks are still open.
- `wms.inventory.allocate` gained an optional `buckets` filter.
- Next: step 2.1, assign, start, confirm, and short.

## 2026-12-04T17:30:00Z — step 2.1 landed
- Commit `ef0ff46` adds assign, start, confirm, and short.
- Confirm and the picked part of a short relocate onto the pack location. Replay returns the original movement id. A zero short writes no movement.
- Targeted tests: pick-tasks, featureGuard, invalidate-enricher-cache-coverage — 53 passed.
- Next: step 2.2, scan codes must match the task source.

## 2026-12-04T17:40:00Z — step 2.2 landed
- Commit `50b948b` rejects a confirm or short scan that does not match the task source location or lot. Nothing is written.
- Targeted tests: pick-tasks — 13 passed.
- Next: step 2.3, create the packing task when this wave's picks for the order finish.

## 2026-12-04T18:00:00Z — step 2.3 landed
- Commit `f144d86` creates one packing task for the wave and order when confirm, short, or cancel makes those picks terminal and the picked quantity is positive.
- Lines reference only that wave's picks with a positive picked quantity. A second live task for the same wave and order is not inserted.
- Wave cancel is blocked while a packing task exists.
- Targeted tests: pick-tasks, pick-wave-release, invalidate-enricher-cache-coverage — 28 passed.
- Next: step 2.4, undo confirm, short, and cancel while packing is still open.

## 2026-12-04T17:10:00Z — step 2.4 landed
- Commit `3cac3fe` undoes confirm, short, and cancel while this wave's packing task is still open or in progress.
- Compensating pick movement keeps the original row. `movement_attempt` increments on confirm and short undo. Packing task and lines are soft-deleted. `409 pick_undo_blocked` when packing is done or shipped, the order is cancelled, or the reserved quantity is gone.
- Targeted tests: pick-tasks and featureGuard — 64 passed.
- Next: step 2.5, apply order cancellation to open picks and picked stock.

## 2026-12-04T18:15:00Z — step 3.1 landed
- Commit `33c8c4c` adds packing list and detail, start, and complete. Complete sets `quantity_packed` from `quantity_picked`, status `done`, and emits `wms.packing.completed`. Balances stay put. Complete is not undoable.
- A packed quantity in the body is `422 packing_quantity_not_accepted`. Start of a non-open task is `409 packing_not_open`. Complete outside `in_progress` is `409 packing_not_in_progress`.
- `wms.manage_packing` is granted to operator and supervisor.
- Targeted tests: packing-tasks, featureGuard, setup, invalidate-enricher-cache-coverage — 60 passed.
- Plan row 2.5 was still `todo` after its docs commit. It is now `f6b90fd`.
- Next: step 3.2, sales subscriber creates or claims a shipment and links it.

## 2026-12-04T19:10:00Z — step 3.2 landed
- Commit `46d94a8` creates or claims one sales shipment from `wms.packing.completed` and links it with `wms.packing-tasks.link-shipment`.
- Public metadata edits do not clear `wms_packing_task_id`. Replay returns the existing shipment and does not insert another or change fulfilled quantities again.
- Targeted tests: packingShipmentLink, shipments.packing-link, packing-tasks.link-shipment, registration, packing-tasks — 34 passed, then 20 after the emit tweak.
- `yarn db:generate` again emitted the unrelated forms drop and the pre-existing WMS idempotency migration. Both were discarded. Sales snapshot gained only `wms_packing_task_id` plus index, with a small collation rewrite from the generator.
- Next: step 3.3, ship writes type `ship` and fulfills the reservation portion.

## 2026-12-04T19:55:00Z — step 3.3 landed
- Commit `7031fae` ships a done packing task: one `ship` movement per line, pack on-hand and allocated fall, and the reservation is fulfilled at zero.
- Missing `sales_shipment_id` is `409 shipment_link_missing` and leaves balances unchanged. Replay of `ship:{task}:{line}` returns the original movement ids and writes nothing.
- The wave becomes `completed` and emits `wms.pick_wave.completed` only when every packing task is shipped. `label_status` is ignored.
- Targeted tests: packing-tasks.ship plus the packing and enricher-cache suites — 20 passed.
- Next: step 3.4, block delete and item changes after a shipment is claimed.

## 2026-12-04T19:31:00Z — step 3.4 landed
- Commit `0885c1e` locks the shipment row and returns `409 shipment_claimed` for delete, and for an update whose items differ in order line or quantity, when `wms_packing_task_id` is set. Created and claimed shipments share that column.
- The rejection writes nothing, so fulfilled quantities stay. Notes, tracking, dictionary status, and metadata still save when items are omitted or match the stored lines and quantities. The column stays.
- Targeted tests: shipments.packing-link, shipments.service-lines, optimistic-lock, orderCancellation.bypass-guard, shipments.undo — 37 passed.
- Next: step 4.1, request a label and record printed or failed for that request id.

## 2026-12-04T20:05:00Z — step 4.1 landed
- Commit `210dcf1` requests a label for a done or shipped packing task that already has a sales shipment.
- The shipping toggle gates emission of `wms.packing.label_requested`. A replay of `requested` or `printed` returns the stored id and emits nothing. A callback whose `labelRequestId` is not current writes nothing.
- `shipping_carriers` claims the request once and calls mark-printed or mark-failed. It no-ops when those commands or the shipping service are absent. An ambiguous carrier response stays `requested`.
- Targeted tests: packing-tasks.request-label, featureGuard, setup, wmsIntegrationToggles, invalidate-enricher-cache-coverage, label-purchase, wms-packing-label-requested — 74 passed.
- Next: step 4.2, project fulfillment summary and the picking and packing queues.

## 2026-12-04T20:45:00Z — step 4.2 landed
- Commit `f14c0bd` adds `_wms.fulfillmentSummary` on sales order detail. Sums skip cancelled picks. Sales columns and the earlier `_wms` stock fields stay.
- The projection is not list-cacheable and is not read-through cached, so a pick or pack status change is visible on the next read.
- `/backend/wms/picking` and `/backend/wms/packing` are the queues. Short picks use the warning status token. Ship stays hidden until a shipment is linked.
- Targeted tests: fulfillmentSummary, queueStatusFilter, fulfillmentQueueStatus, enrichers.fulfillment, enrichers.read-through-cache, sales-order stock widget, useWmsInventoryMutationAccess — 31 passed.
- Next: step 5.1, cover release and confirm idempotency (INT-01, INT-02, INT-03, INT-11).

## 2026-12-04T21:30:00Z — step 5.1 landed
- Commit `349e1d8` covers INT-01, INT-02, INT-03, and INT-11 in `TC-WMS-P3-INT-01-02-03-11`.
- Release of two reserved orders creates one task per bucket, allocates those buckets, and replays the same key. A release without that key is `409 wave_already_released`. An order with no reservation is `422 order_not_reserved` and writes nothing.
- Confirm relocates on-hand to the pack location, leaves the total unchanged, and a retry returns the original movement id. A `wms.view` caller is rejected for release, confirm, ship, and request-label.
- `a7a1a94` unblocks the app typecheck so the ephemeral production build can start.
- Ephemeral Playwright: `yarn test:integration:ephemeral --filter TC-WMS-P3-INT-01-02-03-11` — 4 passed.
- Next: step 5.2, cover short, packing complete, and ship (INT-04, INT-05, INT-07, INT-08).

## 2026-12-04T23:20:00Z — step 5.2 landed
- Commit `dbdfe85` covers INT-04, INT-05, INT-07, and INT-08 in `TC-WMS-P3-INT-04-05-07-08`.
- A short relocates the picked quantity onto the pack location, reserves the remainder on the source, and leaves a single short task. Packing complete keeps balances unchanged. Ship fulfills the reservation and writes one `ship` movement.
- A product line shrunk below the packed quantity stays unlinked. Ship returns `409 shipment_link_missing` and leaves balances unchanged.
- Ephemeral Playwright: `yarn test:integration:ephemeral TC-WMS-P3-INT-04-05-07-08` — 4 passed.
- Next: step 5.3, cover the sales shipment link and claim races (INT-06, INT-16, INT-22, INT-23, INT-24, INT-25).

## 2026-12-05T00:30:00Z — step 5.3 landed
- Commit `edf8fba` covers INT-06, INT-16, INT-22, INT-23, INT-24, and INT-25 in `TC-WMS-P3-INT-06-16-22-23-24-25`.
- The subscriber creates one shipment and a second link plus create-for-packing returns it. A matching hand-created shipment is claimed without raising fulfilled quantity again, and the next packing task cannot store that shipment id.
- A metadata update during the first link does not change fulfilled quantity. The second task gets its own shipment, then the first link completes.
- Delete and item changes return `409 shipment_claimed` for created and claimed shipments. Notes still save. Ship, including a delete racing it, decrements pack on-hand once and leaves fulfillment in place.
- An item edit that lands before claim leaves `wms_packing_task_id` unset. Ship returns `409 shipment_link_missing` and pack balances stay.
- Ephemeral Playwright: `yarn test:integration:ephemeral TC-WMS-P3-INT-06-16-22-23-24-25` — 6 passed.
- Next: step 5.4, cover pick undo and concurrent packing creation (INT-13 through INT-21, INT-26).

## 2026-12-05T07:40:00Z — step 5.4 landed
- Commit `987be7a` covers INT-13 through INT-21 and INT-26 in `TC-WMS-P3-INT-13-14-15-17-18-19-20-21-26`.
- Confirm and short undo keep the original movement, raise `movement_attempt`, and the next confirm or short writes a new movement id. Packing complete issues no undo token. Undo after packing is done returns `409 pick_undo_blocked` and leaves the linked shipment.
- Concurrent confirms of one order's last two picks create one packing task. Complete racing confirm undo has a single winner. A remainder picked on a second wave blocks short undo. Cancel undo reopens the pick while packing is open, and is blocked once packing is done or another wave has confirmed that quantity.
- Pick undo now reads `__redoInput` from the audit envelope, and custom WMS writes return `x-om-operation` when the command can be undone.
- Ephemeral Playwright: `yarn test:integration:ephemeral TC-WMS-P3-INT-13-14-15-17-18-19-20-21-26` — 9 passed. Pick undo unit tests — 8 passed.
- Next: step 5.5, cover order cancellation and label races (INT-09, INT-27 through INT-35).

## 2026-12-05T08:35:00Z — step 5.5 landed
- Commit `9b30f77` covers INT-09 and INT-27 through INT-35 in `TC-WMS-P3-INT-09-27-28-29-30-31-32-33-34-35`.
- Order cancellation releases open picks and leaves a picked quantity allocated until ship. Short undo after the stamp returns `409 pick_undo_blocked`. A zero short releases the reservation and replays a null movement. Cancellation racing release leaves no live pick.
- Release of an allocated reservation with no pick restores availability. A live pick returns `409 release_blocked_by_wave`.
- The example carrier declines service code `decline`, so a failed label can be retried with a new request id. A complete request purchases once, and an incomplete request stays pending.
- Ephemeral Playwright: `yarn test:integration:ephemeral TC-WMS-P3-INT-09-27-28-29-30-31-32-33-34-35` — 10 passed.
- Next: step 5.6, cover the sales enricher and the pick-pack-ship UI (INT-10, INT-12).

## 2026-12-05T10:35:00Z — step 5.6 landed
- Commit `76a23dc` covers INT-10 and INT-12 in `TC-WMS-P3-INT-10-12`.
- The sales order columns stay put. `_wms.fulfillmentSummary` moves from released through packed to shipped, and earlier `_wms` fields stay.
- The picking queue shows the warning token on a short. Ship stays hidden until the packing row is linked, then the shipped filter shows the row.
- A short pack was not creating a shipment: the linker called `commandRegistry.get` and missed the lazy sales command. It now `load`s the command. The packing list cache is invalidated when the link is written outside the command bus, so the queue leaves Missing.
- Ephemeral Playwright: `yarn test:integration:ephemeral TC-WMS-P3-INT-10-12` — 2 passed.
- Next: the validation gate and review. Do not close issue 388.
