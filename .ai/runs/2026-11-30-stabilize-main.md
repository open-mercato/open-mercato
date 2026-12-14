# Stabilize main — 2026-11-30

## Goal

Verify main with a full PR CI run, fix demonstrated root causes on `stabilize/main-2026-11-30`, and apply `automerge` only after all current-head checks pass and independent review approves.

## Scope

Start from `origin/main` at `581e904cc8e0cadfc0f3769b00a7e129f7995246`. Inspect main CI and the PR's complete 15-shard suite; keep any necessary fixes on this branch. Existing `ci-full` and same-repository stabilization-draft overrides will be reused if already correct.

Non-goals: merge to main, waive checks or QA, rewrite history, change application behavior without a demonstrated CI defect, or modify unrelated active stabilization PRs.

Source doc: .ai/specs/2026-11-25-batch-merge-and-green-tag-release-process.md

## Implementation Plan

### Phase 1: Establish evidence

1.1 Independently inspect main runs and verify full-suite routing; open the draft PR with `ci-full`. — 5b8bbc2ff2

### Phase 2: Repair and validate

2.1 Fix demonstrated CI root causes with regression tests, or document that no repair is needed; validate the complete PR suite. — 5b8bbc2ff2

### Phase 3: Independent review and handoff

3.1 Dispatch one final read-only review against the finished branch and address actionable findings. — bc7828e378

3.2 Publish verification and review evidence, release claims, and mark ready with `automerge` only when every current-head check is green. — bc7828e378

## Risks

- Main moves during the run; this run verifies the recorded base and the PR merge revision, not future main commits.
- Main's latest CI run 46315601235 already passes all 15 integration shards. No defect is assumed from the scheduled task text.
- The existing workflow already implements `ci-full` and full-suite CI on same-repository `stabilize/*` drafts. Avoid duplicate workflow changes.
- Local dependencies are absent; prefer the complete remote CI evidence over installing a second full environment for a documentation-only result. Any local validation limitation will be recorded explicitly.

## Verification evidence

- Main CI [46315601235](https://github.com/open-mercato/open-mercato/actions/runs/46315601235) at `581e904cc8e0cadfc0f3769b00a7e129f7995246`: success; all 15 integration shards, package/app builds, unit/type checks, lint, timezone, document multi-instance and merged coverage passed.
- Draft PR CI [46322035969](https://github.com/open-mercato/open-mercato/actions/runs/46322035969) at `5b8bbc2ff24c313db465d79d27091d5ef887fea4`: success; all 15 integration shards and all applicable jobs passed. Dependency audit was intentionally out of scope; it was skipped, not executed.
- Runner: local for the documentation-only gate. `git diff --check` passed. Existing CI routing tests passed: 226 tests, zero failures/skips, using `timeout 300 node --test scripts/__tests__/ci-full-label.test.mjs scripts/__tests__/ci-draft-gate.test.mjs scripts/__tests__/ci-concurrency.test.mjs scripts/__tests__/ci-stabilization-batch.test.mjs scripts/__tests__/resolve-ci-scope.test.ts`.
- No module, public contract, application source or workflow change was necessary. The requested override already exists in `.github/workflows/ci.yml` and `scripts/ci/resolve-ci-scope.mts`, with passing regression coverage.
- Local full build/generate/i18n/type/unit/app commands were not duplicated for this documentation-only change; the full PR CI above supplies application validation. No documentation lint command is configured.
- The attempted independent investigation child failed before starting because restricted tool grants are unsupported for its runner. No child output was accepted as evidence. The parent inspected main workflows, code and tests directly; the second and final child is reserved for independent final review without a restricted tool grant.
- Main Snapshot Release run 46315601219 was still running when inspected; publishing is outside this PR's code-validation gate and has not been represented as passing.
- After the final plan-record updates, recheck the exact current head's checks and workflows before applying `automerge`.
- Final [independent content review](https://github.com/open-mercato/open-mercato/pull/11238#pullrequestreview-6105631685) approved `bc7828e378b8ad378f13896da2e369f1ff06e3e1` with zero findings and independently reproduced all 226 passing routing tests. Checkbox/review-link follow-up is expressly covered by its administrative boundary; native approval remains required because GitHub rejected self-approval by the author App.
- Reviewed-head [CI 46325965285](https://github.com/open-mercato/open-mercato/actions/runs/46325965285) completed successfully: all 15 shards, rate-limit verification, merged coverage and applicable jobs passed. All exact-head workflows/checks were checked before applying `automerge` and marking ready. This final documentation checkpoint receives fresh CI; final status and claim release are recorded in the PR run summary.

## Progress

PR: #11238

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Establish evidence

- [x] 1.1 Independently inspect main runs and verify full-suite routing; open the draft PR with `ci-full`. — 5b8bbc2ff2

### Phase 2: Repair and validate

- [x] 2.1 Fix demonstrated CI root causes with regression tests, or document that no repair is needed; validate the complete PR suite. — 5b8bbc2ff2

### Phase 3: Independent review and handoff

- [x] 3.1 Dispatch one final read-only review against the finished branch and address actionable findings. — bc7828e378
- [x] 3.2 Publish verification and review evidence, release claims, and mark ready with `automerge` only when every current-head check is green. — bc7828e378
