# Capability: scheduler-trigger-providers

## Requirement: Explicit deployment trigger selection

Mercato SHALL load a registered scheduler trigger provider by explicit deployment selection and report a configuration failure for an invalid explicit selection. An unset selector SHALL retain the existing scheduling paths.

### Scenario: Standalone app opts in

- WHEN the standalone app installs and registers the BullMQ provider and selects it with the compatible execution queue baseline
- THEN it uses the existing BullMQ scheduling semantics and preserves existing schedule and execution surfaces

### Scenario: Unsupported backend combination

- WHEN an app selects a missing provider or an incompatible execution queue baseline
- THEN scheduler bootstrap refuses the selection with a sanitized operator diagnostic and starts no second provider

Source: .ai/specs/2026-12-07-scheduler-trigger-providers.md

## Requirement: Recoverable PostgreSQL occurrence dispatch

The PostgreSQL trigger provider SHALL advance a due schedule only when it durably records the occurrence in the same commit, and retries SHALL reuse the same occurrence identity.

### Scenario: Two pollers and a publish timeout

- WHEN two scheduler processes observe the same due row and the accepting execution queue acknowledges late
- THEN at most one occurrence is reserved for that revision and instant, and any redelivery uses the original occurrence and idempotency key

### Scenario: Schedule changes before execution

- WHEN a schedule is edited, disabled, or deleted after the occurrence is reserved and before its worker claim
- THEN the worker rejects the stale occurrence under its original scope without dispatching the new target or running a disabled schedule

### Scenario: Downtime spans several occurrences

- WHEN a scheduler reconnects after several intervals
- THEN it records the one already due and advances to the first future instant without enqueueing each elapsed tick

Source: .ai/specs/2026-12-07-scheduler-trigger-providers.md

## Requirement: Read-only trigger health

Mercato SHALL show sanitized trigger status to effective deployment superadmins in Scheduled Jobs and expose the same status in `mercato scheduler status`.

### Scenario: Delivery lags while schedules load normally

- WHEN a superadmin opens Scheduled Jobs while dispatch health is degraded
- THEN the trigger panel explains the condition while the existing scoped table and its permissions continue to work

### Scenario: Non-superadmin opens Scheduled Jobs

- WHEN an authenticated staff user with `scheduler.jobs.view` who is not an effective installation superadmin opens Scheduled Jobs
- THEN the trigger status panel is not shown, the scoped schedule table loads normally, and direct calls to `GET /api/scheduler/trigger-status` return `403`

Source: .ai/specs/2026-12-07-scheduler-trigger-providers.md

## Requirement: Scheduler CLI status and startup

`mercato scheduler status` SHALL preserve its existing strategy and schedule-count output fields and append a sanitized trigger-provider status block. `mercato scheduler start` and server auto-spawn (`AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER_LAZY`, `OM_DEV_EMBED_SCHEDULER_IN_SHARED_WORKER`) SHALL preserve existing unset-selector behavior and, when `OM_SCHEDULER_TRIGGER_PROVIDER` selects an active-clock provider, resolve startup through the trigger-provider bootstrap in both standard and Database Runtime modes rather than gating server auto-spawn solely on `queueStrategy === 'local'`.

### Scenario: Unset selector retains existing CLI and auto-spawn behavior

- WHEN `OM_SCHEDULER_TRIGGER_PROVIDER` is unset
- THEN `mercato scheduler start` runs one-shot BullMQ sync in `async` mode or the local poller in `local` mode, and `mercato dev` / `mercato server` honor `AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER`, `OM_AUTO_SPAWN_SCHEDULER_LAZY`, and `OM_DEV_EMBED_SCHEDULER_IN_SHARED_WORKER` unchanged

### Scenario: Active-clock trigger provider selected with async queue baseline

- WHEN `OM_SCHEDULER_TRIGGER_PROVIDER` selects PostgreSQL timing alongside `QUEUE_STRATEGY=async` (or an npm queue strategy with `baseline: "async"`)
- THEN `mercato scheduler start` runs the persistent PostgreSQL controller under both standard and Database Runtime modes, and `mercato dev` / `mercato server` honor `AUTO_SPAWN_SCHEDULER` / `OM_AUTO_SPAWN_SCHEDULER` (and lazy mode) to spawn or defer it based on the provider's active-clock capability

Source: .ai/specs/2026-12-07-scheduler-trigger-providers.md

## Requirement: Scheduled Jobs settings view

The Settings → Scheduled Jobs page (`/backend/config/scheduled-jobs`) SHALL retain its existing scoped DataTable, search, row actions, and `scheduler.jobs.view` / `manage` / `trigger` gates, while mounting the read-only trigger status leaf above the table exclusively for effective deployment superadmins.

### Scenario: Existing schedule management permissions stay unchanged

- WHEN an operator without superadmin access or during a trigger-status outage opens `/backend/config/scheduled-jobs`
- THEN schedule listing, filtering, creation, editing, deletion, and manual triggering remain governed strictly by their existing `scheduler.jobs.*` features

Source: .ai/specs/2026-12-07-scheduler-trigger-providers.md

## Requirement: Runtime schedule bookkeeping preserves optimistic-lock version

Runtime updates to `scheduled_jobs.next_run_at` and `scheduled_jobs.last_run_at` from trigger reservation, next-run synchronization, and worker/local execution SHALL leave `scheduled_jobs.updated_at` unchanged so background runs do not cause false `409` optimistic-lock conflicts in the schedule editor.

### Scenario: Schedule executes while operator edits it

- WHEN a schedule fires and records `last_run_at` / `next_run_at` while an operator holds an edit form loaded with the prior `updatedAt`
- THEN the operator's save succeeds against the unchanged `updated_at` rather than failing with a false `409` conflict

Source: .ai/specs/2026-12-07-scheduler-trigger-providers.md
