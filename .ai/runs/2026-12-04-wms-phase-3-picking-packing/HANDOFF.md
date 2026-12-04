# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T19:55:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 3 Step 3.4 (next)
**Last commit:** 7031fae — feat(wms): ship packed stock and fulfill the reservation

## What just happened
- Step 3.3 adds `POST /api/wms/packing-tasks/:id/ship` and `wms.packing-tasks.ship`.
- Status must be `done`. A missing `sales_shipment_id` returns `409 shipment_link_missing` before any balance write.
- Each live line writes one `ship` movement (`ship:{packingTaskId}:{packingTaskLineId}`), from the pack location to nowhere, reference `so` / the sales order, metadata `packingTaskId`.
- Pack on-hand and allocated fall by `quantity_packed`. Reservation quantity falls by the same amount and becomes `fulfilled` at zero. A reserved remainder on another bucket stays.
- Replay of every stored line key returns the original movement ids and writes nothing, before the status check.
- When this ship makes every packing task `shipped` and no pick is still open or in progress, the wave becomes `completed` and emits `wms.pick_wave.completed`. An open packing task on the same wave leaves it `in_progress`.
- `label_status` is not read or changed. Ship does not load the sales shipment.
- Targeted tests: packing-tasks.ship, packing-tasks, packing-tasks.link-shipment, invalidate-enricher-cache-coverage — 20 passed. Core `yarn typecheck` still reports the pre-existing pick-tasks, pick-waves, and packingShipmentLink errors; the new ship files are not in that list.

## Next concrete action
- Step 3.4: block delete and item changes after a shipment is claimed. Both created and claimed shipments return `409 shipment_claimed`. A metadata-only update still saves.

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
