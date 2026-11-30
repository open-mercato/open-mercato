# Stabilize main — scheduled 08:00 occurrence

## Goal

Verify current main with a full stabilization PR run, repair demonstrated CI root causes, and add `automerge` only after exact-head CI is green and the final independent review approves.

## Scope

Base: `e9d95a72f598056a64ea469814fa24d2a186f9fe` on `origin/main`.
Branch: `stabilize/main-2026-11-30-0800`. The originally requested dated branch and plan were already completed and merged in PR #11238 before this scheduled occurrence; the time suffix preserves that completed run.

Inspect main CI and snapshot failures, reuse the existing `ci-full`/stabilization-draft routing, and keep all justified repairs on this branch. The parent owns code changes and verification. One read-only child investigates snapshot failures; one final independent review child evaluates the finished branch.

Non-goals: merging into main, changing release/publishing behavior, waiving checks, altering public contracts without justification, or inventing repairs when tests already pass.

Source doc: .ai/specs/2026-11-25-batch-merge-and-green-tag-release-process.md

## Implementation Plan

### Phase 1: Establish evidence

1.1 Open a full-suite draft PR and independently investigate main and snapshot failures.

### Phase 2: Repair and verify

2.1 Repair reproducible root causes with regression coverage, or document superseded failures.
2.2 Run appropriate local validation and the PR's complete 15-shard CI suite; iterate on failures.

### Phase 3: Independent review and handoff

3.1 Dispatch the final review against the finished branch and address actionable findings.
3.2 Publish exact-head CI and review evidence, mark ready, and apply `automerge` only when green.

## Risks

- Main continues moving; evidence must identify exact revisions.
- Latest main CI run 46373287110 is still running; earlier runs 46368257315 and 46363705170 passed.
- Snapshot run 46311301400 failed in standalone integration and canary checks. Later snapshot runs must be inspected before deciding whether a current defect remains.
- Full-suite label and draft overrides already exist, so no duplicate workflow change is planned.
- Local dependencies are absent in this worktree. Record the chosen runner and any validation limitations; do not represent missing checks as passes.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Establish evidence

- [ ] 1.1 Open a full-suite draft PR and independently investigate main and snapshot failures.

### Phase 2: Repair and verify

- [ ] 2.1 Repair reproducible root causes with regression coverage, or document superseded failures.
- [ ] 2.2 Run appropriate local validation and the PR's complete 15-shard CI suite; iterate on failures.

### Phase 3: Independent review and handoff

- [ ] 3.1 Dispatch the final review against the finished branch and address actionable findings.
- [ ] 3.2 Publish exact-head CI and review evidence, mark ready, and apply `automerge` only when green.
