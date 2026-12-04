# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T21:30:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 5 Step 5.2 (next)
**Last commit:** 349e1d8 — test(wms): cover release and confirm idempotency

## What just happened
- Step 5.1 adds `TC-WMS-P3-INT-01-02-03-11`. Release of two reserved orders creates one open task per bucket, moves those buckets to allocated, and replays the same idempotency key. A second release without that key is `409 wave_already_released`.
- An order with no reservation returns `422 order_not_reserved` and writes no tasks. Confirm moves on-hand onto the pack location without changing the total, and a retry returns the original movement id.
- A caller with only `wms.view` gets 403 for release, confirm, ship, and request-label, and the draft wave stays unchanged.
- `a7a1a94` fixes the app typecheck that blocked the production build: pack-location relation ids, pick bucket state, CRUD event config, and the entity manager cast.

## Next concrete action
- Step 5.2: cover short, packing complete, and ship (INT-04, INT-05, INT-07, INT-08).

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
