# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T17:10:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 2 Step 2.5 (next)
**Last commit:** 3cac3fe — feat(wms): undo confirm, short, and cancel while packing is open

## What just happened
- Step 2.4 `3cac3fe` undoes confirm, short, and cancel while this wave's packing task for the order is absent or still `open` / `in_progress`.
- Confirm and short undo write a compensating `pick` movement, return the pick to `open` with `quantity_picked` 0, and increment `movement_attempt`. A zero short writes no movement. Cancel undo reallocates the reserved quantity and does not increment the attempt.
- The same transaction soft-deletes that packing task and its lines. `409 pick_undo_blocked` when packing is `done` or `shipped`, when `order_cancelled_at` is set, or when the short remainder or cancelled quantity is no longer reserved on the source. Nothing is written in those cases.

## Next concrete action
- Step 2.5: apply `sales.order.cancelled` to open picks and picked stock. Cancel open picks, release only reserved buckets, and create one packing task for quantity already picked. A reservation with a non-cancelled pick returns `409 release_blocked_by_wave`.

## Blockers / open questions
- None for 2.4. Ship is still the only on-hand decrement. Packing list, start, and complete are step 3.1.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: pack-location field and wave pages are not yet exercised in a browser. Wave UI is a later step.
- Database/migration state: `Migration20261204160000` through `Migration20261204190000` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
