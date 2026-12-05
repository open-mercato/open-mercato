# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-05T00:30:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 5 Step 5.4 (next)
**Last commit:** edf8fba — test(wms): cover shipment link and claim races

## What just happened
- Step 5.3 adds `TC-WMS-P3-INT-06-16-22-23-24-25`. Completing packing creates one sales shipment, sets `wms_packing_task_id`, and a second link plus create-for-packing returns that same shipment.
- A hand-created shipment for the packed quantity is claimed. Fulfilled quantity does not increase again. A second packing task for the remainder gets its own shipment.
- Pausing the first link lets a metadata update land without changing fulfilled quantity. The second task does not take that shipment, and the first link then stores it.
- Delete and item replacement return `409 shipment_claimed` for both a created and a claimed shipment. A notes update still saves. Ship then decrements pack on-hand once and leaves fulfilled quantity in place. Delete racing ship does the same.
- Editing a matching shipment's items before packing completes leaves it unclaimed. Ship returns `409 shipment_link_missing` and pack balances stay.

## Next concrete action
- Step 5.4: cover pick undo and concurrent packing creation (INT-13 through INT-21, INT-26).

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
