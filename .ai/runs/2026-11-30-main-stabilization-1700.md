# Main stabilization — 2026-11-30 scheduled occurrence

## Goal

Validate the latest main snapshot with every CI shard, repair demonstrated root causes, and mark the reviewed, green stabilization PR with `automerge`.

## Scope

Branch: `stabilize/main-2026-11-30-1700`, based on main `f281213646357108b594ce9e29ca85bfde439584`. This scheduled occurrence runs after main merged #11293, which repaired the earlier coupling and dispatcher-test failures. The earlier manually started run owns a separate, older snapshot on #11302; its branch and claim remain its responsibility. This run owns a new slot and validates the current snapshot. Existing same-repository `stabilize/*` and `ci-full` routing already selects the full 15-shard suite.

Non-goals: merging into main, rewriting history, modifying another run's branch or claim, waiving checks, adding dependencies, or changing application contracts beyond demonstrated CI repairs.

Source doc: .ai/specs/2026-11-25-batch-merge-and-green-tag-release-process.md

## Implementation Plan

### Phase 1: Establish the current snapshot

1.1 Commit the plan, open a draft PR, and dispatch independent read-only CI investigation.

### Phase 2: Repair and verify

2.1 Repair reproducible current-snapshot CI failures with focused regression coverage.

2.2 Run the configured local validation gate and all current-head PR workflows, fixing failures until green.

### Phase 3: Review and finalize

3.1 Dispatch one final independent review, resolve findings, publish evidence, and mark the green PR ready with `automerge`.

## Risks

- Main advances during validation; this run reports evidence for an exact PR head.
- Main #11293 had one integration shard fail despite unit and timezone checks passing; investigate the failure before assuming it is environmental.
- Dependencies are initially absent. Use the repository lockfile; runner is local if the ordered compose probes find no app container.
- At most two child tasks: independent read-only investigation and the required final review. Coupled repairs and validation stay with the parent.
- No CI waiver or `automerge` before all exact-head workflows complete successfully and independent review approves.

## Progress

PR: #11320

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Establish the current snapshot

- [x] 1.1 Commit the plan, open a draft PR, and dispatch independent read-only CI investigation. — 2258eae35c

### Phase 2: Repair and verify

- [x] 2.1 Repair reproducible current-snapshot CI failures with focused regression coverage. — 71e057d9b6, 465c2ec95a, 0337900b24, 0209b47bc2, 48e74b282d
- [ ] 2.2 Run the configured local validation gate and all current-head PR workflows, fixing failures until green.

### Phase 3: Review and finalize

- [ ] 3.1 Dispatch one final independent review, resolve findings, publish evidence, and mark the green PR ready with `automerge`.

## Verification notes

- Runner: local; ordered compose probes found no running app container. Immutable dependency installation is in progress.
- Atomic claim: run `ab585bbc-15bd-4b4f-9a00-2351bd17bf30`, ref `refs/om-locks/pr-11320`, SHA `8a2c83a93673e5700420e310d327460e48e46b96`. Independent investigation: `b61390b3-f306-4df1-83d7-1a11222579d1`; final review slot reserved.

- Main-snapshot CI `46476979366` reproduced the optional `accessRestricted` type mismatch in prepare and raw notification cleanup console output in lint. Both repaired in `71e057d9b6`; 29 focused tests and strict logger check passed. The restarted local gate has passed build/generate/build/i18n/typecheck and is running unit tests.
- Earlier #11293 shard 7 (`141970459575`) failed schedule reopen: screenshot shows 08:00 after a 15:00 save, consistent with the deliberate deferred timeline refresh. The existing browser test now waits for the timeline row to show 15:00 before reopening, preserving its scrolling and saved-selection assertions. Full exact-head CI verifies this change.
- Investigation child `b61390b3` failed before model startup because this runner does not support restricted Read/Bash grants. Parent performed the investigation; final review remains reserved and will omit unsupported grants.

## External completion blocker

- Maintainer `patzick` closed #11320 at 2026-11-30T17:46:36Z, before repair commits were pushed. Do not reopen or duplicate the human-closed PR. Preserve the branch, finish the mandatory independent review, and hand the evidence to the active stabilization owner. Remote PR checks remain on the pre-repair head and cannot validate the repaired branch through this closed PR.
- Local ordered gate passed steps 1–6 after the type repair; `yarn test` failed existing currency command preparation expectations and `CrudForm.localeNumber.test.tsx`. Local `build:app` has not run. These are blockers, not waivers. The active #11302 run independently addressed related tests but still has failing exact-head CI.

## Final review evidence and handoff

- Independent task `ea401ae2` settled on 2026-12-01 without a final verdict. Its notes independently passed the first six configured commands, 29 focused entity/notification cases, 79 schedule-dialog/ActivityCard cases, 18 actual ActivityTimeline cases, strict console validation and template parity. It reproduced unit failures; app build was interrupted. The tentative row-time finding was retracted after tracing the actual ActivityTimeline consumer. This is incomplete review, not approval.
- Parent re-read the reviewed diff and validated all five focused suites together: 126 tests passed. No source changes followed the reviewed head. No merge, reopening, new PR or automerge occurred.
- Remaining steps 2.2 and 3.1 stay pending. PR body and run summary capture the closure and validation blockers; this run releases only its own claim. Review evidence is available as `stabilization-review-evidence.md` in the cockpit Assets view.

## Resumed autonomous completion — 2026-12-01

- After the closed-PR report, the operator explicitly requested continued autonomous work until completion. This supersedes the earlier closure handoff for this run: reuse the same PR and branch, preserving draft status; do not create a replacement. Fresh own claim `c55a6f53c51435fde92b5e9815730ae0d39b6d6f` acquired.
- Additional test repairs in `3816b1e728` exercise exchange-rate update validation and snapshots through its actual locked execute path rather than its removed prepare hook. Numeric form validation now asserts the input accessible description, avoiding duplicate inline/summary text matches while preserving blocked-submit and correction assertions. Focused currency31 and numeric15 tests passed.
- Both child task slots remain consumed. Continue the existing final reviewer only after the remaining implementation and validation pass; no new child task is permitted.

- Resumed local gate passed the first six configured commands again; the full unit suite is running after the 46 focused currency/numeric cases passed. The same final-review task `ea401ae2` has been continued through the cockpit existing-run API (HTTP 200), preserving the two-task limit. This progress push also synchronizes the reopened PR to the repaired branch head; the reopening event initially referenced the old pre-closure head.

- The full local unit run reached 51/52 successful package tasks; standalone parity and ZIP inspection were the remaining failures. `c922599182` synchronizes the vendored audit script byte-for-byte with the canonical source, retaining failure thresholds and allowlist behavior. Provisioned Info-ZIP as a local test-only tool on PATH; no runtime dependency added. Setup/audit/ZIP focused tests passed: 56. Reviewer archive lacked Git history required by documentation builds; resumed validation must use a real detached Git worktree.

- Missing native current-head CI was caused by merge conflicts with newer main, confirmed by GitHub `mergeable=false`/`dirty`. `df9232deab` integrates main `4664687cf8db06401e353ce5f794cabe7f48b36c`. Two test-file conflicts use exact upstream versions from merged #11332, independently approved by `patzick`; no unreviewed child work was merged. The remaining PR delta is the run plan, schedule refresh synchronization, and entity omission regression/type alignment. Canonical audit, currency, numeric and notification stdout repairs are now inherited from main. The obsolete parent gate was stopped before changing its source snapshot; a new complete gate validates the merged head.

- Native full-suite run `46563934139` at `43b29ed5a6` passed unit/timezone/build and 12 integration shards, with shards 6, 7 and 15 failing. Trace evidence exposed four stale test assumptions: the saved activity title gains a duration suffix; note timestamps use equivalent SQL/ISO representations; timeline fixture passwords fall below the current 12-character minimum; deal stages now render direct buttons in the pipeline progress list. `0337900b24` and `0209b47bc2` repair only the affected tests, retaining permissions, organization isolation, selected-time persistence, same-user saves and conflicting-user retry assertions. No production policy or mutation guard changed.
- Parent focused entity/schedule/timeline checks passed 98 cases and pipeline stepper checks passed 12. Parent and independent reviewer each passed configured steps 1–7 on the preceding production-equivalent head; step 8 was interrupted by a cockpit restart and is being repeated. All current-head hosted checks and the explicit independent final verdict remain required.

- Both parent and independent reviewer completed all eight configured commands on `321c831dda`; the reviewer issued an explicit approve verdict with no actionable findings and 110 focused cases. GitHub rejected the author App's formal self-approval; independent evidence is recorded in review `6125710787`, while branch protection still requires another GitHub approval.
- The hosted `321c` unit job exposed a timing-dependent company retry test despite both local gates passing. `48e74b282d` waits for the actual first failure and its animation-frame error focus before focusing the input and pressing Enter; the previous enabled-button condition could resolve before submission completed. Focused 22 cases passed, then passed five consecutive repeats (110 cases). Production behavior and the double-submit assertions remain unchanged. The same final reviewer is checking this single-file delta; current integration shards continue so their evidence is not cancelled by another push.
