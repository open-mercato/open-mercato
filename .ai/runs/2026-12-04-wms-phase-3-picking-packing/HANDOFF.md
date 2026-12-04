# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T18:00:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 2 Step 2.4 (next)
**Last commit:** f144d86 — feat(wms): create a packing task when a wave's order picks finish

## What just happened
- Step 2.3 `f144d86` inserts one `PackingTask` and lines for this wave and order inside the confirm, short, or cancel that makes those picks terminal, and only when picked quantity is positive.
- A live packing task for the same wave and order is left in place. An open pick on another wave or another order does not delay it. A zero short writes no packing task.
- Wave cancel returns `409 wave_cancel_blocked` when a packing task exists. Pick cancel of an `in_progress` task returns `409 pick_cancel_requires_open` and writes nothing.

## Next concrete action
- Step 2.4: undo confirm, short, and cancel while this wave's packing task is still `open` or `in_progress`. Soft-delete that task, write the compensating pick movement, and increment `movement_attempt`. `409 pick_undo_blocked` when packing is `done` or `shipped`, or when the reserved remainder is no longer on the source.

## Blockers / open questions
- None for 2.3. Ship is still the only on-hand decrement. Packing list, start, and complete are step 3.1.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: pack-location field and wave pages are not yet exercised in a browser. Wave UI is a later step.
- Database/migration state: `Migration20261204160000` through `Migration20261204190000` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
