# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T18:00:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 3 Step 3.2 (next)
**Last commit:** 33c8c4c — feat(wms): complete packing without moving stock

## What just happened
- Step 3.1 adds packing list and detail, plus start and complete.
- Start moves `open` to `in_progress`. Complete requires `in_progress`, sets every live line `quantity_packed` equal to `quantity_picked`, sets status `done`, and emits `wms.packing.completed` with lines. A packed quantity in the body is `422 packing_quantity_not_accepted`.
- Complete does not move stock, does not create a shipment, and is not undoable. The command locks the wave before the packing task.
- `wms.manage_packing` is on the operator and supervisor roles. The plan row for 2.5 was still `todo` after its docs commit; it is now `f6b90fd`.

## Next concrete action
- Step 3.2: sales subscriber creates or claims a shipment and links it. `sales.shipments.create-for-packing` or `claim-for-packing`, then `wms.packing-tasks.link-shipment`. Public metadata edits do not clear `wms_packing_task_id`. Replay does not create a second shipment.

## Blockers / open questions
- None for 3.1. Ship is still the only on-hand decrement.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: pack-location field and wave pages are not yet exercised in a browser. Wave UI is a later step.
- Database/migration state: `Migration20261204160000` through `Migration20261204190000` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored. Generate was run again after the packing routes so local entity ids include `wms:packing_task`.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
