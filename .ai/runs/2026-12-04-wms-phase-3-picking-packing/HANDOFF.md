# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T17:40:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 3 Step 3.1 (next)
**Last commit:** f6b90fd — feat(wms): cancel open picks when the sales order is cancelled

## What just happened
- Step 2.5 applies `sales.order.cancelled` to open picks and picked stock.
- Open picks are cancelled, deallocated back to reserved, then that reserved quantity is released. On-hand stays put. Already picked stock stays allocated on the pack location.
- One packing task is created for picked quantity once every pick of that wave for the order is terminal. A replay does not insert a second task.
- `wms.inventory.release` returns `409 release_blocked_by_wave` and writes nothing while a non-cancelled pick exists. A reservation with no live pick still uses today's release and stamps `order_cancelled_at`.

## Next concrete action
- Step 3.1: packing list, detail, start, and complete without moving stock. Complete sets `quantity_packed` equal to `quantity_picked`, status `done`, and emits `wms.packing.completed` with lines. Complete is not undoable.

## Blockers / open questions
- None for 2.5. Ship is still the only on-hand decrement. Sales shipment link is step 3.2.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: pack-location field and wave pages are not yet exercised in a browser. Wave UI is a later step.
- Database/migration state: `Migration20261204160000` through `Migration20261204190000` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
