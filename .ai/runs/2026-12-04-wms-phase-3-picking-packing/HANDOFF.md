# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T20:45:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 5 Step 5.1 (next)
**Last commit:** f14c0bd — feat(wms): project fulfillment summary and the pick and pack queues

## What just happened
- Step 4.2 adds `wms.sales-order-fulfillment`. It runs after the inventory enricher, sets `cacheableOnListHit: false`, and is not read-through cached.
- Sales order detail gains `_wms.fulfillmentSummary` only: `waveStatus`, `pickedQuantity`, `packedQuantity`, `shippedQuantity`. Cancelled picks are excluded. Earlier `_wms` fields stay.
- `/backend/wms/picking` lists pick tasks. A short task uses the warning status token. Confirm, short, and start are row actions.
- `/backend/wms/packing` lists packing tasks. Ship and request-label stay hidden until a sales shipment is linked.

## Next concrete action
- Step 5.1: cover release and confirm idempotency (INT-01, INT-02, INT-03, INT-11).

## Blockers / open questions
- WMS inventory reservation and movement `idempotency_key` columns are on the entities and still have no migration. `yarn db:generate` keeps offering that migration plus a warehouse-assignment foreign-key rename. Do not fold it into a later step by accident; add it on its own when the branch is migrated.
- A wave that completes with no packing task (every pick short or cancelled at quantity 0) still does not emit `wms.pick_wave.completed`. Ship emits that event only when ship itself changes the wave to `completed`.
- A label purchase without a complete address, package list, and provider stays `requested` (`ambiguous` claim). It is not a carrier decline, so request-label will not mint a new id until something marks the current one failed.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: picking and packing queues and the sales fulfillment summary have not been exercised in a browser. INT-12 is step 5.6.
- Database/migration state: `Migration20261204160000` through `Migration20261204190000`, `Migration20261204180913_sales`, and `Migration20261204203000_shipping_carriers` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
