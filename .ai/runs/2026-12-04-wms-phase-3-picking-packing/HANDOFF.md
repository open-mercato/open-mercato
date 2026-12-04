# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T17:10:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 2 Step 2.1 (next)
**Last commit:** 17de235 — feat(wms): release and cancel pick waves

## What just happened
- Step 1.4 `17de235` is on `feat/wms-phase-3-picking-packing`.
- `wms.inventory.allocate` accepts an optional `buckets` filter and allocates only still-reserved buckets. Omitted, it still allocates every reserved bucket.
- `POST /api/wms/pick-waves/:id/release` locks the wave, allocates reserved order buckets, inserts one open pick task each, and replays `pickTaskIds` for the same idempotency key. A second release without that key is `409 wave_already_released`.
- `POST /api/wms/pick-waves/:id/cancel` cancels a draft with no ledger change, or a released wave whose picks are all `open`, and returns those buckets to reserved.
- `InventoryReservation.order_cancelled_at` is nullable. Release ignores stamped reservations. The column is not accepted by public reserve, allocate, or release.

## Next concrete action
- Step 2.1: assign, start, confirm, and short. Lock order is wave, task, reservations by id, balances by id. Confirm and the picked part of a short relocate onto the pack location. Replay returns the original `movementId`.

## Blockers / open questions
- Wave cancel does not query packing tasks yet. Add that `409 wave_cancel_blocked` guard when `PackingTask` lands in step 3.1. No packing table exists before then.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: pack-location field and wave pages are not yet exercised in a browser. Wave UI is a later step.
- Database/migration state: `Migration20261204160000`, `Migration20261204170000`, and `Migration20261204180000` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
