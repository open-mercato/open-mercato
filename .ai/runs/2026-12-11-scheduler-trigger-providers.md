# Execution Plan — Scheduler Trigger Providers

Source doc: .ai/specs/2026-12-07-scheduler-trigger-providers.md
Spec PR: #11892
PR: #12305
Status: complete
Engine: om-auto-create-pr (steps: 13, --loop: no)

## Goal

Implement the Scheduler Trigger Providers specification (`.ai/specs/2026-12-07-scheduler-trigger-providers.md`, merged via PR #11892): introduce explicit app-owned trigger provider registration (`src/providers/scheduler.ts` and `OM_SCHEDULER_TRIGGER_PROVIDER`), ship all three OSS trigger providers as separate npm packages following the `scheduler-provider-*` convention (`@open-mercato/scheduler-provider-local`, `@open-mercato/scheduler-provider-bullmq`, `@open-mercato/scheduler-provider-postgres`), expose superadmin-only sanitized trigger health in `GET /api/scheduler/trigger-status`, `mercato scheduler status`, and Settings → Scheduled Jobs (`TriggerStatusPanel.tsx`), add opt-in multi-process PostgreSQL timing with durable occurrences, heartbeats, worker claim fencing, and active-clock auto-spawn, and ship QA scripts, Playwright integration coverage, docs, and the Delta capability archive.

## Scope

- **Provider contract & registry:** `@open-mercato/scheduler/trigger-provider` contract/runtime, `apps/mercato/src/providers/scheduler.ts`, `packages/create-app/template/src/providers/scheduler.ts`, `.mercato/generated/scheduler-providers.generated.ts`, CLI/server bootstraps, template sync, and Docker/Jest workspace wiring.
- **Provider packages & runtime bookkeeping:** `@open-mercato/scheduler-provider-local`, `@open-mercato/scheduler-provider-bullmq`, and `@open-mercato/scheduler-provider-postgres` (all exporting `schedulerTriggerProvider`), routing all four direct `bullmq` call sites behind the provider seam while preserving DI keys (`schedulerService`, `bullmqSchedulerService`, `localSchedulerService`) and bridged import paths, plus isolating runtime `last_run_at`/`next_run_at` writes from `scheduled_jobs.updated_at`.
- **Read-only trigger health:** Module-decoupled live-superadmin DI seam in `@open-mercato/shared` + `auth/di.ts`, optional `BackendChromePayload.canAccessInstallationAdmin?`, `GET /api/scheduler/trigger-status`, `mercato scheduler status` health block, and `TriggerStatusPanel.tsx` with full i18n.
- **PostgreSQL trigger provider:** `trigger_revision`, `scheduled_job_occurrences` (`mixed`, `tenantNullable: true`), and `scheduler_trigger_heartbeats` (`global`) entities, migration, snapshot, `database.ts` declarations, `@open-mercato/scheduler-provider-postgres` controller, host store, occurrence-fenced worker claim, `attention_required` surfacing, batched materialized-PK pruning, and active-clock `AUTO_SPAWN_SCHEDULER` support.
- **QA, docs & Delta archive:** `TC-SCHED-TRIGGER-STATUS.spec.ts`, `scripts/qa/scheduler-trigger-providers.ts` & `.md`, two-controller PostgreSQL concurrency/recovery tests, `BACKWARD_COMPATIBILITY.md`, `upgrade-notes/unreleased/` fragment, infrastructure/scheduler docs, and `.ai/specs/capabilities/scheduler-trigger-providers.md`.

## Non-goals

- Qualifying alternate non-BullMQ execution queue transports for `scheduler-execution` (remains reserved per the Enterprise queue provider spec).
- Exposing provider selection or broker configuration in tenant UI.
- Rewriting `scheduled-jobs/page.tsx` from a client page to an RSC root.

## Risks

- **Double-fire across providers / unset-selector regression:** Mitigated by keeping unset `OM_SCHEDULER_TRIGGER_PROVIDER` strictly on existing BullMQ/Local paths, validating incompatible queue baselines at startup, and pinning characterization tests first.
- **Cross-tenant leakage in trigger status or occurrence dispatch:** Mitigated by enforcing live installation superadmin checks fail-closed, reading only the `global` `scheduler_trigger_heartbeats` table in web status, and validating exact `(scheduleId, scopeType, tenantId, organizationId, triggerRevision)` envelopes in the worker.
- **False 409 optimistic-lock conflicts:** Mitigated by executing runtime `last_run_at` / `next_run_at` updates via scoped raw SQL so `updated_at` stays untouched.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Characterize Baseline

- [x] 1.1 Add baseline characterization tests for CLI status/start, Scheduled Jobs page permissions, and runtime bookkeeping — feb0965e5b

### Phase 2: Provider Contract, Registry & BullMQ Parity Package

- [x] 2.1 Define scheduler trigger provider contract, validation, and process-scoped runtime registry — b8d40c9cba
- [x] 2.2 Create BullMQ trigger provider package and route direct BullMQ call sites through the provider seam — 1563dac4ce
- [x] 2.3 Wire provider manifest discovery, CLI generator, server/CLI bootstraps, template sync, and workspace config — 2565d453fa
- [x] 2.4 Isolate runtime last_run_at and next_run_at SQL updates from scheduled_jobs.updated_at — 68b29652b3

### Phase 3: Superadmin Trigger Health (API, CLI, and UI)

- [x] 3.1 Add module-decoupled live-superadmin DI seam and BackendChromePayload.canAccessInstallationAdmin — 10d3c8d6fc
- [x] 3.2 Add GET /api/scheduler/trigger-status route and CLI scheduler status trigger health block — 173586d5f2
- [x] 3.3 Implement TriggerStatusPanel on Scheduled Jobs settings page with full i18n — f990288d95

### Phase 4: PostgreSQL Trigger Provider, Persistence, Worker Fencing & Auto-Spawn

- [x] 4.1 Add trigger_revision, scheduled_job_occurrences, and scheduler_trigger_heartbeats schema, migration, and database declarations — 4f1ceb75d5
- [x] 4.2 Create PostgreSQL trigger provider package and host reservation, publication, heartbeat, and pruning store — 8ab77ae98c
- [x] 4.3 Add occurrence-fenced worker claim, attention_required surfacing, and active-clock auto-spawn support — d7c871ad32

### Phase 5: Docs, QA Scripts, Integration Tests & Delta Archive

- [x] 5.1 Add TC-SCHED-TRIGGER-STATUS integration test, PostgreSQL two-controller tests, and QA runner scripts — 368a5e1f20
- [x] 5.2 Update compatibility/upgrade/operator docs and archive Delta capability spec — f261879730, 05a4559218
