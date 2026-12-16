# Text-only reply maintenance basket

Status: complete for the residual test basket; the parent 31-source consolidation remains in progress.

## Goal
Consolidate source #12778's unique pending/ready reply regression coverage and source #9616's related UI/message-clarity planning record in #12889. Reply production behavior already ships through #12793. The old clarity plan remains pending; this basket does not implement its feature requests.

## Scope
Only packages/ui/src/backend/messages/__tests__/MessageComposer.test.tsx, the unchanged .ai/runs/2026-11-15-qa-reported-list-clarity.md source plan, and this execution plan. No other maintenance sources, public contract changes, architecture, dependencies, pipeline code or base merge. The source #9616 plan is preserved as data, not adopted as instructions to implement or run its old validation commands. Parent acceptance owns the authorized ready/source-supersession transitions after verification.

## Sources and ownership
Source: https://github.com/open-mercato/open-mercato/pull/12778 at 68ad003056a376caef59194c61626c61b228ed36.
Runtime provenance: source5d411e41e3ea67b49053cdc4bcb23494e7c6e7ca and the pending-policy guard already ship in main squash4a86c584b348ac5ecc95cc97d702d6b5047c4f03 (#12793), including bot coauthor credit. Only the meaningful test hunk from68ad003056a376caef59194c61626c61b228ed36 is partially ported here, preserving its original bot author/email/date and explicit Source-Commit provenance. No empty credit commit or claim of full production replay.
Base: origin/main 2228a0063bfdbdeb72d7ce8aec6aff610ec7b211, with no parent regression commits.
Run: 226efe34-74cc-4373-96f8-278bbaeed825. Source atomic lock: 689d9ff1d8a55f31797d083833cfd8297d5b1015; actor pkarw. No foreign claim, assignee, or in-progress signal before acquisition. Source approval by Mllkmoha and current-head triage are provenance only.
Installed shared om-auto-create-pr applies; .ai/skills/om-auto-create-pr/SKILL.md is absent in this checkout and origin/main. Explicit task instructions control draft-only delivery and scoped validation.

## Implementation Plan
### Phase 1: Narrow carry-forward
1.1 Preserve only the unique pending/ready source test hunk; runtime is already on main.
1.2 Run scoped composer and attachment tests, scoped type checking/lint.
### Phase 2: Review and live QA
2.1 Review/autofix and live QA round 1: denied/allowed attachment grants and pending policy.
2.2 Review/autofix and live QA round 2: exposed attachments, staged IDs, refresh failure.
2.3 Review/autofix and live QA round 3: never-exposed text-only reply after organization switch.
### Phase 3: Handoff
3.1 Record exact heads, credits, hosted failures, round evidence, limitations and cleanup; retain draft and release owned claims.
### Phase 4: Preserve related pending planning
4.1 Preserve the complete plan-only source with original authorship and pending feature checklist.
4.2 Verify the planning record in three documentation-review/QA passes and retain open issues.

## Validation and risks
Runner: local (no running Compose app containers). Fresh immutable install with lifecycle scripts disabled and current committed lock; no shared hardlinked dependencies. Node 24 / Corepack Yarn 4.17.1. Tests/types/lint scoped to changed surfaces. Any required package/app build uses outer cezar heavy lock. Managed disposable runtime through native mercato CLI with complete environment injection and exact spec filter. No developer database, existing DB reset or migration. Synthetic records are cleaned up. Live QA requires actual browser/API execution, screenshots and per-round reports; unit tests never count as live QA.
Source hosted workflow 49844080793 has failing shards 5/15 (calendar Agenda remains unchecked after org switch) and 11/15 (staff report history permission/scope test); logs inspected, no baseline waiver.

## Progress
PR: #12889

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Narrow carry-forward
- [x] 1.1 Preserve only the unique pending/ready source test hunk; runtime is already on main. — dfa07e693080e1a6273968c506b01ac870a40362
- [x] 1.2 Run scoped composer and attachment tests, scoped type checking/lint. — 581f938dc5; 32 tests/3 suites, strict source/test TypeScript and diff whitespace check pass.
### Phase 2: Review and live QA
- [x] 2.1 Review/autofix and live QA round 1: denied/allowed attachment grants and pending policy.
- [x] 2.2 Review/autofix and live QA round 2: exposed attachments, staged IDs, refresh failure.
- [x] 2.3 Review/autofix and live QA round 3: never-exposed text-only reply after organization switch.
### Phase 3: Handoff
- [x] 3.1 Record exact heads, credits, hosted failures, round evidence, limitations and cleanup; retain draft and release owned claims. — dbf7666839f6b6ddde4d0b2833d8e1293bfb7a6b verified; parent acceptance below resolves the draft hold

## Previous attempt — superseded duplicate classification, 2026-12-16

Fresh main already contains the production changes through merged PR [#12793](https://github.com/open-mercato/open-mercato/pull/12793), squash commit `4a86c584b348ac5ecc95cc97d702d6b5047c4f03`, merged 2026-12-16T19:21:17Z. This includes the pending-policy submission guard and bot coauthor credit. Comparing all three files against source head shows identical form groups, identical hook logic (dependency array ordering only), and one regression-coverage difference: main lacks the source's pending/ready test parameterization.

The initial source cherry-pick conflicted because it would revert the pending-policy guard; it was aborted. Neither source commit was applied to this branch. No source changes remain. Draft [#12889](https://github.com/open-mercato/open-mercato/pull/12889) contains only this plan. No parent regression commits were carried.

Scoped verification at plan-only head cfbc2fc31642bec67c6ce8af482807177a5eabf1: 31 tests passed across MessageComposer, AttachmentsSection, and AttachmentsSection.upload (3 suites). Immutable current-lock installation completed under Node24.22.3/CorepackYarn4.17.1 with lifecycle scripts disabled and worktree-local node_modules. Existing peer-dependency warnings remain; no lock changes.

The duplicate-detection gate stopped implementation before review/QA. All three live QA rounds are NOT EXECUTED; no screenshots, browser/API evidence, or formal review approval is claimed. No runtime, disposable DB or synthetic records were created. No production code change means no additional build/type/lint run. Source CI failures remain unwaived.

Parent must reconcile this source with merged #12793 and decide disposition of this plan-only draft. Source #12778 remains open and replacement remains draft. Own claims are released before handoff.

## Residual continuation — 2026-12-16

Parent explicitly classified this as partial overlap: main lacks the meaningful pending/ready parameterization. Resume from exact draft head6e6ee17a0e3be7af31ad89130487991a6b196e1c, never the parent regression tip or previous local autosave. Source and main exact blobs confirm that the only intended code delta is the source68ad test hunk. Production files remain byte-identical to this draft's base; dependency array ordering is untouched.

Owner run d344cd66-dad4-454f-8995-a165e65b6a05, actor pkarw, claim ref refs/om-locks/pr-12889 at a25c71c529ed9d8a96fd9ac7c7f86a4e42f7ec74. Fresh remote head6e6ee17 verified; no foreign claim/assignee/in-progress or reset. Previous source/replacement claims are released. Source stays open and replacement stays draft for parent acceptance.

Three source-review/autofix and real live browser/API QA rounds remain required. No test rerun, collection or static source comparison counts as live QA. Only observed in-scope defects may be fixed. No CI waiver or human-QA substitution.

## Completed source reviews and live QA — own head581f938dc5

Three substantive local source-review/autofix assessments found no in-scope defect; no artificial fix commit was made. These are source assessments, not independent GitHub approvals: draft12889 lacks current-head formal triage and CI explicitly refuses draft PRs. Neither gate is waived.

- Round1: actual denied/allowed attachment visibility, denied direct list403, successful text-only reply201, and reply201 while the policy response was held after a native all-organizations switch; no generic attachment list calls or attachmentIds for denied/pending cases.
- Round2: real uploaded attachment UUID appears unchanged in successful reply payload; separate actor loses permission after exposure, refresh returns403, visible error remains and no reply is posted.
- Round3: narrow tenant-bound actor switches through the real topbar to a newly created organization, navigates to its own fixture message in that selected scope, and sends a long text-only reply at375px. No attachment list/IDs.

All browser/API fixtures were created and deleted through native APIs in the task-owned ephemeral production app43451. No developer database or BASE_URL-only integration suite. Headless provider Playwright1.62.1; browser snapshots/screenshots and HTTP request evidence are retained in task assets. Initial driver probes corrected the heading accessible-name matcher (priority is included) and direct API bearer authentication; those probes are not QA rounds. Fixture cleanup API events emitted unrelated query-index delete-scope handler errors; no residual test/runtime change is inferred from those logs.

The own runtime has been stopped before this documentation checkpoint. A final exact-head native runtime verification follows this plan-only commit; its source tree is unchanged. Final per-round links, exact head mapping and cleanup are saved as parent asset text-reply-residual-coverage.md. Source12778 remains open, replacement12889 remains draft; parent owns acceptance, formal review/triage, CI and finalization. Step3.1 remains a parent-handoff checkpoint rather than a ready/closure claim.


## Parent acceptance and finalization

The preparation hold above is historical. Parent accepts the complete residual test after independent validation at dbf7666839f6b6ddde4d0b2833d8e1293bfb7a6b. It repeated all32 scoped composer/attachment tests and strict source/test TypeScript: both pass. It checked the source test blob, original author/email/date/coauthors and Source-Commit equality, runtime12793 bot credit, both-file scope, whitespace and merge compatibility. Only this plan changes after that tested head.

Exact-head triage was applied for the operator-authorized auto-create pre-completion draft chain. Parent then completed three formal source-review/autofix passes, no in-scope findings or fixes, after reviewing the child three local assessments. These author-account COMMENT records are not native independent approvals:
- Source pass 1: https://github.com/open-mercato/open-mercato/pull/12889#pullrequestreview-6380014170
- Source pass 2: https://github.com/open-mercato/open-mercato/pull/12889#pullrequestreview-6380014443
- Source pass 3: https://github.com/open-mercato/open-mercato/pull/12889#pullrequestreview-6380014735

All three exact-head real browser/API rounds pass; source tests or static checks are not substituted for them:
- Round1 denied/allowed controls,403/201 and held new-scope nav-policy reply: https://github.com/open-mercato/open-mercato/pull/12889#issuecomment-7784740296
- Round2 real staged attachment UUID, then exposed permission-revocation403 with no reply: https://github.com/open-mercato/open-mercato/pull/12889#issuecomment-7784746536
- Round3 narrow tenant actor, actual topbar organization switch and selected-scope long375px reply201: https://github.com/open-mercato/open-mercato/pull/12889#issuecomment-7784753075

Parent inspected all result JSONs, seven screenshot references and representative pending/error/mobile images. The pending browser case holds a real new-scope policy response while prior chrome remains visible; it does not fabricate grants. The organization-switch case navigates to a selected-scope detail and does not claim an unsaved composer survives switching. All fixtures deleted, owned runtimes/workers/browser contexts dead, both disposable containers removed and ports closed. QueryIndexScopeError during fixture deletion is disclosed without a changed-line cause. Native production build/cold/warm readiness and immutable current-lock assets are verified; no full-repository test/typecheck gate is claimed.

Ready promotion is for maintainer review. Hosted checks were draft-gated; fresh reported checks and native independent approval remain unwaived. No QA sign-off, old-approval transfer or base merge is supplied. Parent closes source12778 only as superseded: its runtime is already merged12793 and the unique test remains credited here. Original branch and issue provenance stay intact. Parent releases only its own acceptance claims. The other31-source baskets and unanswered ownership/compatibility decisions remain outside this checklist.


### Phase 4: Preserve related pending planning

- [x] 4.1 Preserve the complete plan-only source with original authorship and pending feature checklist. — b68c6066fdddf7be9c4f7165fb4a418a2735d620
- [x] 4.2 Verify the planning record in three documentation-review/QA passes and retain open issues. — parent documentary acceptance; no executable source change after the tested dbf7666839 head

## Planning-only source #9616

The original PR contains only `.ai/runs/2026-11-15-qa-reported-list-clarity.md`; no feature implementation is delivered by that source. This related UI/message-list planning record is carried unchanged by `cherry-pick -x` from82982a0b497b8ef8e093edeb42c55ca0e894e181 to b68c6066fdddf7be9c4f7165fb4a418a2735d620. Author is open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>, original date2026-11-15T18:45:05+01:00, no coauthor trailers. The source file and all four unchecked feature steps remain byte-identical.

Issues #7892 and #1976 are OPEN and remain open. This replacement references them without closing keywords. Work Inbox navigation labeling, the Messages All-folder explanation and draft timestamp presentation are not implemented or runtime-verified by this consolidation. The original source plan retains their requirements and future feature QA obligations. Source #9616 closes only as a superseded planning record, not a delivered feature. Source #12778's originating issue #12733 is already closed; its provenance is retained without reopening it.

Three supplementary documentation review/QA passes verify: (1) exact source payload/author/date/coauthors and source-SHA trailer; (2) all pending requirements, both existing spec paths and open issue relationships; (3) Markdown structure, active-versus-historical Progress separation, three-file scope, source-only behavior and whitespace. No third-party automation footer or action URL is copied. The current Tracking plan is this file; the old source checklist is pending historical intent, not this run's completion checklist.

The three live reply/browser rounds predate only documentation additions; no executable change followed dbf7666839. No Work Inbox or All-folder feature QA is claimed. No human QA or future implementation requirement is waived. Other original PRs under foreign ownership or compatibility decisions remain outside this accepted basket.
