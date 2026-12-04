# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T19:31:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 4 Step 4.1 (next)
**Last commit:** 0885c1e — feat(sales): reject delete and item changes on a claimed shipment

## What just happened
- Step 3.4 guards `sales.shipments.delete` and `sales.shipments.update`.
- Delete locks the shipment row. A set `wms_packing_task_id` returns `409 shipment_claimed` before any item or fulfilled-quantity write.
- Update locks and re-reads that column only when submitted items differ in order line or quantity. The same 409 writes nothing, including notes sent in the same request.
- Notes, tracking, dictionary status, and metadata still save when items are omitted or match, including `2` against stored `2.00`. The column is not cleared.
- Created and claimed shipments are the same guard: both commands set the column.
- Targeted tests: shipments.packing-link (11), plus service-lines, optimistic-lock, order cancellation, and undo — 37 passed across the five files.

## Next concrete action
- Step 4.1: request a label and record printed or failed for that request id. Emission of `wms.packing.label_requested` is gated by `wms_integration_shipping_shipments`. A callback for another `labelRequestId` writes nothing. `shipping_carriers` is soft-optional.

## Blockers / open questions
- WMS inventory reservation and movement `idempotency_key` columns are on the entities and still have no migration. `yarn db:generate` keeps offering that migration plus a warehouse-assignment foreign-key rename. Do not fold it into a later step by accident; add it on its own when the branch is migrated.
- A wave that completes with no packing task (every pick short or cancelled at quantity 0) still does not emit `wms.pick_wave.completed`. Ship emits that event only when ship itself changes the wave to `completed`.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: pack-location field and wave pages are not yet exercised in a browser. Wave UI is a later step.
- Database/migration state: `Migration20261204160000` through `Migration20261204190000` and `Migration20261204180913_sales` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
