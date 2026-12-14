# Handoff — 2026-12-14-r5-w2-sellable-builder-alignment

**Last updated:** 2026-12-14T17:33:08Z
**Branch:** feat/r5-w2-sellable-builder-alignment
**PR:** https://github.com/open-mercato/open-mercato/pull/12585 (draft)
**Current phase/step:** Phase 2 Step 2.1
**Last commit:** e7b64eb41f — test(wms): prove the availability read path on a seeded multi-location warehouse in PostgreSQL

## What just happened
- Phase 1 landed (Steps 1.1–1.4): shared computeSellableQuantities, lot and staging/dock exclusion, warehouseIds applied and cached, real-Postgres proof. Checkpoint 1 green (checkpoint-1-checks.md).

## Next concrete action
- Step 2.1: spec amendment (§4.1a table name, §4.2 aggregation grain, §13 Phase 2 done, §15 W2 upgrade line, dated changelog) and upgrade-notes/unreleased/2026-12-14-availability-sellable-alignment.md.

## Blockers / open questions
- none. Claim run 9812ea71-190b-4aa4-a257-259729be4142, comment 7707717900, lock refs/om-locks/pr-12585 @ aedcd1a838ba5b3afca4542b0c45df8a259b34ea.

## Environment caveats
- Dev runtime runnable: not started (shared machine, CA2 and SA2b building)
- Browser / UI checks: skipped — no UI file is touched
- Database/migration state: clean — no migration; PG proofs run on testcontainers

## Worktree
- Path: /home/bernard/workspace/OpenMercatoTest/.ai/tmp/om-auto-create-pr-loop/r5-w2-sellable-builder-alignment-20261214-181649
- Created this run: yes
