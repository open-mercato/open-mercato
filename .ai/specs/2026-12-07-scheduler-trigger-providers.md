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
| Keep Phase 1 and Phase 2 in one spec or split Phase 2? | Keep one two-phase spec (matching `.ai/specs/enterprise/2026-11-24-enterprise-queue-providers.md` Q1), with Phase 1 independently shippable and zero Phase 2 schema changes required to land Phase 1. **⚠ NEEDS HUMAN CONFIRMATION** | Phase 1 (contract + BullMQ parity + health) and Phase 2 (PostgreSQL durable occurrences + heartbeats) are independently deployable capabilities; confirm whether to split Phase 2 into a follow-up spec before implementation starts. |

## 📝 Overview

A trigger provider translates a committed schedule into a due occurrence. A queue transport delivers an occurrence or target job, and the scheduler worker loads the schedule, authorizes and executes it, and records the outcome. These are distinct responsibilities with different failure modes.

The consuming app explicitly registers packages in `src/providers/scheduler.ts` and selects one with `OM_SCHEDULER_TRIGGER_PROVIDER`. The design applies to OSS and standalone apps, with tests for Enterprise database runtime scoping where that runtime is enabled. The npm API is server-only.

## 📝 Problem Statement

- Both legacy and process-aware scheduler DI select behavior via `resolveQueueStrategySetting()` (which already unwraps `QUEUE_STRATEGY=npm:<pkg>` to its configured baseline). In async mode `BullMQSchedulerService` upserts native Job Schedulers, falls back to legacy repeatables where needed, and creates `scheduler-execution` jobs. Four scheduler files (`bullmqSchedulerService.ts`, `bullmqNextRun.ts`, `api/jobs/[id]/executions/route.ts`, and `api/queue-jobs/[jobId]/route.ts`) dynamically import `bullmq` and instantiate `new Queue(...)` directly rather than resolving through a trigger-provider or queue-provider seam, and `cli.ts` bypasses DI to instantiate `BullMQSchedulerService` or `LocalSchedulerService` directly when Database Runtime is enabled. The worker mirrors BullMQ's valid future slot into `nextRunAt` via raw SQL (`nextRunSync.ts`), while `lastRunAt` updates in `execute-schedule.worker.ts` and `localSchedulerService.ts` still flush via MikroORM (`onUpdate` mutates `updated_at`). The legacy local loop finds schedules from PostgreSQL, executes approved targets in process, and advances the next run afterward. Its transaction lock covers a claim, and the service explicitly supports one process. [Scheduler DI](../../packages/scheduler/src/modules/scheduler/di.ts) · [BullMQ scheduler service](../../packages/scheduler/src/modules/scheduler/services/bullmqSchedulerService.ts) · [Local scheduler service](../../packages/scheduler/src/modules/scheduler/services/localSchedulerService.ts) · [Next run synchronization](../../packages/scheduler/src/modules/scheduler/lib/nextRunSync.ts) · [Scheduler CLI](../../packages/scheduler/src/modules/scheduler/cli.ts)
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

##### Scenario: Non-superadmin opens Scheduled Jobs

- WHEN an authenticated staff user with `scheduler.jobs.view` who is not an effective installation superadmin opens Scheduled Jobs
- THEN the trigger status panel is not shown, the scoped schedule table loads normally, and direct calls to `GET /api/scheduler/trigger-status` return `403`

#### MODIFIED Requirement: Scheduler CLI status and startup

`mercato scheduler status` SHALL preserve its existing strategy and schedule-count output fields and append a sanitized trigger-provider status block. `mercato scheduler start` and server auto-spawn (`AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER_LAZY`, `OM_DEV_EMBED_SCHEDULER_IN_SHARED_WORKER`) SHALL preserve existing unset-selector behavior and, when `OM_SCHEDULER_TRIGGER_PROVIDER` selects an active-clock provider, resolve startup through the trigger-provider bootstrap in both standard and Database Runtime modes rather than gating server auto-spawn solely on `queueStrategy === 'local'`.

##### Scenario: Unset selector retains existing CLI and auto-spawn behavior

- WHEN `OM_SCHEDULER_TRIGGER_PROVIDER` is unset
- THEN `mercato scheduler start` runs one-shot BullMQ sync in `async` mode or the local poller in `local` mode, and `mercato dev` / `mercato server` honor `AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER_LAZY`, and `OM_DEV_EMBED_SCHEDULER_IN_SHARED_WORKER` unchanged

##### Scenario: Active-clock trigger provider selected with async queue baseline

- WHEN `OM_SCHEDULER_TRIGGER_PROVIDER` selects PostgreSQL timing alongside `QUEUE_STRATEGY=async` (or an npm queue strategy with `baseline: "async"`)
- THEN `mercato scheduler start` runs the persistent PostgreSQL controller under both standard and Database Runtime modes, and `mercato dev` / `mercato server` honor `AUTO_SPAWN_SCHEDULER` / `OM_AUTO_SPAWN_SCHEDULER` (and lazy mode) to spawn or defer it based on the provider's active-clock capability

Frozen by: `packages/scheduler/src/modules/scheduler/__tests__/cli.run.test.ts` and `packages/scheduler/src/modules/scheduler/__tests__/cli.database.test.ts`

#### MODIFIED Requirement: Scheduled Jobs settings view

The Settings → Scheduled Jobs page (`/backend/config/scheduled-jobs`) SHALL retain its existing scoped DataTable, search, row actions, and `scheduler.jobs.view` / `manage` / `trigger` gates, while mounting the read-only trigger status leaf above the table exclusively for effective deployment superadmins.

##### Scenario: Existing schedule management permissions stay unchanged

- WHEN an operator without superadmin access or during a trigger-status outage opens `/backend/config/scheduled-jobs`
- THEN schedule listing, filtering, creation, editing, deletion, and manual triggering remain governed strictly by their existing `scheduler.jobs.*` features

Frozen by: `packages/scheduler/src/modules/scheduler/backend/config/scheduled-jobs/__tests__/page.permissions.test.tsx`

#### MODIFIED Requirement: Runtime schedule bookkeeping preserves optimistic-lock version

Runtime updates to `scheduled_jobs.next_run_at` and `scheduled_jobs.last_run_at` from trigger reservation, next-run synchronization, and worker/local execution SHALL leave `scheduled_jobs.updated_at` unchanged so background runs do not cause false `409` optimistic-lock conflicts in the schedule editor.

##### Scenario: Schedule executes while operator edits it

- WHEN a schedule fires and records `last_run_at` / `next_run_at` while an operator holds an edit form loaded with the prior `updatedAt`
- THEN the operator's save succeeds against the unchanged `updated_at` rather than failing with a false `409` conflict

Frozen by: `packages/scheduler/src/modules/scheduler/services/__tests__/bullmqSchedulerService.test.ts`, `packages/scheduler/src/modules/scheduler/services/__tests__/localSchedulerService.test.ts`, and `packages/scheduler/src/modules/scheduler/workers/__tests__/execute-schedule.worker.test.ts`

## 📝 Architecture

**Host.** `@open-mercato/scheduler` owns the provider contract, committed schedule projection, the database maintenance/tenant context transition, canonical scope validation, execution queue policy, and health normalization. Existing scheduler commands and module-owned definitions remain the write paths. Reuse committed reconciliation (`ScheduledJobSubscriber`, keeping `triggerRevision`-only / runtime-column updates out of spurious re-sync loops) and cover unsafe dispatch during a rolled-back transaction. Keep the existing `schedulerService`, `bullmqSchedulerService`, and `localSchedulerService` DI registration names and preserve public exports — including bridging `@open-mercato/scheduler/modules/scheduler/services/bullmqSchedulerService` — where callers import them. Keep `@open-mercato/scheduler` free of any runtime dependency on `@open-mercato/core`: enforce effective deployment superadmin access via a module-decoupled DI/shared live-superadmin checker contract backed by `auth`'s `isLiveInstallationSuperAdmin(em, auth)` (`packages/core/src/modules/auth/lib/installationSuperAdmin.ts`) — rejecting API keys, portal principals, impersonated sessions, inactive users/tenants, explicit `UserAcl` downgrades, and org-restricted role grants, and failing closed when the checker is unavailable. Leave native SDK code out of the web bundle.

**Provider contract.** The app exports `schedulerProviders` from `src/providers/scheduler.ts` (mirrored in `apps/mercato/src/providers/scheduler.ts` and `packages/create-app/template/src/providers/scheduler.ts`), and `yarn generate` emits `.mercato/generated/scheduler-providers.generated.ts` referencing only literal registration imports without evaluating app config (matching `queue-providers.generated.ts`). A registration includes `id`, contract version, settings factory and lazy provider loader. The loaded provider declares its execution handoff requirements and active-clock capability, and exposes idempotent `reconcile(change)`, `getNextRun(ref)`, bounded `checkHealth()`, and `close()`. If it needs an active clock, `start(signal)` starts only in the scheduler runtime and uses host-owned scheduling and claim callbacks. `change` is an enabled timing projection or a removal reference, built from committed state. It contains the schedule ID, scope tuple, logical revision, cadence, timezone, and next run. Providers receive no actor grants, command input, queue target payload, or direct tenant database handle. Publish accepts only a host-issued occurrence reference on the known execution route. Health and process decisions use declared capabilities and the effective queue route, with no arbitrary broker credentials passed to clients.

**Entrypoints.** Mirror typed registration in the monorepo and standalone template, and wire `.mercato/generated/scheduler-providers.generated.ts` into `bootstrap-common.ts`, `instrumentation.ts`, and `packages/cli/src/bin.ts` (matching `bootstrapQueueProviders`). Load the selected provider in server, worker, scheduler and relevant CLI bootstraps before schedule reads or writes requiring it. Update `packages/scheduler/src/modules/scheduler/cli.ts` so `mercato scheduler start` resolves through the trigger-provider bootstrap in both standard and Database Runtime modes rather than directly instantiating `new BullMQSchedulerService(...)` or `new LocalSchedulerService(...)` when `isDatabaseRuntimeEnabled()` is true. Initialization is process-scoped and shutdown is idempotent. Explicit PostgreSQL mode runs the controller under `mercato scheduler start`; `AUTO_SPAWN_SCHEDULER` and its alias `OM_AUTO_SPAWN_SCHEDULER` (plus `OM_AUTO_SPAWN_SCHEDULER_LAZY`) control optional server-managed startup in `mercato dev` and `mercato server` whenever the selected trigger provider declares an active-clock capability — even when paired with `QUEUE_STRATEGY=async` (or `npm:*` with `baseline: "async"`), replacing the current `queueStrategy === 'local'`-only gate in `packages/cli/src/mercato.ts`. For split deployments `AUTO_SPAWN_SCHEDULER=false` leaves startup to the orchestrator. Any number of qualified PostgreSQL controllers may poll the same deployment. When `OM_SCHEDULER_TRIGGER_PROVIDER` is unset, retain existing eager, lazy, and embedded (`OM_DEV_EMBED_SCHEDULER_IN_SHARED_WORKER`) local modes and keep `QUEUE_STRATEGY=async` non-spawning. Do not infer PostgreSQL mode from a queue name.

**BullMQ compatibility.** `@open-mercato/scheduler-trigger-bullmq` owns its BullMQ client and native registration/mirroring. Keep the `scheduler-execution` queue, job IDs, repeat options, native polling semantics, retention, history reads, cleanup of legacy repeat entries, and fallback to the legacy repeat API. Route all four existing direct `import('bullmq')` / `new Queue(...)` call sites (`services/bullmqSchedulerService.ts`, `lib/bullmqNextRun.ts`, `api/jobs/[id]/executions/route.ts`, and `api/queue-jobs/[jobId]/route.ts`) through the registered trigger provider / queue baseline settings instead of bypassing provider configuration. Validate that the reserved `scheduler-execution` route resolves to the existing BullMQ baseline. While `resolveQueueStrategySetting()` already unwraps `QUEUE_STRATEGY=npm:<pkg>` to its baseline, explicit trigger-provider modes replace strategy-string branching with provider and execution-route capability checks for the manual producer, status, and inspection paths. Reuse the current BullMQ inspection code until a separate execution transport is qualified. Mercato's existing worker revalidates the scope and target on dequeue. Keep the unset path wired through the compatibility implementation only after characterization proves parity. Phase 1 introduces no PostgreSQL persistence change.

**PostgreSQL reservation and handoff.** `@open-mercato/scheduler-trigger-postgres` drives a cancellable poll loop using host-owned claim and publication callbacks. In the required scheduler maintenance context, use bounded row locking with `SKIP LOCKED`, ordered by due time and ID. Separate system and tenant-capable operations per the scheduler database declarations. In a short transaction, recheck enabled/deleted state, pin `triggerRevision`, insert one scoped occurrence, and advance `nextRunAt` using the existing cadence parser and database time. The controller does no network I/O in this transaction. A publication loop claims pending rows with expiring owner tokens, rechecks the live revision and scope, and publishes after commit through the qualified `scheduler-execution` adapter. Record acceptance only for the current lease owner. Keep delivery state and execution state separate so a fast consumer can claim an admitted job before the publisher acknowledges it, and a late publication update cannot revive a settled execution. A crash or expired lease can redeliver the same occurrence. Use a deterministic queue job ID and retain acceptance history long enough to cover the configured retry/reconciliation horizon. Use the existing failure reporting path (`reportError`) with a bounded metric for oldest pending age, without tenant or occurrence IDs as metric labels. [Existing queue target payload](../../packages/scheduler/src/modules/scheduler/lib/queueTargetPayload.ts) · [Scheduler database declarations](../../packages/scheduler/src/modules/scheduler/database.ts)

**Occurrence execution.** A PostgreSQL-mode job carries an optional occurrence reference and original recurrence instant. Scheduled jobs without it remain valid in the stock compatibility mode, and manual jobs retain the existing actor identity, audit and idempotency behavior. For a PostgreSQL occurrence, the worker reloads the committed schedule, verifies the exact scoped envelope, and atomically claims the occurrence before any effect. Broker retry of an already claimed occurrence never executes it a second time. A crash after claim can leave an uncertain outcome. Reconcile such work from the queue's terminal state and mark the occurrence `attention_required` if the system cannot prove the effect. Surface `attention_required` across three operator-facing channels without exposing cross-tenant payloads: (1) the controller aggregates `attention_required_count` into its deployment heartbeat row, which drives `state: 'degraded'` with sanitized `reasonCode: 'attention_required'` on `GET /api/scheduler/trigger-status`; (2) `mercato scheduler status` reports the count of `attention_required` occurrences; and (3) per-schedule structured logs, `reportError`, and the `scheduler.job.failed` / execution history trail identify the affected schedule so an operator checks run history before deciding whether to use the audited manual trigger (and mark/acknowledge or let bounded retention expire resolved records). An already claimed occurrence may finish after an edit. Recompute target authorization in the worker and keep the normal target event and history mechanisms. Pass a stable occurrence key through the existing scheduler-owned queue target payload; downstream consumers retain their own idempotency obligation. A future occurrence is independent, and cross-occurrence target exclusion remains the target's responsibility.

**Cadence.** Cron uses Mercato's existing parser in the saved IANA timezone. Persist UTC instants to distinguish any clock-fold occurrences returned by the parser, pin its gap/fold policy in tests, and show the schedule's timezone to the operator. Intervals use the existing minimum duration and advance the saved slot by whole interval increments to the first instant after database time. An edit or re-enable recomputes from the new schedule and bumps the revision. Both runtime `next_run_at` updates (reservation/sync) and runtime `last_run_at` updates (`execute-schedule.worker.ts` and `localSchedulerService.ts`) MUST bypass MikroORM's `updated_at` `onUpdate` hook via scoped parameterized SQL/Kysely column updates (matching `lib/nextRunSync.ts`), so background executions and publication bookkeeping never mutate `updated_at` or conflict with optimistic locking in the editor. Configure the clock tolerance and bounded polling/retry settings in typed deployment settings. [Cron parser](../../packages/scheduler/src/modules/scheduler/lib/cronParser.ts) · [Interval parser](../../packages/scheduler/src/modules/scheduler/lib/intervalParser.ts)

## 📝 Data Model

Phase 1 uses the existing `scheduled_jobs` table. Phase 2 adds an internal monotonic `trigger_revision` to `scheduled_jobs` with a safe default for existing rows. Scheduler-owned create, update, disable, delete, undo/redo and module reconciliation paths bump the revision on a committed semantic change, including target/access changes. An effective no-op or a runtime next-run update preserves it. Keep the schedule ID and scope immutable for an occurrence.

Phase 2 adds `scheduled_job_occurrences` owned by the scheduler module, with a unique key across `(scheduled_job_id, trigger_revision, scheduled_at)`. Fields include `id`, `tenant_id`, `organization_id`, `scope_type`, scheduled instant, revision, delivery/execution state, lease owner/expiry, attempt count, retry time, and lifecycle timestamps. Index pending rows for bounded scans and join by schedule ID plus exact nullable scope. Apply the same tenant/organization isolation and system ownership rules as the parent schedule. Persist IDs and state only. Queue targets, arguments, credentials, and raw adapter errors stay out of this table. Keep unconfirmed rows until resolved and prune settled rows only after the configured queue retry/fencing horizon using bounded, materialized primary-key batches (`SELECT id ... LIMIT N` before `DELETE`) so cleanup never takes long table locks; document this retention policy for Database Usage. Avoid removing state needed by an admitted but delayed job.

Phase 2 also adds `scheduler_trigger_heartbeats`, keyed by deployment ID, provider ID, and process instance ID, storing `last_seen_at`, `oldest_pending_at`, `pending_count`, `attention_required_count`, and sanitized `last_error_code`, with bounded materialized-batch expiry of stopped instances. Register both new tables in `packages/scheduler/src/modules/scheduler/database.ts`: `scheduled_job_occurrences` as `classification: 'mixed', tenantNullable: true` (matching `scheduled_jobs`) and `scheduler_trigger_heartbeats` as `classification: 'global'`. Controller writes run under the scheduler-owned maintenance context and publish the sanitized pending/attention aggregates into `scheduler_trigger_heartbeats`. Web status reads query **only** the `global` `scheduler_trigger_heartbeats` table — never `scheduled_job_occurrences` across tenants — so the web process requires no maintenance credentials and cannot leak tenant or occurrence identifiers. Both tables are host-owned operational state with no user-editable entity, API CRUD, or editor.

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
| `GET /api/scheduler/trigger-status` | Additive, read-only, Zod/OpenAPI (`metadata.GET = { requireAuth: true, requireFeatures: ['scheduler.jobs.view'] }`). Enforces effective interactive deployment superadmin via the module-decoupled live-superadmin checker backed by `isLiveInstallationSuperAdmin(em, auth)` (rejecting API keys, impersonation, inactive users/tenants, and org-restricted grants; failing closed). Returns `{provider, mode, state, observedAt, reasonCode?}`. `state` is `healthy`, `degraded`, or `unknown`, and `observedAt` is a UTC instant or `null` when unavailable. A stale sample, unavailable sampler or no verified runtime gives `unknown`. No broker addresses, credentials, job details, queue contents, instance IDs, or tenant identifiers are returned. Existing auth semantics provide `401`/`403`. Health is cached or bounded, and status read performs no health-changing operations. |
| `mercato scheduler status` | Keep current output fields and add a compact trigger-provider status block (including `attention_required` count in PostgreSQL mode). An authorized deployment operator can read sanitized state and reason codes. Provider-native diagnostics remain in server logs. |
| `POST /api/scheduler/trigger`, `GET /api/scheduler/jobs/[id]/executions`, `GET /api/scheduler/queue-jobs/[jobId]` | Preserve request/response shapes, auth scopes and backend-specific behavior for the unset selector. Explicit modes in v1 continue to use the qualified BullMQ execution route and existing run-history inspection. Manual triggers retain the audited command path and bypass recurring timing only. |

Status labels represent the most recent bounded observation. A process using a push-backed provider can assess native scheduler reachability. PostgreSQL mode incorporates controller heartbeat age, oldest pending dispatch age, and `attention_required` count from the `global` `scheduler_trigger_heartbeats` table populated by the controllers under the same operational database and deployment/provider namespace. A healthy database socket alone does not establish a healthy clock. Web reads query only fresh rows in `scheduler_trigger_heartbeats`, keeping instance IDs out of the endpoint response and requiring no second infrastructure service or web maintenance credentials.

## 📝 UI/UX

Place a compact read-only trigger status panel above the existing DataTable on Settings → Scheduled Jobs (`/backend/config/scheduled-jobs`) for effective deployment superadmins. Gate initial visibility via an optional additive `canAccessInstallationAdmin?: boolean` field on `BackendChromePayload` (populated server-side from the existing `canAccessInstallationAdmin()` check in `packages/core/src/modules/auth/lib/backendChrome.tsx`, so non-superadmins holding `scheduler.jobs.view` never mount the panel or trigger spurious `403` requests). Defensively, `TriggerStatusPanel` suppresses auth redirects on its optional status fetch and hides itself completely if the API returns `401`/`403`, reserving the local `unknown` state strictly for `5xx`/network/timeout failures when the viewer is authorized. Use `Page` / `PageBody`, a standard section card, `StatusBadge`, `Alert` for actionable degradation, and a secondary `Refresh status` button using `apiCall`. Keep the New Schedule button, scoped list filtering, row actions, history and existing CRUD flow available under their existing permissions. A failed health request renders a local unknown state for authorized superadmins and never empties the list. Use status text and lucide-react icons as well as semantic status tokens, an `aria-live=polite` update region, stable keyboard focus, locale strings (`useT()`), and responsive stacking. Show normal, degraded and unknown states without exposing endpoint settings or a provider selector.

[Open Mercato prototype proposal](assets/scheduler-trigger-providers/mockup-01-scheduled-jobs.html). Refresh status advances the simulated health response and demonstrates how the existing list remains available. The prototype uses synthetic rows (implementation replaces the dot indicator with lucide-react status icons paired with text in `StatusBadge`/`Alert`).

Visual evidence from the disposable Open Mercato test app and the proposal. [Current screen](assets/scheduler-trigger-providers/current-01-scheduled-jobs.png) · [Proposed default state](assets/scheduler-trigger-providers/mockup-01-scheduled-jobs.png) · [Proposed degraded state](assets/scheduler-trigger-providers/mockup-02-degraded.png)

### Frontend Architecture Contract

#### Server / Client Boundary Map

| Surface | Server boundary | Client island | Data owner | Notes |
| --- | --- | --- | --- | --- |
| Scheduled Jobs settings route (`/backend/config/scheduled-jobs`) | Existing generated backend route, `page.meta.ts` (`scheduler.jobs.view`), and server-resolved `BackendChromePayload` (`canAccessInstallationAdmin?`) | Existing `page.tsx` table plus new `TriggerStatusPanel.tsx` leaf | Scoped jobs API and dedicated `GET /api/scheduler/trigger-status` | No new client route root |
| Trigger status API (`GET /api/scheduler/trigger-status`) | Scheduler API route, request auth context, and live-superadmin DI seam | None | Bounded health snapshot / `global` heartbeat projection | Server-only |

#### `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
| --- | --- | --- | --- | --- | --- |
| `packages/scheduler/src/modules/scheduler/backend/config/scheduled-jobs/page.tsx` (existing, 317 LOC) | Existing interactive DataTable, URL search state, confirm dialog, and row actions; mounts `<TriggerStatusPanel />` conditionally | Generated backend route | None added | Existing client page; do not expand beyond mounting the leaf | Rewriting the existing table page to RSC is out of scope for this change |
| `packages/scheduler/src/modules/scheduler/components/TriggerStatusPanel.tsx` (new, `< 200` LOC) | Manual refresh button state, `AbortController` request cancellation on unmount, `aria-live="polite"` status announcement | `scheduled-jobs/page.tsx` | None (uses `apiCall`, `Button`, `StatusBadge`, `Alert`, `lucide-react` icons) | Abort in-flight fetch on unmount; no timers/polling; suppresses auth redirects and hides on `401`/`403` | Server-only static render cannot support on-demand refresh without full page reload |

#### Budgets

| Budget | Default target | Spec value |
| --- | --- | --- |
| Generated backend page-root `"use client"` | 0 new unallowlisted | 0 new (reuses existing `scheduled-jobs/page.tsx`) |
| Touched client files over 300 LOC | 0 unless justified | 1 existing (`scheduled-jobs/page.tsx` is 317 LOC today; change adds only the `<TriggerStatusPanel />` mount — no new >300 LOC file; `TriggerStatusPanel.tsx` stays `< 200` LOC) |
| Heavy browser libraries at page/provider root | 0 | 0 (no provider SDK or heavy client library imported in any client chunk) |
| Per-route hydration smoke test | Required for changed interactive route | `TC-SCHED-TRIGGER-STATUS.spec.ts` (hydration, keyboard refresh, `403` hiding, failure-state table continuity) |
| Performance evidence | Static check + build/chunk evidence | `yarn check:client-boundaries` + production route chunk comparison proving zero provider SDKs in the client graph |

#### Provider / Bootstrap Scope

| Provider / bootstrap | Global? | Scope | Why | Exit criteria to narrow |
| --- | --- | --- | --- | --- |
| `src/providers/scheduler.ts` → `.mercato/generated/scheduler-providers.generated.ts` | Server-only (app/worker/CLI bootstrap) | Deployment server runtime only | Registers trigger providers before schedule reads/writes; never imported by browser chunks | Already server-only; lazy per-provider loaders evaluate only the selected package |
| `BackendChromePayload.canAccessInstallationAdmin?` | Existing backend chrome payload (additive optional boolean) | Authenticated backend shell | Reuses the live `canAccessInstallationAdmin()` check already computed in `backendChrome.tsx` so superadmin panels avoid `403` fetches | Optional boolean; non-superadmin pages omit or receive `false` |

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

Installations that leave `OM_SCHEDULER_TRIGGER_PROVIDER` unset require no environment edits, migrations for Phase 1, queue moves, or data backfill. Keep public scheduler/queue entry points, module schedules, payload formats, existing CLI commands and exit behavior, auto-spawn env flags (`AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER_LAZY`, `OM_DEV_EMBED_SCHEDULER_IN_SHARED_WORKER`), DI keys (`schedulerService`, `bullmqSchedulerService`, `localSchedulerService`), bridged import path `@open-mercato/scheduler/modules/scheduler/services/bullmqSchedulerService`, audit records, events, UI grants and API contracts. Record the additive stable contract surfaces (`@open-mercato/scheduler/trigger-provider`, `src/providers/scheduler.ts` → `schedulerProviders`, `.mercato/generated/scheduler-providers.generated.ts`, `OM_SCHEDULER_TRIGGER_PROVIDER`, and optional `BackendChromePayload.canAccessInstallationAdmin?`) in `BACKWARD_COMPATIBILITY.md` and `UPGRADE_NOTES.md` when implemented. Add internal `trigger_revision` and an optional worker occurrence reference in Phase 2, keeping `scheduled_jobs.updated_at` untouched by runtime `next_run_at`/`last_run_at` updates. Legacy/manual queue payload parsing remains accepted in compatibility mode. Package and template generation changes run through `yarn generate` and `yarn template:sync` with no hand-edited generated files.

Execution history uses the additive `scheduled_job_executions` migration. The existing execution endpoint retains its response envelope and status values, adds `page`, `outcome`, and `reasonCode`, and counts the scoped results before paging. The worker stores recent runs independently of the queue, projects existing scoped PostgreSQL occurrence evidence when available, and leaves pending reservations in the scheduling path. The provider inspection contract and local-mode limitation are preserved. History from legacy BullMQ jobs cannot be reconstructed reliably and new history begins on worker upgrade. Qualification covers a real BullMQ scheduled run, manual, failed, and skipped executions, occurrence redelivery, completed payload scrub, broker cleanup and reconnection, plus a scoped paging and UI read-retry check.

The deprecated `@open-mercato/scheduler-trigger-bullmq` and `@open-mercato/scheduler-trigger-postgres` packages forward to the corresponding `scheduler-provider-*` packages. Both former package names remain valid selectors with either registration until at least 0.12.0.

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

1. **Characterize baseline.** Pin the current BullMQ native jobs and scope, legacy local startup, existing CLI status/runs (including Database Runtime startup paths), Scheduled Jobs permissions, runtime `last_run_at`/`next_run_at` `updated_at` behavior, and schedule change/undo behavior. Verify both legacy and process container modes before extraction.
2. **Add registry and parity package.** Add `src/providers/scheduler.ts` registration discovery, `.mercato/generated/scheduler-providers.generated.ts`, app/template manifests (`yarn template:sync`), server/CLI bootstrap loading, and `cli.ts` DB-runtime bootstrap wiring. Extract native BullMQ calls (including the four direct `new Queue(...)` call sites) behind the host projection, preserve import and DI compatibility (`bullmqSchedulerService`), isolate runtime `last_run_at` updates from `updated_at`, record new additive contracts in `BACKWARD_COMPATIBILITY.md`, and run standalone packed-provider and Redis tests.
3. **Expose health.** Add the module-decoupled live-superadmin DI/shared seam backed by `isLiveInstallationSuperAdmin`, additive `BackendChromePayload.canAccessInstallationAdmin?`, typed sanitized `GET /api/scheduler/trigger-status`, and `mercato scheduler status` output. Implement and verify `TriggerStatusPanel.tsx` for effective superadmins with `403` hiding and independent table loading.
4. **Add PostgreSQL persistence behind explicit selection.** Generate the `trigger_revision`, `scheduled_job_occurrences`, and `scheduler_trigger_heartbeats` migration and snapshot; declare both new tables in `packages/scheduler/src/modules/scheduler/database.ts`. Install declaration-aware clock and publication claims, scoped worker gate, `attention_required` heartbeat/CLI/event surfacing, batched materialized-PK retention pruning, and active-clock `AUTO_SPAWN_SCHEDULER` support under `QUEUE_STRATEGY=async`. Run isolated two-controller crash and replay qualification before enabling an installation example.
5. **Validate rollout.** Publish deployment compatibility and failure recovery instructions with the production gate. Run localhost/CI integration, scope tests, `yarn check:client-boundaries`, `yarn template:sync`, and cutover/rollback verification. Archive the Delta into `.ai/specs/capabilities/scheduler-trigger-providers.md` in the implementation change.

## Final Compliance Report — 2026-12-07

### AGENTS.md Files Reviewed

- `AGENTS.md` (root)
- `packages/core/AGENTS.md`
- `packages/queue/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/cli/AGENTS.md`
- `packages/create-app/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`
- `.ai/specs/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
| --- | --- | --- | --- |
| root `AGENTS.md` | No direct ORM relationships between modules; preserve module isolation | Compliant | `@open-mercato/scheduler` keeps zero runtime dependency on `@open-mercato/core`; live superadmin check uses a decoupled DI/shared seam backed by `auth` |
| root `AGENTS.md` | Tenant/organization scoping & Database Runtime declarations | Compliant | `scheduled_job_occurrences` (`mixed`, `tenantNullable: true`) and `scheduler_trigger_heartbeats` (`global`) declared in `database.ts`; web reads only `global` heartbeats |
| root `AGENTS.md` | Optimistic locking (`updated_at` integrity) | Compliant | Runtime `next_run_at` and `last_run_at` updates bypass ORM `onUpdate` so background runs do not cause false `409`s |
| root `AGENTS.md` / `create-app` | Mirror `apps/mercato` provider/bootstrap files in create-app template | Compliant | `src/providers/scheduler.ts` and generated manifest bootstrap mirrored via `yarn template:sync` |
| `BACKWARD_COMPATIBILITY.md` | Preserve existing DI keys, import paths, CLI flags, API shapes, generated contracts | Compliant | Unset selector unchanged; `bullmqSchedulerService` export/DI key bridged; new additive surfaces recorded in `BACKWARD_COMPATIBILITY.md` and `UPGRADE_NOTES.md` |
| `packages/ui/AGENTS.md` / `.ai/ds-rules.md` | Use `apiCall`, `Page`/`PageBody`, `StatusBadge`, `Alert`, `Button`, semantic tokens, lucide-react icons, `useT()` | Compliant | `TriggerStatusPanel.tsx` uses shared DS primitives and semantic status tokens; `403` hides panel rather than showing `unknown` |
| `frontend-architecture-contract.md` | Boundary map, `"use client"` ledger, budgets, provider scope, hydration/boundary checks | Compliant | All tables populated; existing 317-LOC `scheduled-jobs/page.tsx` exception documented; `yarn check:client-boundaries` gated |
| `packages/core/AGENTS.md` | API routes export `metadata`, Zod schemas, and `openApi`; structured logging + `reportError` | Compliant | `GET /api/scheduler/trigger-status` exports `metadata` (`scheduler.jobs.view`), Zod, and `openApi`; failures route through structured logger + `reportError` |

### Internal Consistency Check

| Check | Status | Notes |
| --- | --- | --- |
| Data models match API contracts & DB runtime | Pass | `scheduler_trigger_heartbeats` (`global`) supplies web status aggregates without web maintenance credentials |
| API contracts match UI/UX section | Pass | `BackendChromePayload.canAccessInstallationAdmin?` + defensive `403` hiding align with superadmin-only `GET /api/scheduler/trigger-status` |
| Delta matches Implementation Plan & Verification | Pass | Every `MODIFIED` requirement carries `Frozen by:` characterization tests; Delta archive step ends Step 5 |
| Risks cover write/cutover/rollback operations | Pass | Double-fire, ambiguous crash-after-claim (`attention_required`), cross-tenant scope, DST/interval drift, and DB load all mitigated |

### Verdict

- **Compliant (pending maintainer confirmation on single-spec vs split Phase 2)** — ready for Phase 1 implementation once the scope-split confirmation is recorded.

## Changelog

- **2026-12-14** — PostgreSQL publication leases reserve work without charging unvisited rows, and each actual publish entry renews its lease and spends one attempt. The deployment heartbeat reports accepted work awaiting a worker claim separately from trigger health, using the existing delivery-age threshold. The Scheduled Jobs panel links to active incidents visible to live installation superadmins in their session scope. Resolution records the operator, time and reconciled outcome, is safe to repeat and makes the occurrence eligible for settled retention without dispatching work. Real-PostgreSQL interruption and retention cases are covered in `postgresTriggerStore.pg.test.ts`. Browser and API coverage lives in `TC-SCHED-TRIGGER-STATUS.spec.ts`.

- **2026-12-07** — Proposed explicit scheduler trigger providers, BullMQ compatibility, qualified PostgreSQL timing, and operator status.
- **2026-12-07** — Specification review autofix: pinned module-decoupled live-superadmin seam and `BackendChromePayload.canAccessInstallationAdmin?` / `403` panel hiding, extended `updated_at` preservation to runtime `last_run_at` writes, declared Phase 2 tables in `database.ts` with `global` heartbeat projection for web reads, documented direct `bullmq` / `cli.ts` DB-runtime call sites and active-clock `AUTO_SPAWN_SCHEDULER` behavior under `QUEUE_STRATEGY=async`, specified `attention_required` operator surfaces and batched retention pruning, added `MODIFIED` Delta requirements with `Frozen by:` paths, and completed the Frontend Architecture Contract and Final Compliance Report matrices.

### Review — 2026-12-07
- **Reviewer**: Agent (`om-auto-review-pr`)
- **Security**: Passed after autofix (live superadmin seam decoupled from `@open-mercato/core`; `403` hiding; zero web maintenance credentials via `global` heartbeat projection)
- **Performance**: Passed after autofix (bounded `SKIP LOCKED` claims, materialized-PK batch pruning, `yarn check:client-boundaries` + route chunk budget)
- **Cache**: N/A (read-only status endpoint uses bounded/cached snapshot; no tenant-scoped cache mutations)
- **Commands**: Passed after autofix (existing command/undo/audit paths preserved; `trigger_revision` bumps on semantic changes only; runtime `next_run_at`/`last_run_at` preserve `updated_at`)
- **Risks**: Passed after autofix (all 8 review findings resolved in spec; Phase 1/2 split confirmation tracked in Resolved assumptions)
- **Verdict**: Approved
