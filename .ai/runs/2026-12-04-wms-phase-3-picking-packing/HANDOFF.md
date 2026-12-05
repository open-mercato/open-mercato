# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-05T10:35:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 5 complete. Validation gate and review are next.
**Last commit:** 76a23dc — test(wms): cover the sales enricher and pick-pack-ship UI

## What just happened
- Step 5.6 adds `TC-WMS-P3-INT-10-12`. The sales order keeps its columns and gains `_wms.fulfillmentSummary` through release, pack, and ship. The picking queue moves Open to In progress to Short with the warning token, and the packing queue hides Ship until the shipment link exists, then ships.
- A partial pack now loads `sales.shipments.create-for-packing` instead of reading an unloaded registry entry. The packing list cache is cleared when that link is written outside the command bus, and pick release, short, start, and pack mutations alias the queue entities.

## Next concrete action
- Run the full validation gate, then the review loop, and leave PR 11674 ready. Do not close issue 388. Do not add the idempotency_key migration.

## Blockers / open questions
- WMS inventory reservation and movement `idempotency_key` columns are on the entities and still have no migration. `yarn db:generate` keeps offering that migration plus a warehouse-assignment foreign-key rename. Do not fold it into a later step by accident; add it on its own when the branch is migrated.
- A wave that completes with no packing task (every pick short or cancelled at quantity 0) still does not emit `wms.pick_wave.completed`. Ship emits that event only when ship itself changes the wave to `completed`.
- A label purchase without a complete address, package list, and provider stays `requested` (`ambiguous` claim). It is not a carrier decline, so request-label will not mint a new id until something marks the current one failed.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: INT-12 exercised the picking and packing queues in ephemeral Playwright (start, short warning, pack, link, ship).
- Database/migration state: `Migration20261204160000` through `Migration20261204190000`, `Migration20261204180913_sales`, and `Migration20261204203000_shipping_carriers` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.
- The worktree `node_modules` is a real install, not a symlink to the main checkout. Keep it that way so `@open-mercato/core` resolves to this branch. Pre-commit `tsx` needs `TMPDIR=/tmp` because the cezar temp path is longer than the macOS socket limit.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
