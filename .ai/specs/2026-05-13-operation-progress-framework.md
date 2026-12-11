# Operation Progress Framework

## TLDR

Make progress tracking mandatory and reusable for every user-visible bulk operation and every future long-running operation. The existing product bulk delete flow is the reference server-side pattern: create a `ProgressJob`, enqueue the work, update progress from the worker, and return `progressJobId` to the DataTable action. Client-local loops may use shared frontend progress events only when the operation must remain in-page and cannot continue after navigation.

## Overview

Open Mercato already has the core primitives:

- `packages/core/src/modules/progress` owns `ProgressJob`, `ProgressService`, progress APIs, and `ProgressTopBar`.
- `packages/ui/src/backend/DataTable.tsx` understands injected bulk actions that return `{ progressJobId }`.
- Catalog product bulk delete uses a queued worker plus `ProgressService` and shows progress correctly.
- Customer people, companies, and deals bulk deletes historically ran row-by-row in the browser; they emitted undo metadata per request but did not surface progress until the local progress event bridge was added.

This spec turns those scattered patterns into a platform contract.

## Problem Statement

Bulk operations are inconsistent:

1. Some operations show top-bar progress because they create `ProgressJob` records.
2. Some DataTable `bulkActions` execute long client-side loops with no visible top-bar status.
3. Future operations have no explicit rule for choosing server progress vs. local progress.
4. Agents can add new bulk work by copying older list-page patterns and accidentally regress UX.

The result is an operator experience where selected-row operations may appear idle, especially when deleting or updating many records.

## Goals

- Every DataTable bulk action that mutates records MUST show progress.
- Every queued/background operation MUST create and maintain a `ProgressJob`.
- Every future operation expected to run longer than one second, touch multiple records, or survive navigation MUST use the operation progress framework.
- Progress must remain tenant- and organization-scoped.
- Existing undo and command audit metadata must continue to work for CRUD mutations.

## Non-Goals

- Do not replace the audit/undo `LastOperationBanner`.
- Do not make single-row CRUD actions create `ProgressJob`s by default.
- Do not introduce raw polling loops in feature modules.
- Do not migrate every existing operation in one PR; rollout can be phased.

## Proposed Solution

### Canonical Operation Progress Contract

Use one of two progress modes:

| Mode | When to use | Required behavior |
|------|-------------|-------------------|
| Server progress (`ProgressJob`) | Bulk work, queued work, operations that can continue after navigation, imports/exports, reindexing, remote API sync, destructive large mutations | Create a `ProgressJob`, enqueue or run work with `ProgressService`, return `progressJobId`, and update status until `completed`, `failed`, or `cancelled`. |
| Client-local progress event | Short in-page loops where each row must remain a browser request to preserve existing response-side metadata, and the work cannot continue after navigation | Use shared UI helpers that emit `om:progress:update`; do not hand-roll progress state or custom top bars. |

Single-row CRUD actions should keep using normal loading state and the audit/undo operation banner unless the action is unusually long-running.

### DataTable Bulk Action Rules

`DataTable` should treat all bulk actions as progress-aware:

1. Injected bulk actions already support `{ ok, message, progressJobId }`; keep this as the canonical server-progress result.
2. Prop-based `bulkActions` should support the same result contract.
3. Shared bulk helpers (`runBulkDelete` and future `runBulkOperation`) should emit local progress when passed progress metadata.
4. DataTable should clear selection only after the bulk action has either started a tracked job or completed/fails locally.

### Server Progress Rules

For server-side bulk work:

1. Add a dedicated API route to validate input and create the `ProgressJob`.
2. Return `202` with `{ ok: true, progressJobId, message }`.
3. Enqueue a module worker through `@open-mercato/queue`.
4. In the worker, resolve `progressService` and `commandBus` from DI.
5. Use command handlers for each mutation; do not mutate domain state directly in workers.
6. Call `startJob`, `updateProgress`/`incrementProgress`, then `completeJob` or `failJob`.
7. Support `isCancellationRequested` for cancellable jobs.
8. Scope all reads and writes by `tenantId` and `organizationId`.

Progress HTTP routes resolve the current tenant and organization access through the request-scoped public `OrganizationScopeService`; nullable token organization fields are not authorization scope. Every resolution pins the service's supported `tenantId` input to the normalized authenticated tenant and fails closed unless the normalized returned tenant matches it. A finite `filterIds` list is applied to list, detail, update, cancellation, active/recent, and stale-sweep queries. An explicit empty list denies all access and must never be normalized to an omitted organization predicate. `filterIds: null` remains the canonical unrestricted scope for superadmins and explicitly unrestricted principals. Trusted worker/system callers that omit the finite list retain their exact `organizationId` or intentional tenant-wide behavior.

Creating a job requires a concrete resolved `selectedId` whenever the caller has finite organization access. A rejected explicit selection or finite scope without a concrete write target fails closed. Detail and mutation routes return non-disclosing not-found responses for inaccessible jobs; collection/active reads return empty payloads for deny-all scope. Updating (`PUT`) or cancelling (`DELETE`) a job additionally requires the caller to be its starter (`startedByUserId`) or to hold `progress.manage` in the job's organization; any other caller gets the same response as for an unknown job (`PUT` 404, `DELETE` 400).

`ProgressService.createJob` enforces an explicitly supplied finite `organizationIds` set before entity construction or persistence: an empty set denies creation, and a non-empty set requires a concrete `organizationId` contained in it. An omitted `organizationIds` preserves legacy single-organization callers, while explicit `null` preserves canonical unrestricted/system callers.

### Multi-Instance Concurrency Rules

Progress lifecycle and count updates must remain correct when app and worker processes use independent entity managers:

1. Status changes use conditional database updates whose source-status filter describes a real transition. Starting an already-running job is an idempotent no-op; `failed → running` remains available for queue retries and recovery after an incorrect stale sweep.
2. A conditional update that affects zero rows lost the race and must reload the winner without emitting a duplicate lifecycle event.
3. `incrementProgress` applies deltas to the database column atomically. After the write, it reloads the database winner before returning or emitting so callers that compare `processedCount` with `totalCount` observe the shared aggregate rather than a detached local snapshot.
4. Intermediate progress writes are accepted only while the row is `pending` or `running`. `completed` and `cancelled` reject late buffered updates outright. A `failed` row gets exactly one revival attempt through the start conditional update before the write is dropped — a live producer writing progress is evidence the stale sweep fired on a slow-but-alive job — and that attempt is restricted to rows the sweep itself marked, so a genuine failure keeps its recorded error. Reviving never restarts the elapsed-time window used for the estimate, because the counts it is divided by are cumulative across deliveries.
5. Work whose single unit can outlast the stale timeout keeps its row alive with a heartbeat-only write on an independent entity manager, issued while the unit is still pending. The heartbeat stops as soon as the producer does, so genuinely stale jobs are still swept.
6. Cancellation checks bypass the entity-manager identity map so workers observe requests written by another process.
7. Stale-job sweeps re-check status and timestamps in each conditional update. Running jobs use the configured heartbeat timeout; pending jobs that never start fail after 15 minutes. A later queue delivery may recover the latter through `failed → running`.
8. Heartbeat persistence is independent of progress-event broadcast coalescing and occurs at least every five seconds while updates continue.
9. A service-local throttled update entry may be reused only when its cached job still satisfies the current tenant and organization scope. Tenant mismatch, a finite organization set that excludes the job, and an explicit empty set fail before returning or mutating the cached snapshot; omitted legacy scope and explicit-null unrestricted/system scope retain their established behavior.

### Client-Local Progress Rules

For client-side loops:

1. Use shared frontend progress events from `@open-mercato/shared/lib/frontend/progressEvents`.
2. Generate `client:*` job ids so local jobs do not collide with persisted `ProgressJob` ids.
3. Include `jobType`, `name`, `processedCount`, `totalCount`, `progressPercent`, and terminal status.
4. Let `ProgressTopBar` merge local jobs with server jobs.
5. Keep local progress best-effort only; it must not be the source of truth for work that survives navigation.

## Architecture

### Packages

| Package | Responsibility |
|---------|----------------|
| `packages/core/src/modules/progress` | Authoritative server progress model, events, APIs, and `ProgressService`. |
| `packages/ui/src/backend/progress` | `ProgressTopBar`, SSE/polling hooks, and client-local progress merge. |
| `packages/ui/src/backend/DataTable.tsx` | Bulk action execution and top-bar integration for `progressJobId` results. |
| `packages/ui/src/backend/utils` | Shared bulk helpers that emit local progress for browser-bound loops. |
| `packages/queue` | Background processing for server-side progress jobs. |

### Naming

Use stable `jobType` values:

- `catalog.products.bulk_delete`
- `customers.people.bulk_delete`
- `customers.companies.bulk_delete`
- `customers.deals.bulk_delete`
- Future format: `<module>.<resource>.<operation>`, where `resource` is plural only when it names a list surface and `operation` is snake_case.

### Migration & Backward Compatibility

- Additive only: existing `ProgressJob` API contracts remain unchanged.
<<<<<<< HEAD
=======
- `GET /api/progress/active` lists jobs the caller started and jobs they can manage within the existing tenant and organization scope. Viewing another user's job or a job without a starter in the top bar requires `progress.manage` in the job's organization. For jobs without an organization, management must be unrestricted in the tenant. Visibility is applied before the active and recent row limits. Trusted service callers can omit the optional `listViewer` context. The endpoint and response fields are stable.
- The top bar obtains visible server job IDs from the active endpoint. A browser event may update progress for a listed job. Unknown IDs and terminal updates prompt rate-limited reconciliation. Existing organization-scoped event audiences and job-by-ID consumers retain their delivery behavior.
- `GET /api/progress/active` adds a per-caller `canCancel` boolean to active jobs without exposing `startedByUserId`. It requires a cancellable job, the caller's cancellation feature and writable organization scope, plus job ownership or `progress.manage`. The existing cancellation endpoint remains authoritative. The response is private and not cacheable.
- `ProgressJobDto.canCancel` is optional for compatibility with existing producers. The top bar offers Cancel only for an active job with both `cancellable` and an explicit `canCancel: true`; unknown capabilities fail closed. SSE updates preserve the last authenticated capability and cannot grant one from a broadcast payload. No database migration or role grant change is needed.
>>>>>>> 3b924079dc (fix(progress): scope top-bar jobs to the signed-in user (#12350))
- Additive only: `ProgressUpdateDetail` may gain optional fields, but existing required fields remain stable.
- Existing DataTable `bulkActions` that return `void` or `boolean` continue to work, but new mutating bulk actions MUST use progress.
- Existing injected bulk actions returning `progressJobId` remain valid.
- `ProgressServiceContext.organizationIds` and the trailing organization-id-set parameters on cancellation polling/stale sweeping are additive and optional. Existing workers keep their exact organization or intentional system-wide behavior without migration; HTTP adapters pass the canonical resolved set explicitly.
- Clients may now receive the already-documented empty/not-found/forbidden response families where a nullable session organization previously widened access. No successful in-scope request or response shape changes.
- `progress.update` / `progress.cancel` reach only jobs the caller started; updating or cancelling other users' jobs, or jobs with no recorded starter, also requires `progress.manage`. Feature ids, routes and response shapes are unchanged; custom roles that act on other users' jobs must be granted `progress.manage`.
- `progress.job.*` events of a job without an organization carry an additive `recipientUserId`: the job's `startedByUserId`, or an all-zero UUID no user matches when nobody started the job. The DOM Event Bridge then delivers them only to the starter instead of every staff connection in the tenant, matching the progress API, which lists such jobs only to callers with unrestricted organization access. Authorized managers still see the jobs through the top bar's polling of `/api/progress/active`. Organization-scoped job events, event ids and existing payload fields are unchanged.

## Implementation Plan

### Phase 1 — Guidance and Contract

1. Add this spec.
2. Add agent rules to root `AGENTS.md`, `packages/ui/AGENTS.md`, `packages/core/AGENTS.md`, and `packages/core/src/modules/progress/AGENTS.md`.
3. Document products as the reference server-side implementation and customers as the reference client-local fallback.

### Phase 2 — Shared UI Framework

1. Extend prop-based `DataTable.bulkActions` to handle `{ progressJobId }` like injected bulk actions.
2. Extract a general `runBulkOperation` helper from `runBulkDelete` so non-delete operations can emit local progress.
3. Add unit tests for local progress merge in `useProgressPoll` and `useProgressSse`.
4. Add unit tests for prop bulk action `{ progressJobId }` handling.

### Phase 3 — Server Bulk Operation Helper

1. Add a reusable helper for creating a `ProgressJob`, enqueueing work, and returning the standard `202` response.
2. Add a worker-side helper that wraps `startJob`/`updateProgress`/`completeJob`/`failJob`.
3. Ensure helpers accept tenant/org/user scope explicitly.
4. Ensure helpers do not bypass command handlers.

### Phase 4 — Rollout

1. Audit current `bulkActions`, `:bulk-actions` widgets, import/export actions, reindex operations, and multi-record mutation routes.
2. Convert eligible client-local loops to server jobs when they should survive navigation.
3. Keep client-local progress only for operations that intentionally preserve browser-side response metadata.
4. Add integration coverage for at least one prop bulk action and one injected bulk action.

## API Contracts

### Bulk Action Result

```ts
type BulkActionExecuteResult = {
  ok: boolean
  message?: string
  affectedCount?: number
  progressJobId?: string | null
}
```

### Progress Start Response

```json
{
  "ok": true,
  "progressJobId": "uuid",
  "message": "Bulk operation started."
}
```

### Local Progress Event

```ts
type ProgressUpdateDetail = {
  jobId: string
  jobType: string
  name: string
  progressPercent: number
  processedCount: number
  totalCount?: number | null
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
}
```

Optional display fields may include `description`, `meta`, `etaSeconds`, `startedAt`, `finishedAt`, `errorMessage`, and `cancellable`.

## Testing Plan

- Unit: two independent `startJob` snapshots racing on one row emit exactly one `progress.job.started` event.
- Unit: an atomic increment from a stale detached snapshot returns and emits the shared database aggregate, including the final count used by completion gates.
- Unit: a lifecycle CAS loser reloads the winning terminal row and emits no duplicate event.
- Unit: concurrent stale sweepers emit one failure event and a fresh heartbeat defeats the stale predicate.
- Unit: explicit finite empty organization access remains an `$in: []` predicate across progress detail, update, cancellation, active/recent, cancellation polling, and stale-sweep queries.
- Unit: job creation rejects empty, missing-target, and out-of-set finite scopes before persistence while allowing in-set, omitted legacy, and explicit-null unrestricted contexts.
- Unit: same-service `updateProgress` and `incrementProgress` calls inside one throttle window reject tenant mismatch, out-of-set finite organization scope, and explicit empty scope without returning foreign data, writing, or emitting; omitted legacy and explicit-null unrestricted reuse remain functional.
- Route: orgless non-superadmins use the request-resolved selected/multi-organization scope; disallowed or freshly revoked access returns empty/not-found responses, while same-organization and canonical superadmin access remain functional.
- Route: a request-scope result whose normalized tenant differs from the authenticated tenant returns only empty/non-disclosing responses and performs no progress ORM/service data calls.
- Unit: every lifecycle event of an organization-less job carries the starter as `recipientUserId` (an unmatchable id when nobody started it), organization-scoped job events carry no recipient, and the SSE stream delivers an organization-less event only to its recipient user.
- Unit: `runBulkDelete` emits start, step, and terminal progress events.
- Unit: future `runBulkOperation` handles success, partial failure, full failure, and empty input.
- Unit: `ProgressTopBar` hooks retain `client:*` jobs while merging `/api/progress/active` results.
<<<<<<< HEAD
=======
- Unit: active and recent visibility covers owners, organization-scoped managers and jobs without a starter. PostgreSQL coverage verifies that newer jobs from other users cannot displace an older owned job from either list. Unknown browser events reconcile through the API and cannot create active or recent entries. Cancellation capabilities cover owner, manager, missing cancellation permission, non-cancellable jobs and rejected organization scope. Integration: `TC-PROG-014` verifies owner-only visibility without `progress.manage` and manager access with cancellation capability.
>>>>>>> 3b924079dc (fix(progress): scope top-bar jobs to the signed-in user (#12350))
- Unit: DataTable prop bulk action handles `{ progressJobId }` by clearing selection and showing the standard “started” flash.
- Integration: catalog products selected bulk delete returns `progressJobId` and appears in the top bar.
- Integration: customers people/companies/deals selected bulk delete emits visible progress and preserves undo banner metadata.

## Risks & Impact Review

| Risk | Severity | Affected area | Mitigation | Residual risk |
|------|----------|---------------|------------|---------------|
| Client-local progress disappears on navigation | Medium | Browser-bound bulk loops | Reserve local progress for in-page work only; server jobs are mandatory for durable operations. | Users can still navigate away and interrupt local loops. |
| Server bulk jobs bypass undo/audit metadata | High | Destructive mutations | Require command handlers from workers; do not mutate ORM rows directly. | Bulk undo may need coalescing per module. |
| Progress top bar becomes noisy | Medium | Backoffice shell | Hide only system/internal jobs with `meta.hiddenFromTopBar`; user-initiated bulk jobs must remain visible. | High-volume operators may see several recent jobs. |
| Queue worker retries duplicate mutations | High | Data integrity | Workers must be idempotent; commands should tolerate already-mutated records or record failures per item. | Some legacy commands may need hardening. |
| Progress ACLs block cancellation | Low | Cancellable jobs | Grant `progress.cancel` where modules expose cancellable jobs (it covers jobs the user started; `progress.manage` covers other users' jobs) or provide module-specific cancel routes. | Existing roles may need sync. |
| Nullable session organization widens reads or mutations | Critical | Progress APIs and service queries | Resolve request scope through `OrganizationScopeService`, preserve explicit finite/empty filters, and reserve omitted predicates for canonical unrestricted/system contexts. | Trusted non-HTTP callers must continue passing their concrete job organization. |

## Final Compliance Report

| Area | Status | Notes |
|------|--------|-------|
| Backward compatibility | Pass | All contracts are additive; no existing bulk action return type is removed. |
| Module isolation | Pass | Server work uses queue + command bus + DI; no cross-module ORM relationships. |
| Tenant security | Pass | Progress jobs and worker payloads carry tenant/organization scope; HTTP reads and mutations use canonical request-resolved organization access, including deny-all empty scopes. |
| UI consistency | Pass | `ProgressTopBar` remains the single progress surface. |
| Undo contract | Watch | Server-side bulk mutations must preserve command audit logs; bulk undo coalescing is module-specific. |
| Testability | Pass | Unit and integration coverage points are explicit. |

## Changelog

| Date | Change |
|------|--------|
| 2026-12-11 | Scoped top-bar lists to ownership and per-organization management access, and required the active endpoint to authorize server job IDs before they appear in the bar. |
| 2026-12-09 | Addressed browser events of organization-less jobs to the job's starter so they no longer reach every staff user in the tenant (#12019). |
| 2026-10-27 | Required the job's starter or `progress.manage` for updating and cancelling a job through the progress HTTP routes. |
| 2026-10-04 | Defined fail-closed request-resolved organization scoping for every progress API/service query and service-local throttle cache reuse, including explicit empty, finite multi-org, tenant mismatch, and canonical unrestricted behavior. |
| 2026-07-27 | Documented multi-instance CAS transitions, post-increment winner reloads, stale-pending recovery, and concurrency regression coverage. |
| 2026-05-13 | Created framework spec to make progress mandatory for bulk and future long-running operations. |
