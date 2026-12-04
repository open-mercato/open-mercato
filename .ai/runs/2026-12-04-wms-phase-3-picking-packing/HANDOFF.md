# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T17:30:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 2 Step 2.2 (next)
**Last commit:** ef0ff46 — feat(wms): assign, start, confirm, and short pick tasks

## What just happened
- Step 2.1 `ef0ff46` is on `feat/wms-phase-3-picking-packing`.
- Assign, start, confirm, and short lock the wave, then the task, then the reservation, then balances by id.
- Confirm relocates the full requested quantity onto the pack location. On-hand total is unchanged. Replay of the same attempt returns the original `movementId`.
- A short moves only the picked quantity. The remainder returns to reserved unless `order_cancelled_at` is set, in which case that remainder is released and `reservation.quantity` falls by it. A zero short writes no movement and replays a null movement id.
- Scan codes are accepted and not checked yet. That is step 2.2. Packing-task creation is step 2.3.

## Next concrete action
- Step 2.2: require `locationCode` and `lotNumber` to resolve to the task source. A mismatch writes nothing.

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
