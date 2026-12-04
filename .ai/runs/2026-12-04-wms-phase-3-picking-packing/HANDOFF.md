# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T15:30:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 1 Step 1.2 (next)
**Last commit:** 5020f21 — feat(wms): store a warehouse pack location

## What just happened
- Step 1.1 is committed. `Warehouse.pack_location_id` is nullable. Update accepts an active staging location in the same warehouse and rejects anything else with `422 pack_location_invalid`. Create rejects a pack location. The edit form lists active staging locations and warns when the selected one already has on-hand.
- Command tests load after `@open-mercato/kms-driver-vault` is linked and built in the shared `node_modules`.

## Next concrete action
- Implement step 1.2: ASN receive of `target_staging_location_id` equal to the warehouse pack location returns `409 pack_location_not_inbound` and writes nothing.

## Blockers / open questions
- None for 1.2.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: warehouse edit field is not yet exercised in a browser
- Database/migration state: migration file is committed; it has not been applied locally

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
