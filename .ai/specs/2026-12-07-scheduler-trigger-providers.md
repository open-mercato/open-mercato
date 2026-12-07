# Scheduler Trigger Providers

Extends: .ai/specs/enterprise/2026-11-24-enterprise-queue-providers.md
Extends: .ai/specs/implemented/2026-05-13-lazy-auto-spawn-scheduler.md
Extends: .ai/specs/2026-08-21-scheduler-manual-trigger-audit-logging.md

## 📝 TLDR

Operators can choose npm transports for qualified job queues. Recurring schedules still use BullMQ Job Schedulers or local single-instance polling. Add an app-owned trigger provider registration, qualify the existing BullMQ behavior first, and then offer PostgreSQL timing that can safely share work across scheduler processes. Mercato owns schedules, authorization, execution, and audit history.

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| Which providers qualify first? | BullMQ compatibility first. PostgreSQL follows as an opt-in provider. Local polling stays available for single-instance installs. | The baseline can ship independently, and PostgreSQL has different recovery semantics to qualify. |
| What happens after a PostgreSQL scheduler outage? | Coalesce missed occurrences to the one already due, then advance to the first future occurrence. | Operators avoid a burst of stale jobs. This policy applies only to explicitly selected PostgreSQL timing. |
| How will operators see trigger health? | Use a read-only status panel for effective superadmins on Settings → Scheduled Jobs. | Trigger selection is deployment-wide and remains in deployment configuration. |
| What delivery route qualifies PostgreSQL timing initially? | Use the existing durable `scheduler-execution` queue with the BullMQ baseline. Qualify an alternate execution route in separate work. | The current npm broker routing contract reserves `scheduler-execution`. Trigger-provider adoption can proceed independently from that expansion. |

## 📝 Overview

A trigger provider translates a committed schedule into a due occurrence. A queue transport delivers an occurrence or target job, and the scheduler worker loads the schedule, authorizes and executes it, and records the outcome. These are distinct responsibilities with different failure modes.

The consuming app explicitly registers packages in `src/providers/scheduler.ts` and selects one with `OM_SCHEDULER_TRIGGER_PROVIDER`. The design applies to OSS and standalone apps, with tests for Enterprise database runtime scoping where that runtime is enabled. The npm API is server-only.

## 📝 Problem Statement

- Both legacy and process-aware scheduler DI select behavior via `resolveQueueStrategySetting()`. In async mode `BullMQSchedulerService` upserts native Job Schedulers, falls back to legacy repeatables where needed, and creates `scheduler-execution` jobs. The worker mirrors BullMQ's valid future slot into `nextRunAt`. The legacy local loop finds schedules from PostgreSQL, executes approved targets in process, and advances the next run afterward. Its transaction lock covers a claim, and the service explicitly supports one process. [Scheduler DI](../../packages/scheduler/src/modules/scheduler/di.ts) · [BullMQ scheduler service](../../packages/scheduler/src/modules/scheduler/services/bullmqSchedulerService.ts) · [Local scheduler service](../../packages/scheduler/src/modules/scheduler/services/localSchedulerService.ts) · [Next run synchronization](../../packages/scheduler/src/modules/scheduler/lib/nextRunSync.ts)
- The queue driver rollout reserves `scheduler-execution`, `scheduler-test`, and `scheduler-*` names. Alternate queue delivery therefore leaves recurring timing and scheduler job inspection coupled to the configured stock baseline. [Queue driver runtime](../../packages/queue/src/driver-runtime.ts)
- Scheduled Jobs currently shows per-schedule state and timing. It gives operators no deployment-level signal that the timing controller has stopped or that occurrence delivery is backed up. [Scheduled Jobs page](../../packages/scheduler/src/modules/scheduler/backend/config/scheduled-jobs/page.tsx)

## 📝 Prior spec drift

- The original lazy scheduler specification describes a child process on demand. Current CLI startup also supports embedding the scheduler in the lazy shared worker in local mode. Preserve both existing entry points for the unset selector. [Lazy scheduler spec](implemented/2026-05-13-lazy-auto-spawn-scheduler.md) · [CLI orchestration](../../packages/cli/src/mercato.ts)
- The Enterprise queue provider spec intentionally defers recurring scheduler changes and reserves the scheduler routes. That reservation remains in force in this proposal. [Queue provider spec](enterprise/2026-11-24-enterprise-queue-providers.md)

## 📝 Proposed Solution

Use the existing explicit infrastructure registration pattern and keep configuration deployment-wide. Package the BullMQ timing implementation first, preserving its queue names, job scheduler keys, legacy repeat compatibility, and worker envelopes. Add PostgreSQL timing behind the same contract with its own stated occurrence policy and database-backed handoff. Preserve `SchedulerService`, the scope/target authorization path, the manual trigger and existing execution inspection contracts. [Infrastructure provider conventions](../../apps/docs/docs/architecture/infrastructure-providers.mdx) · [Scheduler database context](../../packages/scheduler/src/modules/scheduler/lib/databaseContext.ts) · [Manual trigger](../../packages/scheduler/src/modules/scheduler/api/trigger/route.ts)

**Reference patterns.** BullMQ creates the next job as the previous job begins processing, so delayed workers can change observed cadence. This is part of BullMQ parity. Kubernetes CronJob documents bounded late starts and approximate delivery. Temporal makes catch-up and overlap explicit. Mercato should publish its PostgreSQL timing policy and use stable per-occurrence identity without exposing a tenant-editable matrix of catch-up policies in v1. PostgreSQL documents `SKIP LOCKED` for contention among consumers of queue-like data. Use it for bounded claims together with a transactional uniqueness constraint. [BullMQ Job Schedulers](https://docs.bullmq.io/guide/job-schedulers/) · [Kubernetes CronJob](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/) · [Temporal Schedule](https://docs.temporal.io/schedule) · [PostgreSQL locking clause](https://www.postgresql.org/docs/18/sql-select.html#SQL-FOR-UPDATE-SHARE)

## 📝 Delta

### Capability: scheduler-trigger-providers

#### ADDED Requirement: Explicit deployment trigger selection

Mercato SHALL load a registered scheduler trigger provider by explicit deployment selection and report a configuration failure for an invalid explicit selection. An unset selector SHALL retain the existing scheduling paths.

##### Scenario: Standalone app opts in

- WHEN the standalone app installs and registers the BullMQ provider and selects it with the compatible execution queue baseline
- THEN it uses the existing BullMQ scheduling semantics and preserves existing schedule and execution surfaces

##### Scenario: Unsupported backend combination

- WHEN an app selects a missing provider or an incompatible execution queue baseline
- THEN scheduler bootstrap refuses the selection with a sanitized operator diagnostic and starts no second provider

#### ADDED Requirement: Recoverable PostgreSQL occurrence dispatch

The PostgreSQL trigger provider SHALL advance a due schedule only when it durably records the occurrence in the same commit, and retries SHALL reuse the same occurrence identity.

##### Scenario: Two pollers and a publish timeout

- WHEN two scheduler processes observe the same due row and the accepting execution queue acknowledges late
- THEN at most one occurrence is reserved for that revision and instant, and any redelivery uses the original occurrence and idempotency key

##### Scenario: Schedule changes before execution

- WHEN a schedule is edited, disabled, or deleted after the occurrence is reserved and before its worker claim
- THEN the worker rejects the stale occurrence under its original scope without dispatching the new target or running a disabled schedule

##### Scenario: Downtime spans several occurrences

- WHEN a scheduler reconnects after several intervals
- THEN it records the one already due and advances to the first future instant without enqueueing each elapsed tick

#### ADDED Requirement: Read-only trigger health

Mercato SHALL show sanitized trigger status to effective deployment superadmins in Scheduled Jobs and expose the same status in `mercato scheduler status`.

##### Scenario: Delivery lags while schedules load normally

- WHEN a superadmin opens Scheduled Jobs while dispatch health is degraded
- THEN the trigger panel explains the condition while the existing scoped table and its permissions continue to work

## 📝 Architecture

**Host.** `@open-mercato/scheduler` owns the provider contract, committed schedule projection, the database maintenance/tenant context transition, canonical scope validation, execution queue policy, and health normalization. Existing scheduler commands and module-owned definitions remain the write paths. Reuse committed reconciliation and cover unsafe dispatch during a rolled-back transaction. Keep the existing `schedulerService`, `bullmqSchedulerService`, and `localSchedulerService` registration names and public exports where callers use them. Leave native SDK code out of the web bundle.

**Provider contract.** The app's generated manifest references only literal registration imports. A registration includes `id`, contract version, settings factory and lazy provider loader. The loaded provider declares its execution handoff requirements and exposes idempotent `reconcile(change)`, `getNextRun(ref)`, bounded `checkHealth()`, and `close()`. If it needs an active clock, `start(signal)` starts only in the scheduler runtime and uses host-owned scheduling and claim callbacks. `change` is an enabled timing projection or a removal reference, built from committed state. It contains the schedule ID, scope tuple, logical revision, cadence, timezone, and next run. Providers receive no actor grants, command input, queue target payload, or direct tenant database handle. Publish accepts only a host-issued occurrence reference on the known execution route. Health and process decisions use declared capabilities and the effective queue route, with no arbitrary broker credentials passed to clients.

**Entrypoints.** Mirror typed registration in the monorepo and standalone template. Load the selected provider in server, worker, scheduler and relevant CLI bootstraps before schedule reads or writes requiring it. Initialization is process-scoped and shutdown is idempotent. Explicit PostgreSQL mode runs the controller under `mercato scheduler start`; `AUTO_SPAWN_SCHEDULER` controls optional server-managed startup. For split deployments `AUTO_SPAWN_SCHEDULER=false` leaves startup to the orchestrator. Any number of qualified PostgreSQL controllers may poll the same deployment. When no selector is set, retain existing eager, lazy and embedded local modes and the existing async mode. Do not infer PostgreSQL mode from a queue name.

**BullMQ compatibility.** `@open-mercato/scheduler-trigger-bullmq` owns its BullMQ client and native registration/mirroring. Keep the `scheduler-execution` queue, job IDs, repeat options, native polling semantics, retention, history reads, cleanup of legacy repeat entries, and fallback to the legacy repeat API. Validate that the reserved route resolves to the existing BullMQ baseline. In explicit modes, route-aware checks replace raw async-string checks for the existing manual producer, status and inspection paths, so qualified external routing on other queues does not disable scheduler operations. Reuse the current BullMQ inspection code until a separate execution transport is qualified. Mercato's existing worker revalidates the scope and target on dequeue. Keep the unset path wired through the compatibility implementation only after characterization proves parity. Phase 1 introduces no PostgreSQL persistence change.

**PostgreSQL reservation and handoff.** `@open-mercato/scheduler-trigger-postgres` drives a cancellable poll loop using host-owned claim and publication callbacks. In the required scheduler maintenance context, use bounded row locking with `SKIP LOCKED`, ordered by due time and ID. Separate system and tenant-capable operations per the scheduler database declarations. In a short transaction, recheck enabled/deleted state, pin `triggerRevision`, insert one scoped occurrence, and advance `nextRunAt` using the existing cadence parser and database time. The controller does no network I/O in this transaction. A publication loop claims pending rows with expiring owner tokens, rechecks the live revision and scope, and publishes after commit through the qualified `scheduler-execution` adapter. Record acceptance only for the current lease owner. Keep delivery state and execution state separate so a fast consumer can claim an admitted job before the publisher acknowledges it, and a late publication update cannot revive a settled execution. A crash or expired lease can redeliver the same occurrence. Use a deterministic queue job ID and retain acceptance history long enough to cover the configured retry/reconciliation horizon. Use the existing failure reporting path with a bounded metric for oldest pending age, without tenant or occurrence IDs as metric labels. [Existing queue target payload](../../packages/scheduler/src/modules/scheduler/lib/queueTargetPayload.ts) · [Scheduler database declarations](../../packages/scheduler/src/modules/scheduler/database.ts)

**Occurrence execution.** A PostgreSQL-mode job carries an optional occurrence reference and original recurrence instant. Scheduled jobs without it remain valid in the stock compatibility mode, and manual jobs retain the existing actor identity, audit and idempotency behavior. For a PostgreSQL occurrence, the worker reloads the committed schedule, verifies the exact scoped envelope, and atomically claims the occurrence before any effect. Broker retry of an already claimed occurrence never executes it a second time. A crash after claim can leave an uncertain outcome. Reconcile such work from the queue's terminal state and surface `attention_required` if the system cannot prove the effect; an operator checks run history before deciding whether to use the audited manual trigger. An already claimed occurrence may finish after an edit. Recompute target authorization in the worker and keep the normal target event and history mechanisms. Pass a stable occurrence key through the existing scheduler-owned queue target payload; downstream consumers retain their own idempotency obligation. A future occurrence is independent, and cross-occurrence target exclusion remains the target's responsibility.

**Cadence.** Cron uses Mercato's existing parser in the saved IANA timezone. Persist UTC instants to distinguish any clock-fold occurrences returned by the parser, pin its gap/fold policy in tests, and show the schedule's timezone to the operator. Intervals use the existing minimum duration and advance the saved slot by whole interval increments to the first instant after database time. An edit or re-enable recomputes from the new schedule and bumps the revision. Runtime updates of `nextRunAt` and publication bookkeeping preserve `updatedAt` so they do not conflict with optimistic locking in the editor. Configure the clock tolerance and bounded polling/retry settings in typed deployment settings. [Cron parser](../../packages/scheduler/src/modules/scheduler/lib/cronParser.ts) · [Interval parser](../../packages/scheduler/src/modules/scheduler/lib/intervalParser.ts)

## 📝 Data Model

Phase 1 uses the existing `scheduled_jobs` table. Phase 2 adds an internal monotonic `trigger_revision` to `scheduled_jobs` with a safe default for existing rows. Scheduler-owned create, update, disable, delete, undo/redo and module reconciliation paths bump the revision on a committed semantic change, including target/access changes. An effective no-op or a runtime next-run update preserves it. Keep the schedule ID and scope immutable for an occurrence.

Phase 2 adds `scheduled_job_occurrences` owned by the scheduler module, with a unique key across `(scheduled_job_id, trigger_revision, scheduled_at)`. Fields include `id`, `tenant_id`, `organization_id`, `scope_type`, scheduled instant, revision, delivery/execution state, lease owner/expiry, attempt count, retry time, and lifecycle timestamps. Index pending rows for bounded scans and join by schedule ID plus exact nullable scope. Apply the same tenant/organization isolation and system ownership rules as the parent schedule. Persist IDs and state only. Queue targets, arguments, credentials, and raw adapter errors stay out of this table. Keep unconfirmed rows until resolved and expire settled rows only after the configured queue retry/fencing horizon. Avoid removing state needed by an admitted but delayed job. The PostgreSQL rollout also stores controller heartbeats keyed by the deployment ID and process instance ID, with a last-seen instant and bounded automatic expiry. Controller writes use the scheduler-owned maintenance path. Web status reads use a narrow authorized projection or published aggregate with no maintenance credentials in web. This is operational state written by the host, with no user-editable entity, API CRUD, or editor.

```mermaid
flowchart LR
    schedule["scheduled_jobs (existing, adds trigger_revision)"]
    occurrence["scheduled_job_occurrences (new)"]
    heartbeat["scheduler_trigger_heartbeats (new, deployment scoped)"]
    schedule -->|one to many by schedule ID and scope| occurrence
```

## 📝 API Contracts

| Surface | Proposed contract |
| --- | --- |
| `@open-mercato/scheduler/trigger-provider` | Versioned registration, timing projection, occurrence reference, declared handoff capabilities, normalized health, and conformance seam. Only registered packages load. Version and configuration errors use stable sanitized codes. |
| `GET /api/scheduler/trigger-status` | Additive, read-only, Zod/OpenAPI. Requires authenticated staff session, existing `scheduler.jobs.view` and effective superadmin. Returns `{provider, mode, state, observedAt, reasonCode?}`. `state` is `healthy`, `degraded`, or `unknown`, and `observedAt` is a UTC instant or `null` when unavailable. A stale sample, unavailable sampler or no verified runtime gives `unknown`. No broker addresses, credentials, job details, queue contents, or tenant identifiers are returned. Existing auth semantics provide `401`/`403`. Health is cached or bounded, and status read performs no health-changing operations. |
| `mercato scheduler status` | Keep current output fields and add a compact trigger-provider status block. An authorized deployment operator can read sanitized state and reason codes. Provider-native diagnostics remain in server logs. |
| `POST /api/scheduler/trigger`, `GET /api/scheduler/jobs/[id]/executions`, `GET /api/scheduler/queue-jobs/[jobId]` | Preserve request/response shapes, auth scopes and backend-specific behavior for the unset selector. Explicit modes in v1 continue to use the qualified BullMQ execution route and existing run-history inspection. Manual triggers retain the audited command path and bypass recurring timing only. |

Status labels represent the most recent bounded observation. A process using a push-backed provider can assess native scheduler reachability. PostgreSQL mode must incorporate controller heartbeat age and pending dispatch age. A healthy database socket alone does not establish a healthy clock. Use deployment-scoped internal observations through the selected process lifecycle. For PostgreSQL, persist a short-lived heartbeat for each controller under the same operational database and deployment/provider namespace. Web reads use any fresh controller heartbeat together with the oldest pending age. Expire stopped instance rows and keep instance IDs out of the endpoint. The status UI requires no second infrastructure service.

## 📝 UI/UX

Place a compact read-only trigger status panel above the existing DataTable on Settings → Scheduled Jobs (`/backend/config/scheduled-jobs`) for effective deployment superadmins. Use `Page` / `PageBody`, a standard section card, `StatusBadge`, `Alert` for actionable degradation, and a secondary `Refresh status` button using `apiCall`. Keep the New Schedule button, scoped list filtering, row actions, history and existing CRUD flow available under their existing permissions. A failed health request renders a local unknown state and never empties the list. Use status text and icons as well as color, an `aria-live=polite` update region, stable keyboard focus, locale strings, and responsive stacking. Show normal, degraded and unknown states without exposing endpoint settings or a provider selector.

[Open Mercato prototype proposal](assets/scheduler-trigger-providers/mockup-01-scheduled-jobs.html). Refresh status advances the simulated health response and demonstrates how the existing list remains available. The prototype uses synthetic rows.

Visual evidence from the disposable Open Mercato test app and the proposal. [Current screen](assets/scheduler-trigger-providers/current-01-scheduled-jobs.png) · [Proposed default state](assets/scheduler-trigger-providers/mockup-01-scheduled-jobs.png) · [Proposed degraded state](assets/scheduler-trigger-providers/mockup-02-degraded.png)

### Frontend Architecture Contract

| Surface | Server boundary | Client island | Data owner |
| --- | --- | --- | --- |
| Scheduled Jobs settings route | Existing generated backend route and scheduler metadata | The existing `page.tsx` table plus a small `TriggerStatusPanel.tsx` leaf | Scoped jobs API and dedicated trigger status API |
| Trigger status API | Scheduler route and request auth context | None | Process health snapshot and canonical superadmin guard |

`page.tsx` already owns filters, paging, row actions and interactive permission-aware list chrome. It only mounts the new leaf. The new leaf owns fetch, refresh, request cancellation and announcement. It imports no provider SDK or heavy browser library and performs no periodic polling. Existing route chrome stays at its current boundary. Keep each new client file under 300 LOC, add zero client route roots, no new SDK in a client chunk, and no global client providers. App provider registration is server-only. Exercise hydration, keyboard refresh and retention of rows on status failure. Run `yarn check:client-boundaries` and compare the affected production route chunks to baseline, with no provider package in the client graph.

## 📝 Edge Cases & Failure Scenarios

| Failure | Operator-visible outcome and host behavior |
| --- | --- |
| Scheduler starts with a missing package, settings mismatch or incompatible queue route | Startup reports the selected ID and a stable reason. No implicit local start or dual dispatch. |
| Timing process dies after claim, before publication | A surviving controller reclaims pending publication after lease expiry. The next run still reflects the committed reservation. |
| Queue accepted a job, publisher failed to mark acceptance | Retry carries the original occurrence and dedupe ID. The worker claim gate prevents a second execution even across broker redelivery. |
| Worker dies after durable execution claim | Retained evidence reports an uncertain outcome if reconciliation cannot prove the result. The host does not replay a possibly applied effect automatically. |
| Schedule revision or tenant scope differs from the payload | Skip without dispatch and record the scoped reason. A tenant, target owner or permission change is revalidated at worker execution. |
| Stalled worker or repeated publishing failures | Pending age raises degraded status and a structured diagnostic. The scheduled job list remains independently available. |
| Rolling deployment starts two timing backends | A provider change is an explicit quiesced cutover. Runbook requires process identity checks, controller shutdown and native repeat reconciliation before resuming execution. |

## 📝 Migration & Backward Compatibility

Installations that leave the selector unset require no environment edits, migrations for Phase 1, queue moves, or data backfill. Keep public scheduler/queue entry points, module schedules, payload formats, existing CLI commands and exit behavior, audit records, events, UI grants and API contracts. Add internal `triggerRevision` and an optional worker occurrence reference in Phase 2. Legacy/manual queue payload parsing remains accepted in compatibility mode. Document the additive npm entry point and settings in `UPGRADE_NOTES.md`. Package and template generation changes run through `yarn generate` and the normal build, with no hand-edited generated files.

For opt-in cutover, apply the additive Phase 2 migration through the deployment process. Export current schedules and native repeat state, pause timing and scheduler execution consumers, and quiesce in-flight jobs. Remove or drain obsolete repeat metadata and waiting occurrences for `scheduler-execution` only. Preserve historical runs and isolate unrelated queues. Reconcile next slots from saved schedules at a recorded cutover instant, run the preflight and restart the topology with a single selected provider. Existing first-party and local modes have separate documented preflight checks. Roll back by quiescing again, retaining audit and uncertain outcomes for review, reconciling or fencing pending PostgreSQL occurrences, and re-registering enabled schedules on the old backend from a new cutover instant. Never perform a force switch while live controllers or repeat jobs can still dispatch. A fully Redis-free stack requires separate qualification of reserved queue paths, including persistent events and scheduler execution.

## 📝 Risks & Impact Review

| Risk | Severity / impact | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Double fire across providers | High / side-effecting scheduled targets | Quiesced cutover, one selected provider across processes, canonical scope and revision checks, stable dispatch identity and unique reservation | Old backend deliveries must be drained or fenced before restart |
| Lost or ambiguously executed occurrence | High / business automation | Atomic reservation/advance, retry-safe publication, bounded claims, conservative manual review of unknown effects | A worker crash after claim can require operator investigation |
| Incorrect cross-tenant processing or global ownership | High / scope and auth | Reuse existing declaration-driven DB contexts, revalidate persisted scope and live target/actor grants, worker envelope tests in OSS and scoped-runtime modes | Incorrect third-party implementation remains an operator trust concern |
| Cron or interval drift after switch | Medium / operator expectation | Pin baseline parity and PostgreSQL misfire/DST/interval semantics, show timezone and document policy | Initial cutover has a planned gap |
| Primary DB load | Medium / poll latency and shared pool | Indexed bounded claims, poll/backoff, deployment connection budget, contention and idle-load tests | PostgreSQL competes for bandwidth during DB saturation |

## Verification

| Coverage | Implementation proof |
| --- | --- |
| Current stock behavior | Extend `packages/scheduler/src/modules/scheduler/services/__tests__/bullmqSchedulerService.test.ts` and `localSchedulerService.test.ts` to freeze schedule shapes, native keys, interval clamp, overrides, undo/rollback reconciliation, and legacy local startup. Freeze supervisor paths under the existing CLI suite. |
| Registry and lifecycle | Pack and install the provider into a standalone test app. Exercise app, worker, service CLI and `scheduler start` config resolution, invalid settings, reserved routes, shutdown and legacy env. Cover both DI modes. |
| PostgreSQL concurrency and recovery | Real PostgreSQL plus the qualified execution queue. Use two controllers, database clock/lease fixtures, injected pre-/post-publish failures, repeated acknowledgments, scoped rows, worker crash/restart, stale revisions, ambiguous command effects, and retention. Use owner/runtime declaration coverage with Enterprise DB runtime and no live secrets. |
| Existing API and manual actions | Extend scheduler integration coverage for `/api/scheduler/jobs` CRUD, trigger and audit, `/api/scheduler/jobs/[id]/executions`, `/api/scheduler/queue-jobs/[jobId]`, and `/api/scheduler/targets` with newly configured timing. Create scoped schedules using API fixtures and clean up in `finally`. Verify a manually triggered job continues while recurring timing is degraded where the execution route is healthy. |
| New API and changed UI | Add `packages/scheduler/src/modules/scheduler/__integration__/TC-SCHED-TRIGGER-STATUS.spec.ts` for `/api/scheduler/trigger-status` authentication, scoped actor denial, superadmin safe state, stale health, keyboard refresh, table continuity and hydration. Test fixture-controlled provider faults under the test app profile. |
| Scale and rollout | Compare idle query count, pool occupancy and run latency under two controllers against a written budget. Exercise mixed-revision cutover and rollback on isolated infrastructure before documenting production eligibility. |

## 📋 Phasing

1. **Compatibility and status.** Install a BullMQ provider package, select it explicitly across supported entry points, and render read-only health using the existing Scheduled Jobs route. Local and default BullMQ continue unchanged.
2. **PostgreSQL timing.** Qualify a shared clock, recoverable handoff into the existing durable route, occurrence fencing and operational cutover. Preserve the job worker and manual trigger contracts.

## 📋 Implementation Plan

1. **Characterize baseline.** Pin the current BullMQ native jobs and scope, legacy local startup, existing CLI status/runs, and schedule change/undo behavior. Verify both legacy and process container modes before extraction.
2. **Add registry and parity package.** Add registration discovery, app/template manifests and server runtime loading. Extract native BullMQ calls behind the host projection, preserve import and DI compatibility, and run standalone packed-provider and Redis tests.
3. **Expose health.** Add typed sanitized status, aggregate health sampling and scheduler status output. Implement and verify the proposed UI leaf for effective superadmins with independent table loading.
4. **Add PostgreSQL persistence behind explicit selection.** Generate the revision/occurrence migration and snapshot. Install declaration-aware clock and publication claims, scoped worker gate and bookkeeping. Run isolated two-controller crash and replay qualification before enabling an installation example.
5. **Validate rollout.** Publish deployment compatibility and failure recovery instructions with the production gate. Run localhost/CI integration, scope tests, template sync and cutover/rollback verification. Archive the Delta into `.ai/specs/capabilities/scheduler-trigger-providers.md` in the implementation change.

## Final Compliance Report — 2026-12-07

The design keeps persisted schedules, command side effects, scope checks, worker ownership, backward-compatible SDK and routes, and template generation in their current host packages. New API is read-only and deployment-authorized. The internal persistence changes use an additive migration and the scheduler database runtime. The proposed UI uses Open Mercato status, alert and table patterns with a route-local client leaf. Implementation validation and hosted-provider qualification remain tracked in the plan.

## Changelog

- **2026-12-07** — Proposed explicit scheduler trigger providers, BullMQ compatibility, qualified PostgreSQL timing, and operator status.
