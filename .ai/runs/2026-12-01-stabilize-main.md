# Stabilize main CI — 2026-12-01

## Goal
Restore the full CI suite from main with root-cause fixes on `stabilize/main-2026-12-01`, delivered as a draft PR into main; add `automerge` only after green CI and independent review.

## Scope
Diagnose failing main run 46522778429, repair the demonstrated regressions and their coverage, and verify all 15 integration shards plus CI checks. Existing `ci-full` and stabilization-branch support already force the full suite, so preserve it.

## Non-goals
No merges into main, no history rewrites, no unrelated refactors, no QA/review waivers, no dependency additions or database migrations.

## Implementation Plan
### Phase 1: Diagnosis and fixes
1.1 Independently diagnose failed integration shards (read-only child).
1.2 Implement minimal root-cause corrections and regression coverage.
### Phase 2: Verification and review
2.1 Run configured local validation in order and the full PR CI suite; fix failures until green.
2.2 Dispatch one final independent review and resolve actionable findings.
### Phase 3: Delivery
3.1 Publish evidence, normalize labels, mark ready, and apply automerge after green CI.

## Risks and compatibility

The final delta contains only integration fixtures and this plan. No production code, database schema, API contracts, permissions, dependencies or test timeouts change. Recovery reads remain authenticated and scoped to the fixture's customer and exact order number. Existing assertions and cleanup remain enabled.

## Evidence

- Original main run 46522778429 had nine failures: six short-password fixtures, two removed stage-popover selectors and one schedule-refetch race. Read-only diagnosis task 19f4fa29 confirmed every cause using CI artifacts. Equivalent repairs merged upstream through approved PR #11320 while diagnosis ran; this branch preserves them.
- Later runs exposed checkout setup/initial-state mistakes, a staff Description locator mismatch, stale measured context ceilings and an ambiguous warranty order-create response. Updated main 8a7a0cf238 contains the checkout pending-provider, staff and context corrections; this branch retains those equivalents.
- The unique fixture repairs are the timeline's supported `dealId` filter plus exact created-ID readback, and warranty creation with blind transport replay disabled plus exact customer/order-number recovery. Every 90-order paging assertion is preserved, and recovered IDs enter existing cleanup.
- Reviewed source head: `4a66e2152d56ca7c33d5967c59c76fe1a922a8ad`.
- Runner: local. All eight configured commands passed in order: `yarn build:packages`, `yarn generate`, `yarn build:packages`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn typecheck`, `yarn test` (55/55 package tasks), `yarn build:app`.
- Full CI run [46691391019](https://github.com/open-mercato/open-mercato/actions/runs/46691391019) passed all 15 integration jobs and the remaining executed checks on the reviewed source head.
- Independent task 6cb5a090 reviewed that exact source head and returned APPROVE with no blockers or majors. Its own ordered gate passed all eight commands; the parent inspected the report and unit/app-build logs. Two safe implementation nits remain as reviewed; the title nit was addressed.
- Review evidence, validation results and label rationale are published on PR #11366. The PR returned to draft and `automerge` was removed when the final-head rerun exposed a further fixture race. The automated-verification exemption applies to this test/documentation-only delta; native GitHub review requirements remain enforced.
- The plan-only checkpoint a4ac1f7cdf exposed a further race in run46704327130, shard6: the notes composer became disabled during a list refresh between fill and keyboard submission, so `press` completed without sending a POST. Use the observed submit button whose click waits for enabled state; retain inline-save hotkey, version-header and conflict assertions. The updated head must pass fresh full CI and the same independent reviewer before automerge is restored.

- Full run46714145320 confirms the note-submit correction passes all three TC-CRM-020 scenarios. A different TC-CRM-10328 case exceeds the shared20s budget by chaining the editor round-trip and three views: trace assertions pass on V2 by14.2s, on deal by19.14s, then legacy navigation starts at19.23s. Split that chain into independently provisioned V2 editing, deal projection and legacy-person projection tests; preserve every rendering/entity/version assertion, the observed serialized Markdown fixture, legacy fallback stub, cleanup and shared timeout. Follow-up proof and exact reviewed head are maintained on the PR.

- Run46724421846 passes the repaired customers shard but exposes a stale agent-integrity expectation in shard14. Approved upstream PR#11379 (merged19:04UTC) added the `confidence` custom rule to `support.policy_check`; its integration expectations still listed only three rules. Sync reviewed main9b7a879873 and assert the exact four rule IDs and four actions, including confidence/flag. No integrity policy or production behavior is reduced. Focused declaration/custom-checker unit suites pass14/14 after an immutable dependency install for updated main. Renewed full gate and full CI remain required.

## Progress
PR: #11366

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Diagnosis and fixes

- [x] 1.1 Independently diagnose failed integration shards — read-only child 19f4fa29
- [x] 1.2 Implement minimal root-cause corrections and regression coverage — 7e651bcc59, a7929c97dc, 57fcb36aaa, 560a2e33f4

### Phase 2: Verification and review

- [ ] 2.1 Run configured local validation in order and the full PR CI suite — previously passed 4a66e2152d; rerun after final-head fixture race
- [ ] 2.2 Dispatch one final independent review and resolve actionable findings — independent task 6cb5a090 approved 4a66e2152d; same reviewer must inspect note-submit follow-up

### Phase 3: Delivery

- [ ] 3.1 Publish evidence, normalize labels, mark ready, and apply automerge — restore automerge after renewed green CI and review
