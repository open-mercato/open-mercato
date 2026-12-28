# UI/message clarity maintenance basket

Status: complete for this admitted basket; the parent 31-source consolidation remains in progress.

## Goal

Consolidate #12778's unique pending/ready reply regression coverage and #9616's related UI/message-clarity planning record in #12889. Reply runtime behavior already ships through #12793. The old clarity plan remains pending; this basket does not implement its feature requests.

Source doc: .ai/runs/2026-11-15-qa-reported-list-clarity.md

## Scope and non-goals

Only the MessageComposer test, the unchanged original clarity plan and this execution plan. No production, dependency, API/schema, shared contract, generated or design-governance change. No replay of the already merged reply guard or incidental dependency-array reorder. The old source plan is preserved as data, not adopted as instructions to implement its goals or run old commands. No base merge or QA/CI waiver.

Issues #7892 and #1976 are OPEN and remain open. No Work Inbox navigation labeling, Messages All-folder explanation or draft-timestamp implementation/feature QA is claimed here. The original source checklist retains all four pending steps and future QA obligations. Source #12778's issue #12733 is already closed; its provenance remains referenced without reopening it.

## Source mappings and credits

| Source | Complete disposition | Preserved commit |
| --- | --- | --- |
| #12778, 5d411e41e3ea67b49053cdc4bcb23494e7c6e7ca | Runtime already merged in #12793, 4a86c584b348ac5ecc95cc97d702d6b5047c4f03, with bot coauthor credit | Existing main history retained |
| #12778, 68ad003056a376caef59194c61626c61b228ed36 | Pending-policy runtime guard also merged; only the unique pending/ready test hunk is ported | dfa07e693080e1a6273968c506b01ac870a40362, explicit partial-port body and Source-Commit |
| #9616, 82982a0b497b8ef8e093edeb42c55ca0e894e181 | Complete plan-only artifact preserved unchanged, with pending feature checklist | b68c6066fdddf7be9c4f7165fb4a418a2735d620, cherry-pick -x |

Both carried originals are authored by open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>. The test authored date is 2026-12-16T17:17:37+01:00; plan authored date is 2026-11-15T18:45:05+01:00. Original author/email/date and all coauthor trailers match; neither source contains coauthor trailers. Parent reconciliation commits do not replace original authorship. Original approvals are historical provenance only.

Base: 2228a0063bfdbdeb72d7ce8aec6aff610ec7b211. First plan commit cfbc2fc31642bec67c6ce8af482807177a5eabf1 opened this watchable draft. The initial duplicate classification was refined after identifying the unique test hunk; no parent regression branch was carried. Historical plan-only attempt6e6ee17 and residual581f938 remain in branch history.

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

## Verification and parent acceptance

Runner: local. Test file is byte-identical to source68ad. Child and parent each pass32 tests in MessageComposer, AttachmentsSection and upload suites; strict source/test TypeScript and whitespace pass. Immutable current-lock installation used Node24.22.3/Yarn4.17.1 with lifecycle scripts disabled and no shared hardlink writes. Native production app build and cold/warm readiness pass; the supported CI flag skips Next's duplicate whole-app typecheck while strict affected-source types pass separately. No whole-repository test/typecheck gate is claimed under the operator lean settings.

Three child substantive source assessments found no in-scope defect. Parent applied exact-head triage for the operator-authorized auto-create pre-completion draft chain, then performed three formal source-review/autofix passes, no new finding or artificial fix:

- https://github.com/open-mercato/open-mercato/pull/12889#pullrequestreview-6380014170
- https://github.com/open-mercato/open-mercato/pull/12889#pullrequestreview-6380014443
- https://github.com/open-mercato/open-mercato/pull/12889#pullrequestreview-6380014735

These author-account COMMENT records are not native independent approvals. Parent independently checked test efficacy, real policy/consumer code, original authorship, runtime provenance, scope, result JSONs and representative pending/error/mobile screenshots.

Three actual browser/API rounds pass at dbf7666839f6b6ddde4d0b2833d8e1293bfb7a6b. Seven screenshot references are published. Static checks and unit reruns are not counted as live QA:

| Round | Actual observable result | Evidence |
| --- | --- | --- |
| 1 | Denied/allowed attachment controls; direct403; real reply201 without attachment calls/IDs while new-scope nav policy is held | https://github.com/open-mercato/open-mercato/pull/12889#issuecomment-7784740296 |
| 2 | Real staged upload UUID survives reply201; after exposure/revocation, visible403 and zero reply requests | https://github.com/open-mercato/open-mercato/pull/12889#issuecomment-7784746536 |
| 3 | Narrow tenant actor switches through real topbar, navigates to selected-scope message and sends long375px text reply201 without attachment calls/IDs | https://github.com/open-mercato/open-mercato/pull/12889#issuecomment-7784753075 |

Pending-policy QA retains prior chrome while the actual new-scope response is held; it does not fabricate grants. Organization QA does not claim an unsaved composer survives switching. Native HTTP APIs and self-contained fixtures use the owned ephemeral app, not a developer database or BASE_URL-only suite. All later changes are documentation only, including the preserved source plan; no Work Inbox or All-folder feature QA is claimed.

Supplementary documentation review/QA passes verify: (1) unchanged planning payload, source author/date/coauthors and source-SHA trailer; (2) all four pending requirements, both existing spec paths and open issue relationships; (3) Markdown parsing, active-versus-historical Progress separation, three-file scope, source-only behavior and whitespace. No third-party automation footer/action URL is copied. This file is the current Tracking plan; the November source checklist is pending historical intent.

### Phase 5: Stabilize reported CI

5.1 Carry the independently reviewed calendar assertion correction while retaining target-organization label and old-event isolation checks.
5.2 Validate this port and publish current-head CI evidence; keep registry401/429 failures and pending hosted gates unwaived.

## Risks, limits and cleanup

- CI follow-up: Calendar’s unchecked-view precondition can contradict URL-restored or retained Agenda state. The fix waits for actual target-organization data and then excludes the previous event. Docker registry401/429 failures are a separate unresolved prerequisite; no skip, retry, credential or workflow-policy change is included.

Hosted product checks were draft-gated; fresh reported checks and native independent approval remain unwaived. Original source calendar Agenda/staff report-history failures are diagnosed history, not a current-head baseline waiver. Ready promotion is for review, not merge. No personal QA sign-off, old-approval transfer or base merge is supplied.

Fixture-deletion QueryIndexScopeError is disclosed without a changed-line cause. All API-created users, roles, messages, uploads and organizations are deleted. Owned browser/runtime/worker PIDs are dead, both disposable PostgreSQL containers removed and ports43451/44771 closed. Parent retains root-owned acceptance claims through finalization and releases only those claims afterward. Critical default-branch Dependabot630 was reported by push; this basket does not investigate or fix it.

Source #12778 closes only as superseded by main runtime plus this credited residual test; source #9616 closes only as a superseded planning record. Original branches and issue provenance remain intact. The other 31-source baskets and unanswered ownership/compatibility choices remain outside this checklist.

## Progress
PR: #12889

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Narrow carry-forward

- [x] 1.1 Preserve only the unique pending/ready source test hunk; runtime is already on main. — dfa07e693080e1a6273968c506b01ac870a40362
- [x] 1.2 Run scoped composer and attachment tests, scoped type checking/lint. — dbf7666839f6b6ddde4d0b2833d8e1293bfb7a6b;32 tests/strict types and whitespace pass, independently repeated by parent

### Phase 2: Review and live QA

- [x] 2.1 Review/autofix and live QA round 1: denied/allowed attachment grants and pending policy. — dbf7666839f6b6ddde4d0b2833d8e1293bfb7a6b
- [x] 2.2 Review/autofix and live QA round 2: exposed attachments, staged IDs, refresh failure. — dbf7666839f6b6ddde4d0b2833d8e1293bfb7a6b
- [x] 2.3 Review/autofix and live QA round 3: never-exposed text-only reply after organization switch. — dbf7666839f6b6ddde4d0b2833d8e1293bfb7a6b

### Phase 3: Handoff

- [x] 3.1 Record exact heads, credits, hosted failures, round evidence, limitations and cleanup; retain draft and release owned claims. — 5696899fb8b3658b48562bb26706fc6b221b14fa; child draft hold fulfilled, then parent acceptance resolves final transitions

### Phase 4: Preserve related pending planning

- [x] 4.1 Preserve the complete plan-only source with original authorship and pending feature checklist. — b68c6066fdddf7be9c4f7165fb4a418a2735d620
- [x] 4.2 Verify the planning record in three documentation-review/QA passes and retain open issues. — c479faa10e4753809750de087fd5ea3f3473ff97

### Phase 5: Stabilize reported CI

- [x] 5.1 Correct calendar scope assertions without requiring a transient view reset. — 264695b223faca48e686612edcb6c1f8efbb7447 (reviewed source5737eb0062; port patch/author/date match, scoped types and one-test native collection pass; live CI remains pending)
- [ ] 5.2 Validate and publish current-head CI evidence without waiving infrastructure failures.
