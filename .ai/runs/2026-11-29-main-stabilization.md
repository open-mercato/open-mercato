# Main CI stabilization — 2026-11-29

## Goal

Fix observed main CI failures and demonstrate a green full-suite run on a stabilization PR into main before applying `automerge`.

## Scope

Branch: `stabilize/main-2026-11-29`, cut from `origin/main` at f3175c2413940290c740fc265e6947c21f11bba8. Keep fixes on this branch. Existing `ci-full` and same-repository `stabilize/*` scope overrides already select all 15 integration shards. The current draft gate blocks the requested draft validation; permit same-repository stabilization drafts to run CI and cover the exception with executable workflow tests.

Source doc: .ai/specs/2026-11-25-batch-merge-and-green-tag-release-process.md

Non-goals: merge into main, weaken checks, waive review/QA, change public contracts, or modify unrelated modules. Add product fixes only for reproduced failures with the applicable module guidance.

## Implementation Plan

### Phase 1: Establish full-suite draft validation

1.1 Permit stabilization drafts to run CI while preserving the ordinary draft gate, with regression tests.

### Phase 2: Diagnose and repair

2.1 Inspect current and recent main failures and fix confirmed root causes with regression coverage.

### Phase 3: Verify and review

3.1 Run the configured validation commands in order and the full 15-shard PR suite; repair failures until green.
3.2 Dispatch one final independent review task using the cockpit and address its verdict before reporting completion.
3.3 Publish evidence, finalize the PR, and apply `automerge` only after exact-head checks and workflows are green.

## Delegation

Two independent read-only tasks at most: first, investigate main CI failure evidence while the parent implements the coupled workflow change; second, the required final review after implementation and validation. No child implementation is merged without review. Parent owns every source edit.

## Evidence

- Main run 46194834528 failed only `TC-STAFF-SUP-015` (shard 12): its inbox missed a new ticket/claim. Retry trace shows event-stream replacement without a list refresh. The inbox used domain-only `useAppEvent` listeners despite the shared bridge's at-most-once delivery contract; missed events are never replayed. It now uses the existing `useLiveRefetch` helper with a filter for its two domain events and one reconnect refresh.
- New `support-inbox-live-refresh.test.tsx` fails on the original page (reconnect never refetches), and both tests pass with the fix; domain events and unmount cleanup remain covered. The existing browser regression now waits for bridge readiness and captures a screenshot.
- Earlier main run 46166756039 failed the standalone harness byte budget and catalog decimal-comma tests. Existing main commits 2643aacea1 and f450718200/26585de7ef already address those; the stabilization PR's first full run 46200571504 passed all 15 shards and all CI jobs. No speculative edits were made to those areas.
- Runner: local (no running compose app). First gate reached `yarn test` and stopped because this cockpit lacked `unzip`; a Debian unzip binary was extracted under `/tmp/om-e829` for validation without changing repository dependencies. The full ordered gate is being rerun. TMPDIR is short to avoid the cockpit's Unix-socket path-length limit.
- First read-only subtask did not start: unsupported restricted tool grant. Its failure produced no source changes. Parent performed the investigation. The only remaining child is reserved for final independent review without that unsupported grant.

- Scheduled resume 2026-11-29: reused PR #11083 instead of opening a duplicate. All eight configured local commands passed in order on source head `181805706b28d4f30ac3305f323bb31de8f22355` (package build, generate, package rebuild, translation sync/usage, typecheck, unit tests, app build). Initial local unit failure was the cockpit's Unix socket path limit, resolved by shortening `TMPDIR`, `TMP` and `TEMP`; the affected bootstrap tests pass 2/2. No repository change was needed for that host issue.
- Hosted full run [46203762783](https://github.com/open-mercato/open-mercato/actions/runs/46203762783) passed all 15 integration shards and the remaining CI jobs on that same source head. Latest main run [46232058837](https://github.com/open-mercato/open-mercato/actions/runs/46232058837) is also green at `7de1b4483ae33b1a96fde1a8d234155eac07fe9e`.
- Local reruns: workflow regressions 28 passed; Support Inbox regression 2 passed; script suite 2,090 passed with 8 opt-in skips. Browser screenshot from the passing hosted Support Inbox regression is attached in [PR evidence](https://github.com/open-mercato/open-mercato/pull/11083#issuecomment-7252337307).

- Final independent review [6101989237](https://github.com/open-mercato/open-mercato/pull/11083#pullrequestreview-6101989237) found one intermittent script-suite failure: the stale-session test read a child result file between creation and completion of its JSON write. Commit `0e93919503` now writes a sibling temporary file and atomically renames it in both child outcome paths, preserving the conflict and ownership assertions. The isolated file passes 15/15; the full script suite passes 2,090 with 8 opt-in skips; 20 independent repeated race-test runs pass. No runtime source changed after the ordered local gate. Independent [follow-up review 6102007085](https://github.com/open-mercato/open-mercato/pull/11083#pullrequestreview-6102007085) approved the correction on `2d8d2a90ab850c5460d031d721324f74f002f8fc`: isolated 15/15, scripts 2,090 pass with 8 skips, and 20 repeated race-test runs passed. The same-App identity cannot formally self-approve, so the explicit independent verdict is recorded as a COMMENT and does not replace any host-required approval.

- Completion: [full CI run 46240494751](https://github.com/open-mercato/open-mercato/actions/runs/46240494751) passed all 15 shards on reviewed head `2d8d2a90ab850c5460d031d721324f74f002f8fc`; every reported active check and exact-head workflow completed successfully. `automerge` was applied only after that verification. The final plan-only commits and draft promotion trigger fresh CI; the run summary on the PR tracks that final-head follow-up without generating more bookkeeping commits. No merge into main was performed.

## Risks

- Main has an active full run; older failures may already be fixed. Do not change code for historical failures without confirming relevance.
- Hosted CI may expose additional failures or infrastructure blockers; preserve draft and exact evidence if incomplete.
- Validation requires dependencies and app infrastructure; record the selected runner and any real blocker.
- User explicitly authorizes the stabilization branch, CI workflow adjustment, draft PR, full-suite runs, and eventual `automerge` label. No base-branch merge is authorized.

## Progress

PR: #11083

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Establish full-suite draft validation

- [x] 1.1 Permit stabilization drafts to run CI while preserving the ordinary draft gate, with regression tests. — b84dca6909

### Phase 2: Diagnose and repair

- [x] 2.1 Inspect current and recent main failures and fix confirmed root causes with regression coverage. — d3ba784fab

### Phase 3: Verify and review

- [x] 3.1 Run the configured validation commands in order and the full 15-shard PR suite; repair failures until green. — 181805706b28d4f30ac3305f323bb31de8f22355
- [x] 3.2 Dispatch one final independent review task using the cockpit and address its verdict before reporting completion. — 0e939195033a6629906079066e500b8389152506
- [x] 3.3 Publish evidence, finalize the PR, and apply `automerge` only after exact-head checks and workflows are green. — 2d8d2a90ab850c5460d031d721324f74f002f8fc
