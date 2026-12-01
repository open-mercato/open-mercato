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

## Risks
Main continues to move; this branch is a snapshot of main 4664687cf8. Never weaken assertions or guards to obtain green CI. Local environment limits and CI failures will be recorded explicitly. Runner: local. The long cockpit TMPDIR exceeds the Unix socket path limit used by tsx; the gate uses a short task-owned TMPDIR under /tmp. No repository change is needed for this local limitation.

## Progress
PR: #11366

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Diagnosis and fixes

- [ ] 1.1 Independently diagnose failed integration shards
- [x] 1.2 Implement minimal root-cause corrections and regression coverage — df3ec233d4

### Phase 2: Verification and review

- [ ] 2.1 Run configured local validation in order and the full PR CI suite
- [ ] 2.2 Dispatch one final independent review and resolve actionable findings

### Phase 3: Delivery

- [ ] 3.1 Publish evidence, normalize labels, mark ready, and apply automerge
