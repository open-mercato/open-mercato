# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-05T08:35:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 5 Step 5.6 (next)
**Last commit:** 9b30f77 — test(wms): cover order cancellation and label races

## What just happened
- Step 5.5 adds `TC-WMS-P3-INT-09-27-28-29-30-31-32-33-34-35`. Cancelling an order with only open picks releases the reservation and leaves on-hand in place. A done pick beside an open sibling becomes one packing task; ship of that quantity decrements pack on-hand once.
- A short before or after `order_cancelled_at` leaves the picked quantity allocated and blocks undo. A zero short after that stamp releases the reservation and replays a null movement id. Cancellation racing wave release leaves no live pick.
- An allocated reservation with no pick releases and restores that quantity. A reservation with a live pick returns `409 release_blocked_by_wave`.
- The example carrier declines `serviceCode = decline`. A failed label stays `done`, and the retry stores a new request id. A complete request purchases once. An incomplete request stays `requested` and does not buy a second label. Confirm undo after cancellation returns `409 pick_undo_blocked`.

## Next concrete action
- Step 5.6: cover the sales enricher and the pick-pack-ship UI (INT-10, INT-12).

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
