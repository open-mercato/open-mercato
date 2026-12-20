# Notify — 2026-12-19-r5-as6-retention-erasure

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-19T19:50:35Z — run started
- Brief: Step AS6 of the eComm Release 5 re-landing plan — retention, erasure and idle-close for selling conversations (wave-7 tracker #13311).
- External skill URLs: none
- Owner answers recorded: RL-3 (module-owned upgrade action, 0.12.0), RL-45 (erasure in AS6), RL-56 = D-AS6-1 A (follow-up #13309).
- Decision: CA8 #13312 merged — `cart.cart.purged` payload now also carries tenantId/organizationId; spec wording adjusted (PLAN difference 13).

## 2026-12-19T20:08:00Z — checkpoint 1 (Steps 1.1–2.7)
- Module code complete: erase routine, three subscribers, sweepers + workers, scheduling + setup hooks, upgrade action, privacy erasure.
- Decision: module-coupling gate flagged `R1:assisted_selling:scheduler`; resolved with `optionalRequires: ['scheduler']` + capability label (Step 2.7, PLAN difference 16) instead of a baseline row.
- UI pass skipped: no UI surface in this card.

## 2026-12-19T22:08:10Z — final gate
- Full validation.commands ran. Remaining failures are pre-existing (bc-guard CPU cap, Polish locale, bwrap, one load flake), each re-verified. build:app passed with a 16 GB heap.
- Merged origin/main (one append-only conflict in gated-integration-tests.md). Adopted the shared `stableScheduleUuidV5` from #13332 (Step 4.1). Post-merge targeted re-gate is green.
- Playwright TC-ASSIST-004/005 not run locally (no stack); CI is the first run.

## 2026-12-19T22:18:19Z — run end
- PR https://github.com/open-mercato/open-mercato/pull/13367 ready for review, Status complete; labels review, feature, needs-qa, priority-medium, risk-high.
- Review pass (independent subagent reviewer): no blockers. Fixed in 5.1-review-fix: TC-ASSIST-004 cross-tenant assertion, ensureModuleSchedule, upgrade action throws without scheduler, proposal update guard. Declined with reasons (spec-defined): soft-deleted thread keeps buyer ids, staff actor_id retention rule, sweeper store-id query perf, Playwright sweeper coverage.
