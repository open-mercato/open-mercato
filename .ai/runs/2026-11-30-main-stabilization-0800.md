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
- Runner: local. The interrupted session completed build/generate/rebuild, translation checks and typecheck, but its full unit and standalone runs were stopped before completion; they are not passes. Dependencies have been restored. End-to-end standalone and exact-head PR CI remain required.

## Findings and targeted verification

- Independent investigation child `9103896c` made no tracked edits. Its evidence was checked against source and workflow logs; no child branch is merged. Snapshot runs 46311301400 and 46363705274 repeat standalone integration failures and a kernel OOM during typecheck.
- The snapshot Playwright process lacks `OM_TEST_MODE`, although the server has it; its owned-database fixture guard correctly refuses to run. The disabled-worker lane also omits the CrudForm outbox worker that the local parity harness starts.
- Password reset and magic link requests enqueue dedicated delivery queues; their tests wait for mail without draining them when automatic workers are disabled.
- CRM-020 uses `lucide-trash2`, while the actual icon class is `lucide-trash-2`.
- The clean-scaffold canary gives the container 7 GB but typecheck hardcodes an 8 GB V8 heap. A template wrapper now preserves the 8 GB host default and lets the CI gate select 5 GB, leaving memory for native allocations and Yarn. End-to-end memory proof remains pending.
- PR CI 46377844120 passed all 15 integration shards but exposed a unit-test retry race. Waiting for banner text alone did not resolve CI 46398418971: `useRevealError` focuses the error banner on a later animation frame, stealing focus from the input before Enter. Commit 618a2b11cb waits for banner focus before refocusing the input. All 22 targeted tests passed both normally and with randomized order (seed 943).
- Remaining bulk-operation and activity-editor failures are under investigation; no unproven application repair has been made.

## Progress

PR: #11253

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Establish evidence

- [x] 1.1 Open a full-suite draft PR and independently investigate main and snapshot failures. — 9982e145dd

### Phase 2: Repair and verify

Confirmed harness, queue-drain, selector, memory-wrapper and unit-test synchronization repairs landed in b57a2912df. Targeted tests passed; standalone end-to-end and remaining failure diagnosis are pending. Local build/generate/rebuild and translation sync/usage checks passed (unused keys advisory); the rest of the configured gate is running.

- [ ] 2.1 Repair reproducible root causes with regression coverage, or document superseded failures.
- [ ] 2.2 Run appropriate local validation and the PR's complete 15-shard CI suite; iterate on failures.

### Phase 3: Independent review and handoff

- [ ] 3.1 Dispatch the final review against the finished branch and address actionable findings.
- [ ] 3.2 Publish exact-head CI and review evidence, mark ready, and apply `automerge` only when green.
