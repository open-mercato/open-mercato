import { createModuleQueue, type Queue } from '@open-mercato/queue'

/**
 * Queue names used by the reports module's Phase 4 workers.
 *
 * - `reports-schedule-runner`: periodic tick worker. It does not receive
 *   payloads from outside the module — the workflow tick handler pushes
 *   an empty job per minute (see `workers/reports-schedule-runner.ts`).
 * - `reports-schedule-execute`: one job per due schedule. Payload carries
 *   `{ scheduleId, tenantId, organizationId }`.
 * - `reports-async-execute`: ad-hoc async report runs (used when a sync
 *   run would exceed `OM_REPORTS_INMEMORY_CAP`).
 * - `reports-export-build`: builds an export file (CSV / XLSX / JSON /
 *   PDF, report or dashboard) and stores it in the attachments module.
 */
export const REPORTS_SCHEDULE_RUNNER_QUEUE = 'reports-schedule-runner'
export const REPORTS_SCHEDULE_EXECUTE_QUEUE = 'reports-schedule-execute'
export const REPORTS_ASYNC_EXECUTE_QUEUE = 'reports-async-execute'
export const REPORTS_EXPORT_BUILD_QUEUE = 'reports-export-build'
export const REPORTS_MATERIALIZE_REFRESH_QUEUE = 'reports-materialize-refresh'
/** One job per due reporting snapshot (spec 8); enqueued by the schedule runner tick. */
export const REPORTS_SNAPSHOT_CAPTURE_QUEUE = 'reports-snapshot-capture'

export type SnapshotCaptureJob = {
  snapshotId: string
  tenantId: string
  organizationId: string
  /** Runner tick time; a job older than the snapshot's `next_run_at` is stale and skipped. */
  runAt?: string
}

/** Refresh job: empty payload = scheduler tick (find due rows); `materializationId` = refresh one row now. */
export type MaterializeRefreshJob = {
  tenantId?: string
  organizationId?: string
  materializationId?: string
  /** Refresh every materialisation of this report (definition change, manual refresh). */
  reportId?: string
}

export type ScheduleExecuteJob = {
  scheduleId: string
  tenantId: string
  organizationId: string
  /** Optional override timestamp the worker can treat as "now" for parameter resolution. */
  runAt?: string
}

export type AsyncExecuteJob = {
  /** `reports_executions` row created by the dispatching request. */
  executionId?: string
  /** ProgressJob tracking the run (cancellable). */
  progressJobId?: string
  /** User the run executes as (live ACL re-resolved in the worker). */
  requestedByUserId?: string
  reportId: string
  tenantId: string
  organizationId: string
  /** Resolved parameter values for this run. */
  params?: Record<string, unknown>
  /** Report timezone of the run (default UTC). */
  timezone?: string
  /** When the result should be made available; defaults to `now`. */
  requestedAt?: string
}

export type ExportBuildJob = {
  /** `reports_executions` row created by the dispatching request (tracks status, file and progress). */
  executionId?: string
  /** ProgressJob tracking the export (cancellable). */
  progressJobId?: string
  /** Report to export (report exports). */
  reportId?: string
  /** Dashboard to export (dashboard PDF exports). */
  dashboardId?: string
  tenantId: string
  organizationId: string
  format: 'csv' | 'xlsx' | 'json' | 'pdf' | 'xml' | 'markdown'
  /** Schedule that requested this export (optional). */
  scheduleId?: string
  /** Pre-resolved parameter values. */
  params?: Record<string, unknown>
  /** Dashboard filter-bar selection (dashboard PDF only); unset filters use their defaults. */
  filters?: Record<string, unknown>
  /**
   * Dashboard PDF only: view-as selection of the requester (`specified_user`
   * dashboards with `allowViewAs`). The worker resolves the dashboard identity
   * live, as the tile run does; unset runs as the dashboard's own identity.
   */
  viewAsUserId?: string
  /** User the export executes as (live ACL re-resolved in the worker). */
  requestedByUserId?: string
  /** Requester's locale at dispatch (headers, PDF labels). */
  locale?: string
  /** IANA timezone for "As of" and dates in the PDF (default `UTC`). */
  timeZone?: string
  /** Grouped report exports: include each group's Details rows. */
  details?: boolean
}

/**
 * Tenant a scheduler-dispatched job is scoped to (root `tenantId` or the
 * trusted `scope.tenantId` the scheduler injects). Null for manual runs.
 */
export function readJobTenantId(job: unknown): string | null {
  if (!job || typeof job !== 'object') return null
  const record = job as { payload?: unknown; data?: unknown }
  for (const candidate of [record.payload, record.data, record]) {
    if (!candidate || typeof candidate !== 'object') continue
    const direct = (candidate as { tenantId?: unknown }).tenantId
    if (typeof direct === 'string' && direct.length > 0) return direct
    const scope = (candidate as { scope?: { tenantId?: unknown } }).scope
    if (scope && typeof scope.tenantId === 'string' && scope.tenantId.length > 0) return scope.tenantId
  }
  return null
}

const queues = new Map<string, Queue<Record<string, unknown>>>()

function getQueue(name: string, defaultConcurrency: number): Queue<Record<string, unknown>> {
  const existing = queues.get(name)
  if (existing) return existing
  const envConcurrency = Number.parseInt(process.env.REPORTS_QUEUE_CONCURRENCY ?? '', 10)
  const concurrency = Number.isFinite(envConcurrency) && envConcurrency > 0 ? envConcurrency : defaultConcurrency
  const created = createModuleQueue<Record<string, unknown>>(name, { concurrency })
  queues.set(name, created)
  return created
}

export function getScheduleRunnerQueue(): Queue<Record<string, unknown>> {
  return getQueue(REPORTS_SCHEDULE_RUNNER_QUEUE, 1)
}

export function getScheduleExecuteQueue(): Queue<ScheduleExecuteJob> {
  return getQueue(REPORTS_SCHEDULE_EXECUTE_QUEUE, 5) as unknown as Queue<ScheduleExecuteJob>
}

export function getAsyncExecuteQueue(): Queue<AsyncExecuteJob> {
  return getQueue(REPORTS_ASYNC_EXECUTE_QUEUE, 3) as unknown as Queue<AsyncExecuteJob>
}

export function getExportBuildQueue(): Queue<ExportBuildJob> {
  return getQueue(REPORTS_EXPORT_BUILD_QUEUE, 3) as unknown as Queue<ExportBuildJob>
}

export function getSnapshotCaptureQueue(): Queue<SnapshotCaptureJob> {
  return getQueue(REPORTS_SNAPSHOT_CAPTURE_QUEUE, 2) as unknown as Queue<SnapshotCaptureJob>
}

export function getMaterializeRefreshQueue(): Queue<MaterializeRefreshJob> {
  return getQueue(REPORTS_MATERIALIZE_REFRESH_QUEUE, 2) as unknown as Queue<MaterializeRefreshJob>
}
