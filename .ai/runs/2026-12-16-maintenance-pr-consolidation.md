# Maintenance PR consolidation

Status: complete for the admitted regression basket #12850; the parent 31-source backlog run remains in-progress.

Goal: Replace the maintenance GitHub App backlog with topic-related PR baskets of at most 15 originals, oldest first, preserving original authors and requiring three review/autofix and QA rounds before originals close.

## Scope

Inventory snapshot: 31 open PRs by `app/open-mercato-maintenance`, captured 2026-12-16. Initial broad inventory lanes (historical; subsequent analysis split tighter topical baskets):

- UI, CRM and commerce: #9616, #9656, #9685, #9815, #10043, #10263, #10305, #11241, #11951, #12739, #12778, #12812, #12825 (13).
- Platform, security and regression tooling: #11429, #11980, #12088, #12501, #12629, #12654, #12677, #12688, #12712, #12715, #12740, #12785, #12824, #12838 (14).
- Design documents: #10536, #11240, #12516, #12779 (4). Specifications stay design-only.

The admitted regression basket uses this branch; other deliverables use separate branches. Baskets may split when dependency or scope analysis shows a tighter boundary is required. Each basket remains at most 15 originals. Inventory artifacts are kept outside the published source tree.

Non-goals: merging into main, changing release/pipeline policy, changing production data, inventing unimplemented work for plan-only PRs, waiving review or QA, overwriting live workers, or claiming old approvals apply to new heads.

## Implementation Plan

### Phase 1: Verify the backlog

1.1 Inspect original diffs, existing reviews, commit authors, duplicate/merged behavior and claim ownership; finalize compatible baskets.

### Phase 2: Consolidate

2.1 Preserve each admitted source change and author on a current-main basket branch; publish watchable draft PRs with source mappings.

### Phase 3: Verify and repair

3.1 Run three rounds of om-auto-review-pr --autofix followed by om-auto-qa-pr for every basket, fixing observed defects and recording exact-head evidence.

### Phase 4: Hand off

4.1 Mark fully verified baskets ready, credit all source authors, and close only the originals whose complete changes are accounted for in a verified replacement or current main.

### Phase 5: Stabilize reported CI

5.1 Replace the calendar organization-switch test’s transient view-reset assumption with stable selected-organization event and label assertions, preserving both positive and negative scope checks.
5.2 Validate the test change and publish the exact-head CI outcome; keep registry401/429 failures and pending hosted gates unwaived.

## Risks

- Current hosted calendar failure waits for Agenda to become unchecked, even though URL-backed view restoration can retain Agenda; final selected-organization data and label isolation remain the acceptance condition. Docker Hub401/429 independently blocks service preparation and payment-lock tests. Do not mask either failure with skips, retries or policy changes.

- Foreign assignees and active atomic claims require the documented ownership resolution before mutation; no --force has been authorized. Several sources are actively changing.
- #9616 and #9656 contain only tracking plans; #12654 currently has zero changed files. They cannot be described as implemented fixes.
- Some older carry-forward PRs may duplicate behavior already merged; compare actual source and history before import.
- Source branches contain inherited/main merge history; do not transplant unrelated changes or revert newer main behavior.
- Preserve design/implementation separation, original issue relationships and Co-authored-by trailers.
- Validation follows the operator lean settings: relevant tests and scoped typechecks only; no full-repository test/typecheck gate without explicit authorization. Browser QA is headless and provisioned through om-prepare-test-env.
- Incomplete QA or blocked claims leave the affected originals open and the replacement draft; report the exact blocker instead of fabricating readiness.

## First basket: regression-test reliability

The first deliverable is #12850, limited to #11429, #11980 and #12501. These unclaimed sources form a coherent regression-test basket. Their complete functional commits are retained with original author metadata and cherry-pick references:

| Original | Source commit | Consolidated commit | Scope |
|---|---|---|---|
| #11429 | 516f659737e8a682c5931a5dec5967b83ff1d88d | b909279994 | Exact Microsoft 365 refresh call/scopes assertion; resolved against newer main assertion. |
| #11980 | 2b274baae0a38b4294ee7faea3c932492d6f6daa | 76b8dc1270 | Literal Money-checker path assertions and metacharacter fixtures. |
| #12501 | b1fc7492f3629fabb4268a5e296b4af35b47ca56 | 56facba983 | Webhook scoped response, stale-save recovery and localized inspector tests; preserve current lessons index. |

All three original commits are authored by `open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>`. Existing source plans, merge bookkeeping and old validation reports are not presented as new verification evidence. All backlog lanes have been analyzed; remaining sources require ownership/contract resolution and their own scoped replacement PRs.

Runner: local. The 33 Money-checker tests, 67 Microsoft 365 adapter tests and 25 nearest Webhooks response/authorization tests passed. Scoped new-webhook-test typing passes with explicit worktree workspace paths. Native exact-spec collection passes (9 tests across 3 files). All three actual live runs subsequently pass nine scenarios each, with zero skipped/flaky/unexpected results. Earlier collection attempts timed out until exact-spec filtering was supplied; earlier package typing used inherited workspace links and reported missing provider modules. Full-repository tests/typecheck are excluded by the operator lean settings. The three admitted originals are superseded by this verified credited replacement; branches retained.

## Review and QA rounds

1. First independent source review examined executable head `8b48f5a665` and found one major test-effectiveness defect: pending buttons had changed from Save to Saving…, so an empty locator list skipped disabled assertions; Control+Enter did not establish a duplicate form submission. Autofix `72b79e1187` now asserts exactly two pending controls, verifies each is disabled, dispatches native requestSubmit on the editor form and verifies the submit event occurred. Existing final request-count and full-record assertions remain. Scoped types, native 9-test collection, lessons and whitespace pass. A headless synthetic assertion probe accepts the protected form and rejects enabled pending controls and a removed submit guard; this is assertion evidence, not live product QA. Independent reviewer additionally repeated the Money/MS365 tests and 49 relevant Webhooks tests; those are supplemental source-review evidence.
2. Independent follow-up source review at `4322b587039b484895cf163fe93a9310362894ba` confirms the autofix resolves the major finding. Round-two source pass [6379060778](https://github.com/open-mercato/open-mercato/pull/12850#pullrequestreview-6379060778) rechecks real consumers, fixture cleanup, scope and hidden-record assertions with no new finding. Independent round-three task4ad316da [6379146715](https://github.com/open-mercato/open-mercato/pull/12850#pullrequestreview-6379146715) finds no actionable source issue and independently passes149 scoped tests. Author-account COMMENT records task evidence, not native independent approval.
3. Three actual managed-production-app/disposable-PostgreSQL QA runs pass at tested head `6995dd5b86f8b374867df504a02a4da489eae089`: nine scenarios per round,27 executions total, zero skipped/flaky/unexpected. [Round1 screenshots/results](https://github.com/open-mercato/open-mercato/pull/12850#issuecomment-7783611116), [round2](https://github.com/open-mercato/open-mercato/pull/12850#issuecomment-7783681572), [round3](https://github.com/open-mercato/open-mercato/pull/12850#issuecomment-7783773949). Both aliases, foreign/empty scope denials, positive browser ownership, two stale saves/recovery, actual native duplicate submission, hidden settings, and English/Polish desktop/mobile inspector clipboard/redaction/overflow all execute. Twenty-one fresh screenshots are attached across rounds. No collection/synthetic result is counted as live QA.
4. Cold/warm deep readiness and the final verbose production app build pass with immutable current-lock dependencies, Node24 / Playwright1.62.1 / headless Chromium149. Earlier stale-dependency/bootstrap failures are historical; no production fix was introduced. Tests use exact-spec filters through the CLI's full injected environment, never BASE_URL-only or developer data. Owned app/worker/browser/database processes are stopped; recorded remaining process/container lists are empty and both ports closed.
5. The deliberately restricted inspector viewer receives an existing integrations.credentials.manage denial toast while the authorized log/inspector path succeeds. It is disclosed in every QA report; no cause in this test-only delta or broader UI-clean claim is established. Hosted product checks were draft-gated; fresh checks and independent approval still govern merge. No full-repository test/typecheck pass, personal QA sign-off or base merge is claimed. Finalization changes only this plan.

## Backlog analysis outcome

All 31 snapshot sources have been analyzed against current main. Smaller topical groups are required: commerce authorization; fulfillment/dispatch; record/message clarity; Node/auth enforcement; setup/reset safeguards; Enterprise target authorization; regression reliability; entry-point security; and separately scoped vocabulary, promotions, CSV, agent and design decisions. A maximum basket size of 15 does not justify bundling unrelated or incomplete work.

#9685 closed as already merged through #9423 (`303f8e41c20e98e82aeb2c73d436a8ce80dc1466`), with kmrosiek and maintenance-bot credits preserved. Parent comparison confirms both refetch hooks and both tests are blob-identical. #12654 closed with zero changed files: heap forwarding is on main through #11942 (`0de4fb2e`), Compose assertions through #12652 (`727e2046`); repeated Compose tests pass 10/10. Both source branches are retained.

#9616 and #9656 remain plan-only; #10043 and several older feature runs are unfinished. Several sources have verified foreign atomic claims or named assignees. Existing review/compatibility decisions and current-main contracts remain binding; no approvals or claims are overwritten. Detailed per-source evidence and the inventory are available in the task artifacts, rather than copying operational snapshots into the source tree.

Ready #12854 preserves #12824/#12838 after three actual independent-of-preparer source/liveQA rounds:42 native SSO executions,15 browser checkpoints plus real PostgreSQL locking/claim races pass;96 scoped units/lint/types pass. Parent accepts evidence; source originals close as superseded, human QA and hosted checks remain unwaived. Ready docs-only #12869 preserves #12516 after three substantive documentary rounds and independent parent validation; original closes credited, runtime already merged in #12518. Frozen draft #12866 preserves #12629 and confirmed scoped fixes but remains blocked by a genuine CLI compatibility decision; no waiver/source closure. The independent #12778 text-reply continuation is underway. Foreign-claim handling remains unanswered. These other baskets are outside this PR checklist and the parent backlog run remains incomplete.

## Progress
PR: #12850

The checklist tracks the admitted regression basket in #12850. Other basket work remains part of the parent consolidation task and receives its own PR/plan; completing this checklist alone does not complete the entire backlog request.

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Verify the backlog

- [x] 1.1 Inspect original diffs, existing reviews, commit authors, duplicate/merged behavior and claim ownership; finalize compatible baskets. — c70267fb33

### Phase 2: Consolidate

- [x] 2.1 Preserve each admitted source change and author on a current-main basket branch; publish watchable draft PRs with source mappings. — 8b48f5a665

### Phase 3: Verify and repair

- [x] 3.1 Run three rounds of om-auto-review-pr --autofix followed by om-auto-qa-pr for every basket, fixing observed defects and recording exact-head evidence. — 6995dd5b86f8b374867df504a02a4da489eae089 (admitted regression basket; three linked evidence reports)

### Phase 4: Hand off

- [x] 4.1 Mark fully verified baskets ready, credit all source authors, and close only the originals whose complete changes are accounted for in a verified replacement or current main. — parent finalization of #12850 only; remaining backlog tracked separately

### Phase 5: Stabilize reported CI

- [x] 5.1 Correct calendar scope assertions without requiring a transient view reset. — 5737eb00620da33df5cc00eb4e379c2ce6879281 (independent source review ca02529e; scoped types and one-test native collection pass, live execution pending)
- [ ] 5.2 Validate and publish current-head CI evidence without waiving infrastructure failures.
