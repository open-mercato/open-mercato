# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T20:05:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 4 Step 4.2 (next)
**Last commit:** 210dcf1 — feat(wms): request a packing label and record printed or failed

## What just happened
- Step 4.1 adds `POST /api/wms/packing-tasks/:id/request-label` behind `wms.print_labels`.
- From `none` or `failed`, and only when packing is `done` or `shipped` and a sales shipment is linked, it stores a new `label_request_id`, sets `requested`, and emits `wms.packing.label_requested` once.
- `wms_integration_shipping_shipments` gates that emission. Off returns `409 label_integration_disabled` and leaves `label_status` unchanged. From `requested` or `printed` the stored id is replayed and nothing is emitted.
- `mark-label-printed` and `mark-label-failed` are system commands. A different `labelRequestId`, or any other label status, writes nothing. Failed does not change packing status.
- `shipping_carriers` subscribes softly. It no-ops when the WMS commands or the shipping service are absent. The claim owner purchases once. An in-flight conflict or an ambiguous error leaves the request `requested`. A confirmed no-purchase calls mark-failed.

## Next concrete action
- Step 4.2: project fulfillment summary and the picking and packing queues. Sales order detail gains only `_wms.fulfillmentSummary`. Queues show the short warning state.

## Blockers / open questions
- WMS inventory reservation and movement `idempotency_key` columns are on the entities and still have no migration. `yarn db:generate` keeps offering that migration plus a warehouse-assignment foreign-key rename. Do not fold it into a later step by accident; add it on its own when the branch is migrated.
- A wave that completes with no packing task (every pick short or cancelled at quantity 0) still does not emit `wms.pick_wave.completed`. Ship emits that event only when ship itself changes the wave to `completed`.
- A label purchase without a complete address, package list, and provider stays `requested` (`ambiguous` claim). It is not a carrier decline, so request-label will not mint a new id until something marks the current one failed.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: pack-location field and wave pages are not yet exercised in a browser. Wave UI is a later step.
- Database/migration state: `Migration20261204160000` through `Migration20261204190000`, `Migration20261204180913_sales`, and `Migration20261204203000_shipping_carriers` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
