# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T19:10:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 3 Step 3.3 (next)
**Last commit:** 46d94a8 — feat(sales): link a completed packing task to one shipment

## What just happened
- Step 3.2 adds `SalesShipment.wms_packing_task_id` and the partial unique index.
- `sales.shipments.create-for-packing` inserts one shipment for the packing task, or returns the existing non-deleted shipment without changing fulfilled quantities.
- `sales.shipments.claim-for-packing` sets the column when the shipment version still matches. The same packing task id is success without a version check. A different id is `409 shipment_already_linked`.
- `wms.packing-tasks.link-shipment` stores the id when it is null. The same id is success. A different id, or an id already stored on another live packing task, is `409 shipment_already_linked` and writes nothing.
- The sales subscriber on `wms.packing.completed` claims one matching hand-created shipment or creates one, then links it. Replay links the owned shipment and does not insert another. Public create and metadata update do not write or clear the column.
- No match that fits records `metadata.linkBlockReason = quantity_exceeds_remaining`. More than one match records `ambiguous_shipment`.
- `yarn db:generate` also emitted an unrelated forms index drop and the pre-existing WMS idempotency columns. Those were discarded again. The sales snapshot gained the new column and index.

## Next concrete action
- Step 3.3: ship writes movement type `ship` and fulfills the reservation portion. A missing `sales_shipment_id` returns `409 shipment_link_missing` and leaves balances unchanged.

## Blockers / open questions
- WMS inventory reservation and movement `idempotency_key` columns are on the entities and still have no migration. `yarn db:generate` keeps offering that migration plus a warehouse-assignment foreign-key rename. Do not fold it into a later step by accident; add it on its own when the branch is migrated.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: pack-location field and wave pages are not yet exercised in a browser. Wave UI is a later step.
- Database/migration state: `Migration20261204160000` through `Migration20261204190000` and `Migration20261204180913_sales` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
