# Text-only reply maintenance basket

## Goal
Carry source PR #12778 onto current main as a separately credited draft, allowing text-only replies without attachment access while preserving attachment refresh failures after exposure.

## Scope
Only message composer hook, form groups, their tests, and this plan. No other maintenance sources, public contract changes, architecture, dependencies, pipeline code, source closure, ready promotion, or base merge.

## Sources and ownership
Source: https://github.com/open-mercato/open-mercato/pull/12778 at 68ad003056a376caef59194c61626c61b228ed36.
Both original fix 5d411e41e3ea67b49053cdc4bcb23494e7c6e7ca and pending-policy correction 68ad003056a376caef59194c61626c61b228ed36 retain author/date and cherry-pick provenance.
Base: origin/main 2228a0063bfdbdeb72d7ce8aec6aff610ec7b211, with no parent regression commits.
Run: 226efe34-74cc-4373-96f8-278bbaeed825. Source atomic lock: 689d9ff1d8a55f31797d083833cfd8297d5b1015; actor pkarw. No foreign claim, assignee, or in-progress signal before acquisition. Source approval by Mllkmoha and current-head triage are provenance only.
Installed shared om-auto-create-pr applies; .ai/skills/om-auto-create-pr/SKILL.md is absent in this checkout and origin/main. Explicit task instructions control draft-only delivery and scoped validation.

## Implementation Plan
### Phase 1: Narrow carry-forward
1.1 Preserve both source patches and adapt only to current callers.
1.2 Run scoped composer and attachment tests, scoped type checking/lint.
### Phase 2: Review and live QA
2.1 Review/autofix and live QA round 1: denied/allowed attachment grants and pending policy.
2.2 Review/autofix and live QA round 2: exposed attachments, staged IDs, refresh failure.
2.3 Review/autofix and live QA round 3: never-exposed text-only reply after organization switch.
### Phase 3: Handoff
3.1 Record exact heads, credits, hosted failures, round evidence, limitations and cleanup; retain draft and release owned claims.

## Validation and risks
Runner: local (no running Compose app containers). Fresh immutable install with lifecycle scripts disabled and current committed lock; no shared hardlinked dependencies. Node 24 / Corepack Yarn 4.17.1. Tests/types/lint scoped to changed surfaces. Any required package/app build uses outer cezar heavy lock. Managed disposable runtime through native mercato CLI with complete environment injection and exact spec filter. No developer database, existing DB reset or migration. Synthetic records are cleaned up. Live QA requires actual browser/API execution, screenshots and per-round reports; unit tests never count as live QA.
Source hosted workflow 49844080793 has failing shards 5/15 (calendar Agenda remains unchecked after org switch) and 11/15 (staff report history permission/scope test); logs inspected, no baseline waiver.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Narrow carry-forward
- [ ] 1.1 Preserve both source patches and adapt only to current callers.
- [ ] 1.2 Run scoped composer and attachment tests, scoped type checking/lint.
### Phase 2: Review and live QA
- [ ] 2.1 Review/autofix and live QA round 1: denied/allowed attachment grants and pending policy.
- [ ] 2.2 Review/autofix and live QA round 2: exposed attachments, staged IDs, refresh failure.
- [ ] 2.3 Review/autofix and live QA round 3: never-exposed text-only reply after organization switch.
### Phase 3: Handoff
- [ ] 3.1 Record exact heads, credits, hosted failures, round evidence, limitations and cleanup; retain draft and release owned claims.

## Duplicate blocker — 2026-12-16

Fresh main already contains the production changes through merged PR [#12793](https://github.com/open-mercato/open-mercato/pull/12793), squash commit `4a86c584b348ac5ecc95cc97d702d6b5047c4f03`, merged 2026-12-16T19:21:17Z. This includes the pending-policy submission guard and bot coauthor credit. Comparing all three files against source head shows identical form groups, identical hook logic (dependency array ordering only), and one regression-coverage difference: main lacks the source's pending/ready test parameterization.

The initial source cherry-pick conflicted because it would revert the pending-policy guard; it was aborted. Neither source commit was applied to this branch. No source changes remain. Draft [#12889](https://github.com/open-mercato/open-mercato/pull/12889) contains only this plan. No parent regression commits were carried.

Scoped verification at plan-only head cfbc2fc31642bec67c6ce8af482807177a5eabf1: 31 tests passed across MessageComposer, AttachmentsSection, and AttachmentsSection.upload (3 suites). Immutable current-lock installation completed under Node24.22.3/CorepackYarn4.17.1 with lifecycle scripts disabled and worktree-local node_modules. Existing peer-dependency warnings remain; no lock changes.

The duplicate-detection gate stopped implementation before review/QA. All three live QA rounds are NOT EXECUTED; no screenshots, browser/API evidence, or formal review approval is claimed. No runtime, disposable DB or synthetic records were created. No production code change means no additional build/type/lint run. Source CI failures remain unwaived.

Parent must reconcile this source with merged #12793 and decide disposition of this plan-only draft. Source #12778 remains open and replacement remains draft. Own claims are released before handoff.
