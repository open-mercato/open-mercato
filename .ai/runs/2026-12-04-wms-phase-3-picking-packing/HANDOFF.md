# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T17:40:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 2 Step 2.3 (next)
**Last commit:** 50b948b — feat(wms): reject pick scans that miss the task source

## What just happened
- Step 2.1 `ef0ff46` assigns, starts, confirms, and shorts. Confirm relocates onto the pack location. Replay returns the original movement id. A zero short writes no movement.
- Step 2.2 `50b948b` rejects a location or lot scan that does not resolve to the task source with `409 location_mismatch` or `409 lot_mismatch` and writes nothing. Omitted scans are still accepted.
- Packing-task creation is not in these commands yet.

## Next concrete action
- Step 2.3: create this wave's packing task in the same transaction as the confirm, short, or cancel that makes every pick for that order terminal, and only when picked quantity is positive.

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
