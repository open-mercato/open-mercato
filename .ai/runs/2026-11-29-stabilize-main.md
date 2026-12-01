# Stabilize main — 2026-11-29

## Goal

Verify current main with the complete CI suite on an isolated stabilization PR, repair confirmed root causes, and add `automerge` only after green checks and independent review.

## Scope

Branch: `stabilize/main-2026-11-29-1600`, based on `origin/main` at `714940bb5c3b9b693f95ae1b807fca198f01a268`.
Source doc: .ai/specs/2026-11-25-batch-merge-and-green-tag-release-process.md
Engine: om-auto-create-pr (steps: 4, --loop: no)
Claim run: 1445efa9-8c05-4595-90ad-bd1fc6a76f6e
Claim comment: 7258032103
Claim lock: refs/om-locks/pr-11165 at c4a66a0f395c114be5747667ad001468ff2a410d

Existing main already supports `ci-full`, all 15 integration shards on same-repository stabilization heads, draft stabilization CI, and independent PR concurrency. Preserve these controls. The recorded main snapshot passed full CI run 46274771744, including all 15 integration shards and merged coverage. PR #10850 is a separately owned older stabilization run and is outside this run's scope.

The date-only branch already belongs to merged PR #11083. This scheduled occurrence uses the 1600 suffix to preserve that branch and its reviewed history. An initial push restored the old remote branch at its unchanged tip; no source history was changed.

Non-goals: merging into main, changing QA or review policy, weakening tests, changing public contracts, taking over other runs, production changes, or unrelated cleanup.

## Implementation Plan

### Phase 1: Diagnose and repair

1.1 Audit recent main runs independently and verify full-suite draft execution; reproduce and fix any confirmed current failures with regression tests. Keep all repairs on this branch.

### Phase 2: Validate

2.1 Run targeted checks for repairs and the configured ordered local gate when code changes require it. Verify every current-head CI workflow and all 15 integration shards; repair failures until green.

### Phase 3: Review and hand off

3.1 Dispatch exactly one final independent review through cezar after implementation; inspect its evidence and address findings without merging unreviewed work.
3.2 Publish validation and review evidence, complete the checklist, and prepare the PR for handoff. The driver then verifies the final bookkeeping head, adds `automerge` only with green current-head CI, and releases its claim.

## Risks

- Main may advance while this fixed snapshot is tested; report the exact tested commit.
- No failure is assumed from historical red runs that newer main already fixed. A passing snapshot needs no invented source edits.
- Local dependencies are not installed initially. For a plan-only change the docs gate is manual reread plus `git diff --check`; no docs lint command is configured. Any later source fix must run the configured gate. CI remains the full integration environment.
- Review/QA requirements and host approval still apply to any eventual merge; adding `automerge` grants no waiver.

## Verification evidence

- [Main full CI](https://github.com/open-mercato/open-mercato/actions/runs/46274771744) passed on source `714940bb5c3b9b693f95ae1b807fca198f01a268`.
- [PR full CI](https://github.com/open-mercato/open-mercato/actions/runs/46278063383) passed on `7810caaf6970eff07cbc195c3204a435db233316`, with all 15 shards, merged coverage and all active checks green. All four exact-head workflows completed successfully; four scope-dependent checks were intentionally skipped.
- Latest 12 main runs at audit completion: ten successes and two cancellations. Historical Support Inbox failure 46194834528 is already fixed by merged PR #11083. No source repair was needed in this run.
- Runner: local for the docs-only gate. Complete diff reread and `git diff origin/main...HEAD --check` passed. No docs lint is configured; the eight source-gate commands were not run locally for this plan-only change. Hosted full validation passed.
- Initial read-only audit dispatch failed before a model turn because its restricted tool grant was unsupported. Parent completed the audit. Exactly one final review was dispatched; no child changes were merged.
- [Independent final review](https://github.com/open-mercato/open-mercato/pull/11165#pullrequestreview-6103614130) inspected `7810caaf6970eff07cbc195c3204a435db233316`: native approve, no findings. Parent independently verified the review, unchanged source tree, diff check and full-scope logs/matrix. GitHub rejected same-App formal approval; an eligible host reviewer remains required. This grants no review or QA waiver.
- Final plan bookkeeping does not change source. Its exact-head CI must also pass before `automerge` is applied. The driver owns that final check and claim cleanup; no merge is authorized.

## Progress

PR: #11165

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Diagnose and repair

- [x] 1.1 Audit recent main runs independently and verify full-suite draft execution — 7810caaf6970eff07cbc195c3204a435db233316

### Phase 2: Validate

- [x] 2.1 Verify targeted checks and full current-head CI — 7810caaf6970eff07cbc195c3204a435db233316

### Phase 3: Review and hand off

- [x] 3.1 Complete final independent review — 7810caaf6970eff07cbc195c3204a435db233316
- [x] 3.2 Publish evidence and prepare the green PR for automerge — fb12a1ddb6
