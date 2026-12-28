# Execution plan — Fix PR #12653 CI blockers and merge conflict at root cause (adopted from PR #12653)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-15 because PR #12653 carried no execution plan.
**PR:** #12653 · **Branch:** `test/queue-readiness-integration-qa` · **Base:** `main`
**Author:** @pkarw — this plan interprets their intent; correct it by editing this file or commenting on the PR.
**Claim override:** `--force` explicitly authorized by @pkarw to recover stale lock `300d89e29bedbc35c546f0111782a07579622b83` (run `97f47d2f-451e-4e6c-a6ac-6c5d32b99e51`, comment #7733042138).

## 🎯 Goal
Resolve PR #12653's merge conflict with `main` and fix its three CI blockers (`docker-build`, `ephemeral-integration (14/15)` `TC-RLS-007`, and `core-timezone`) at root cause so the QD-01..QD-09 scheduler/search integration coverage PR is merge-ready.

## Scope
- Merge `origin/main` into `test/queue-readiness-integration-qa`, bringing in `8b8beb19ae` (sharded `core-timezone` job) and `727e204689` (YAML-merge fix in `scripts/__tests__/fullapp-compose-forms-encryption-key.test.mjs`).
- Forward the workflow-level `OM_BUILD_NODE_OPTIONS` (`--max-old-space-size=12288`) as a Docker build-arg in `.github/workflows/ci.yml` (`docker-build` → `Build fullapp (main app)`), matching the `ARG OM_BUILD_NODE_OPTIONS` override already exposed by `Dockerfile`.
- Fix `LocalSchedulerService` overlapping `setInterval` poll ticks and stale-snapshot re-execution in `packages/scheduler/src/modules/scheduler/services/localSchedulerService.ts`, with unit tests in `localSchedulerService.test.ts` and `schedulerDatabaseLifecycle.test.ts`.
- Make `packages/enterprise/src/modules/tenant_boundaries/__integration__/TC-RLS-007-legacy-scheduler.spec.ts` insert its fixture with `next_run_at = now() - interval '1 day'` so it is not starved behind ~900+ older overdue schedules left by prior specs in shared ephemeral CI shards.

## Non-goals
- Changing `Dockerfile`'s default `ARG OM_BUILD_NODE_OPTIONS="--max-old-space-size=8192"` (pinned by `scripts/__tests__/docker-production-runtime.test.mjs`).
- Adding RLS `jobProviders` for the 3 unrelated pre-existing enterprise system schedules (`security`, `data_exit`, `privacy`) that fail under `resolveOwnedDatabaseJobContext` — separate enterprise RLS boundary work.
- Modifying the already-approved QD-01..QD-09 scheduler/search integration tests unless required by merge or review.

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| Goal is fixing CI at root cause on PR #12653 | User prompt (`fix the ci at root cause`) + PR #12653 CI result comment #7734572868 | high |
| `core-timezone` 20m timeout is already fixed on `main` | Commit `8b8beb19ae` (`ci: shard core-timezone job (#12531)`) on `origin/main` | high |
| Merge conflict in `scripts/__tests__/fullapp-compose-forms-encryption-key.test.mjs` is superseded by `main` | Commit `727e204689` on `origin/main` fixes the assertion via `yaml` `parse(..., { merge: true })` | high |
| `docker-build` OOMs at 8 GiB because `ci.yml` omits `build-args` for `OM_BUILD_NODE_OPTIONS` | Job `152493035034` log (GC OOM at 8142 MB), `Dockerfile:244-247`, `.github/workflows/ci.yml:12,2163-2169`, commit `2e30a7bfe9` | high |
| `TC-RLS-007` starves behind ~900+ overdue shard schedules and `LocalSchedulerService` stacks overlapping ticks | Artifact `integration-test-results-14` (`restricted-scheduler-log`) on PR #12653 (`49528763359`) and `main` (`49579184040`), `localSchedulerService.ts:101-106,155-194`, `TC-RLS-007-legacy-scheduler.spec.ts:37` | high |

## Assumptions
- Proceeding directly into implementation (`auto` adoption) because @pkarw explicitly asked to "fix the ci at root cause" and replied `force` to proceed; @pkarw can amend this plan or reply on the PR to adjust scope.
- Leaving the 3 pre-existing enterprise system schedules (`security`, `data_exit`, `privacy`) untouched is the most reversible choice since they require enterprise RLS policy review and do not starve `TC-RLS-007` once its fixture sorts first.

## Risks
- Touching `.github/workflows/ci.yml`, `packages/scheduler`, and `packages/enterprise` widens the PR beyond its original test-only scope, so PR risk/QA labels and `om-auto-review-pr` will re-evaluate the expanded diff carefully.
- `docker-build` and full 15-shard ephemeral integration cannot be fully replicated without hosted CI, so hosted CI checks remain required before merge.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Add QD-01..QD-09 scheduler/search integration specs — 92f73fb022
- [x] 1.2 Address initial review findings and compose test regression — 5880c0168b

### Phase 2: Merge base and resolve conflicts

- [x] 2.1 Merge origin/main and adopt upstream fullapp-compose-forms-encryption-key.test.mjs — c6b4a6b93e

### Phase 3: Fix CI failures at root cause

- [x] 3.1 Pass workflow OM_BUILD_NODE_OPTIONS build-arg to docker-build fullapp step — c6b4a6b93e (already landed upstream in 0de4fb2e2d, brought in by merge)
- [x] 3.2 Prevent overlapping LocalSchedulerService poll ticks and stale re-execution with unit tests — 2b697cfbae
- [x] 3.3 Order TC-RLS-007 fixture due ahead of shared-shard schedule backlog — 62a232c972

### Phase 4: Validation and authoritative review

- [x] 4.1 Run full configured validation gate — local mode (all 9 commands in `.ai/agentic.config.json` passed; `LegalEntityFormClient.test.tsx` passed on immediate re-run in 52ms)
- [x] 4.2 Run om-auto-review-pr --autofix pass — approve verdict (comment-mode review due to GitHub self-approval restriction; zero blockers/majors/minors)
