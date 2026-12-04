# Handoff — 2026-12-04-wms-phase-3-picking-packing

**Last updated:** 2026-12-04T16:00:00Z
**Branch:** feat/wms-phase-3-picking-packing
**PR:** https://github.com/open-mercato/open-mercato/pull/11674
**Current phase/step:** Phase 1 Step 1.4 (next)
**Last commit:** be159a7 — feat(wms): add draft pick waves and a pick-task list

## What just happened
- Step 1.1 `5020f21`, step 1.2 `03ed26f`, step 1.3 `be159a7` are on `feat/wms-phase-3-picking-packing`.
- Draft waves can be created, renamed, and deleted only while they have no tasks. Pick tasks have list/detail and no public create.

## Next concrete action
- Step 1.4: `wms.inventory.allocate` optional `buckets` filter, then `release` and `cancel`. Release allocates only reserved order buckets, inserts one pick task each, and is idempotent on the client key. A second release without that key is `409 wave_already_released`. Cancel is allowed only while every created pick is still `open`.

## Blockers / open questions
- None.

## Environment caveats
- Dev runtime runnable: unknown
- Browser / UI checks: pack-location field and wave pages are not yet exercised in a browser. Wave UI is a later step.
- Database/migration state: `Migration20261204160000` and `Migration20261204170000` are committed and not applied locally
- `yarn generate` created `apps/mercato/.env` from the example in this worktree. It is gitignored.

## Worktree
- Path: /Users/marcin.kadziolka/work/open-mercato/.ai/tmp/om-auto-create-pr/wms-phase-3-picking-packing-20261204-155542
- Created this run: yes
