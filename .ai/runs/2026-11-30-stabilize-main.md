# Stabilize main — 2026-11-30

## Goal

Verify main with a full PR CI run, fix demonstrated root causes on `stabilize/main-2026-11-30`, and apply `automerge` only after all current-head checks pass and independent review approves.

## Scope

Start from `origin/main` at `581e904cc8e0cadfc0f3769b00a7e129f7995246`. Inspect main CI and the PR's complete 15-shard suite; keep any necessary fixes on this branch. Existing `ci-full` and same-repository stabilization-draft overrides will be reused if already correct.

Non-goals: merge to main, waive checks or QA, rewrite history, change application behavior without a demonstrated CI defect, or modify unrelated active stabilization PRs.

Source doc: .ai/specs/2026-11-25-batch-merge-and-green-tag-release-process.md

## Implementation Plan

### Phase 1: Establish evidence

1.1 Independently inspect main runs and verify full-suite routing; open the draft PR with `ci-full`.

### Phase 2: Repair and validate

2.1 Fix demonstrated CI root causes with regression tests, or document that no repair is needed; validate the complete PR suite.

### Phase 3: Independent review and handoff

3.1 Dispatch one final read-only review against the finished branch and address actionable findings.

3.2 Publish verification and review evidence, release claims, and mark ready with `automerge` only when every current-head check is green.

## Risks

- Main moves during the run; this run verifies the recorded base and the PR merge revision, not future main commits.
- Main's latest CI run 46315601235 already passes all 15 integration shards. No defect is assumed from the scheduled task text.
- The existing workflow already implements `ci-full` and full-suite CI on same-repository `stabilize/*` drafts. Avoid duplicate workflow changes.
- Local dependencies are absent; prefer the complete remote CI evidence over installing a second full environment for a documentation-only result. Any local validation limitation will be recorded explicitly.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Establish evidence

- [ ] 1.1 Independently inspect main runs and verify full-suite routing; open the draft PR with `ci-full`.

### Phase 2: Repair and validate

- [ ] 2.1 Fix demonstrated CI root causes with regression tests, or document that no repair is needed; validate the complete PR suite.

### Phase 3: Independent review and handoff

- [ ] 3.1 Dispatch one final read-only review against the finished branch and address actionable findings.
- [ ] 3.2 Publish verification and review evidence, release claims, and mark ready with `automerge` only when every current-head check is green.
