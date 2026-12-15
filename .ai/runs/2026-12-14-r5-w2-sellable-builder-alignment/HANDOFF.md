# Handoff — 2026-12-14-r5-w2-sellable-builder-alignment

**Last updated:** 2026-12-14T18:46:11Z
**Branch:** feat/r5-w2-sellable-builder-alignment
**PR:** https://github.com/open-mercato/open-mercato/pull/12585 (ready for review)
**Current phase/step:** complete. Every Tasks row is done (1.1–2.1, 2.1-review-fix)
**Last commit:** b789a52a8f — fix(wms): document soft-deleted lots and empty filters on the availability read path

## What just happened
- The final gate passed (final-gate-checks.md). The om-auto-review-pr pass found no blocker or major; one fix batch landed. The PR body is `Status: complete`, labels are normalized, the summary is posted, and the PR moves to ready.

## Next concrete action
- None for this run. Next come an independent review, then manual QA (`needs-qa`, instructions on the PR), and a check of the full CI run including Playwright TC-WMS-AVAIL-001, TC-AVAIL-002 and TC-AVAIL-005. If #12412 merges first, merge main in, keep its warehouse join and move its case into availabilityCalculation.integration.test.ts.

## Blockers / open questions
- Follow-up outside W2: reserve's `isLotEligible` ignores a soft-deleted lot, while the read path excludes it (spec §4.2).
- Follow-up outside W2: no cache invalidation on a lot status or location type change; the 60 s TTL bounds it, and #11487 adds lot events.

## Environment caveats
- Dev runtime runnable: not started (shared machine)
- Browser / UI checks: skipped — no UI file touched
- Database/migration state: clean — no migration

## Worktree
- Path: /home/bernard/workspace/OpenMercatoTest/.ai/tmp/om-auto-create-pr-loop/r5-w2-sellable-builder-alignment-20261214-181649
- Created this run: yes (kept for the coordinator)
