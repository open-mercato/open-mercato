# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-05T07:40:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 5 Step 5.5 (next)
**Last commit:** 987be7a — fix(wms): replay pick undo from the stored command input

## What just happened
- Step 5.4 adds `TC-WMS-P3-INT-13-14-15-17-18-19-20-21-26`. Confirm and short undo keep the first movement, increment `movement_attempt`, and a later confirm or short writes a new movement. Packing complete has no undo token. Undo after packing is done returns `409 pick_undo_blocked` and leaves the linked shipment.
- Two confirms of the last picks on one wave create one packing task. Complete racing confirm undo has one winner. A short remainder picked on a second wave blocks short undo and leaves both packing tasks.
- Cancel undo while packing is open soft-deletes it and a later confirm creates a new task. Cancel undo after packing is done, or after another wave confirms that quantity, returns `409 pick_undo_blocked`.
- Audit undo stores the command body under `__redoInput`. Pick undo now reads that envelope. Custom WMS POST routes return `x-om-operation` when the command is undoable.

## Next concrete action
- Step 5.5: cover order cancellation and label races (INT-09, INT-27 through INT-35).

## Blockers / open questions
- WMS inventory reservation and movement `idempotency_key` columns are on the entities and still have no migration. `yarn db:generate` keeps offering that migration plus a warehouse-assignment foreign-key rename. Do not fold it into a later step by accident; add it on its own when the branch is migrated.
- A wave that completes with no packing task (every pick short or cancelled at quantity 0) still does not emit `wms.pick_wave.completed`. Ship emits that event only when ship itself changes the wave to `completed`.
- A label purchase without a complete address, package list, and provider stays `requested` (`ambiguous` claim). It is not a carrier decline, so request-label will not mint a new id until something marks the current one failed.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: picking and packing queues and the sales fulfillment summary have not been exercised in a browser. INT-12 is step 5.6.
- Database/migration state: `Migration20261204160000` through `Migration20261204190000`, `Migration20261204180913_sales`, and `Migration20261204203000_shipping_carriers` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.
- The worktree `node_modules` is a real install, not a symlink to the main checkout. Keep it that way so `@open-mercato/core` resolves to this branch. Pre-commit `tsx` needs `TMPDIR=/tmp` because the cezar temp path is longer than the macOS socket limit.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
