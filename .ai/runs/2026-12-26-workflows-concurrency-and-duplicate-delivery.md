# Execution Plan: Workflows Concurrency (G32) & Duplicate-Delivery Races

- **Owner:** kmrosiek
- **Branch:** `fix/workflows-concurrency-and-duplicate-delivery`
- **Base:** `main`
- **Source doc:** `.ai/specs/enterprise/agent-orchestrator/2026-07-06-agent-orchestrator-performance-hardening.md` (concurrency default decision superseded per maintainer approval)
- **Related PRs:** Supersedes `#13223` (`parallel-handler.ts` branch resume claim) with full `WorkflowInstance -> WorkflowBranchInstance -> StepInstance` locking, `timer-handler.ts` transactional claim, `activity-worker-handler.ts` `branchInstanceId` forwarding, and PostgreSQL concurrency coverage.

## Goal

Eliminate four duplicate-delivery race conditions in `@open-mercato/core` (`workflows`), unify and validate `WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY` (with legacy `WORKFLOW_WORKER_CONCURRENCY` fallback), and raise the `workflow-activities` worker default concurrency from `1` to `5`.

## Scope

- `packages/core/src/modules/workflows/lib/parallel-handler.ts`
- `packages/core/src/modules/workflows/lib/timer-handler.ts`
- `packages/core/src/modules/workflows/lib/error-handler.ts`
- `packages/core/src/modules/workflows/lib/workflow-executor.ts`
- `packages/core/src/modules/workflows/lib/activity-worker-handler.ts`
- `packages/core/src/modules/workflows/lib/activity-executor.ts`
- `packages/core/src/modules/workflows/lib/activity-queue-types.ts`
- `packages/core/src/modules/workflows/lib/task-sla.ts`
- `packages/core/src/modules/workflows/workers/workflow-activities.worker.ts`
- `packages/core/src/modules/workflows/workers/workflow-invoke-agent.worker.ts`
- `packages/core/src/modules/workflows/data/entities.ts`
- `packages/core/src/modules/workflows/data-exit.ts`
- `packages/core/src/modules/workflows/migrations/` (additive `user_tasks.reminders_sent` jsonb migration + snapshot)
- `packages/core/src/modules/workflows/lib/__tests__/` & `workers/__tests__/` (unit + PostgreSQL concurrency tests)
- `apps/mercato/.env.example` & `packages/create-app/template/.env.example` (via `yarn template:sync:fix`)
- `apps/docs/docs/deployment/agent-orchestration-scaling.mdx`
- `.ai/specs/enterprise/agent-orchestrator/2026-07-06-agent-orchestrator-performance-hardening.md` (changelog note)

### Explicit Non-goals

- `G29` (`handleAutomatedStep` async pause) — separate design task.
- `agent_orchestrator` and `ai-assistant` modules.
- Running `yarn db:migrate` locally (migration + snapshot ship in the PR).

## Implementation Plan

### Phase 1: Branch Timer & Parallel Resume Race
- **1.1** Lock `WorkflowInstance -> WorkflowBranchInstance -> StepInstance` (`PESSIMISTIC_WRITE`) in `resumeBranch`, enforce `requireActiveExitStep` / `expectedStepType` / `expectedBranchStatuses`, move branch `TIMER_FIRED` logging inside the `em.transactional` claim in `fireTimer`, forward `branchInstanceId` in `activity-worker-handler.ts`, and cover with unit + PostgreSQL concurrency tests.

### Phase 2: Error Handler & Sub-Workflow Parent Resume Races
- **2.1** Guard `runWorkflowErrorHandler` with `PESSIMISTIC_WRITE` on `failedInstance`, persist `metadata.errorHandlerRuns[attemptKey]` keyed by `retryCount` (preserving post-retry failures while deduplicating concurrent/sequential deliveries), call `executeWorkflow(..., { initialExecutionOnly: true })`, and cover with unit + PostgreSQL concurrency tests.
- **2.2** Guard `resumeParentAfterSubWorkflow` (`FAILED` and output-validation failure paths, plus terminal-status early skip preventing retry loops) and `completeWorkflow` (`FAILED` / `COMPLETED` paths) with `PESSIMISTIC_WRITE` and terminal-status checks, and cover with unit + PostgreSQL concurrency tests.

### Phase 3: Task SLA Reminder Race (`user_tasks.reminders_sent` Migration)
- **3.1** Add additive nullable `reminders_sent` (`jsonb`) column on `UserTask` with MikroORM migration + snapshot, thread `fireAt` from both workers into `runTaskSlaJob`, deduplicate identical `fireAt` schedules in `computeTaskSlaSchedule`, atomically claim reminders via conditional `UPDATE` without modifying `updated_at` (preserving `/reassign` optimistic locking), and cover with unit + PostgreSQL concurrency tests.

### Phase 4: G32 Env Unification, Validation & Default Concurrency `1 -> 5`
- **4.1** Unify `WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY` (with fallback to `WORKFLOW_WORKER_CONCURRENCY`) and positive-int validation (`1..20`) across `workflow-activities.worker.ts`, 3 producers, and `workflow-invoke-agent.worker.ts`; raise `DEFAULT_CONCURRENCY` from `1` to `5`; document in `apps/mercato/.env.example` (+ `yarn template:sync:fix`), `apps/docs/docs/deployment/agent-orchestration-scaling.mdx`, and the `2026-07-06` spec changelog; add unit tests.

### Phase 5: Validation, Review & PR Finalization
- **5.1** Run package builds, generation, scoped typecheck, workflows unit + PostgreSQL integration tests, `yarn template:sync`, self-review diff, normalize PR body/labels, and flip PR to ready.

## Risks

- Additive `user_tasks.reminders_sent` migration must match MikroORM snapshot cleanly and must not alter `user_tasks.updated_at` during reminder claim (would cause 409 conflicts on `/reassign`).
- Lock order across all handlers must strictly follow `WorkflowInstance -> WorkflowBranchInstance -> StepInstance` to avoid deadlocks.
- Changing `workflow-activities` default concurrency from `1` to `5` affects dedicated `mercato queue worker workflow-activities` processes (explicitly approved by maintainer; `queue worker --all` remains clamped to `1` under default DB connection budget `20`).

## Progress

PR: #14472

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Branch Timer & Parallel Resume Race

- [x] 1.1 Harden branch timer and parallel branch resume claim with unit and Postgres tests — 4df6e81a97f

### Phase 2: Error Handler & Sub-Workflow Parent Resume Races

- [x] 2.1 Harden workflow_error_handler idempotency with unit and Postgres tests — c9ab05d63f0
- [x] 2.2 Harden resume_subworkflow_parent FAILED path and completeWorkflow locking with unit and Postgres tests — eaba043608b

### Phase 3: Task SLA Reminder Race

- [x] 3.1 Add user_tasks.reminders_sent migration and atomic conditional claim for task_sla reminders — 62c45635a36

### Phase 4: G32 Env Unification, Validation & Default Concurrency

- [x] 4.1 Unify workflow-activities concurrency env var, add validation, raise default 1 -> 5, and sync docs/.env.example — ec8978fc871

### Phase 5: Validation, Review & PR Finalization

- [x] 5.1 Run validation gate, code review pass, and finalize PR — e5a9ca45623
