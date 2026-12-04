# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T23:20:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 5 Step 5.3 (next)
**Last commit:** dbdfe85 — test(wms): cover short, packing complete, and ship

## What just happened
- Step 5.2 adds `TC-WMS-P3-INT-04-05-07-08`. A short of 2 from 5 relocates the picked quantity onto the pack location, returns the remainder to reserved on the source, and does not insert another pick.
- Completing packing sets status `done` and the packed lines, and leaves balances unchanged.
- Ship drops pack on-hand and allocated, fulfills the reservation, and writes one `ship` movement from the pack location.
- Shrinking the product line below the packed quantity leaves the packing task unlinked. Ship then returns `409 shipment_link_missing` and writes nothing.

## Next concrete action
- Step 5.3: cover the sales shipment link and claim races (INT-06, INT-16, INT-22, INT-23, INT-24, INT-25).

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
