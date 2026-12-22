import type { EntityManager } from '@mikro-orm/postgresql'
import type { ProgressJob } from '../data/entities'
import type { CreateProgressJobInput, UpdateProgressInput, CompleteJobInput, FailJobInput } from '../data/validators'

/**
 * Precondition bound to a progress write: it runs first inside the transaction
 * that writes, and a throw aborts that write and is rethrown.
 */
export type ProgressTransactionGuard = (em: EntityManager) => Promise<void>

export type ProgressListViewer = {
  userId: string
  managedOrganizationIds: string[] | null
  canManageWithoutOrganization: boolean
}

export interface ProgressServiceContext {
  tenantId: string
  organizationId?: string | null
  organizationIds?: string[] | null
  userId?: string | null
  listViewer?: ProgressListViewer
  em?: EntityManager
  deferAfterCommit?: (callback: () => void | Promise<void>) => void
}

export interface ProgressService {
  createJob(input: CreateProgressJobInput, ctx: ProgressServiceContext): Promise<ProgressJob>
  startJob(jobId: string, ctx: ProgressServiceContext): Promise<ProgressJob>
  updateProgress(jobId: string, input: UpdateProgressInput, ctx: ProgressServiceContext): Promise<ProgressJob>
  incrementProgress(jobId: string, delta: number, ctx: ProgressServiceContext): Promise<ProgressJob>
  completeJob(jobId: string, input: CompleteJobInput | undefined, ctx: ProgressServiceContext): Promise<ProgressJob>
  failJob(jobId: string, input: FailJobInput, ctx: ProgressServiceContext): Promise<ProgressJob>
  /**
   * Marks the job failed like `failJob`, but only if `transactionGuard` passes:
   * the guard runs first in the same transaction as the write, and a throw
   * writes nothing and is rethrown. Not run when the job is already terminal
   * (nothing is written then). Optional so existing implementations keep
   * compiling; a caller whose stored error depends on the precondition MUST
   * detect it (`typeof service.failJobGuarded === 'function'`) and, when it is
   * absent, store only text that is safe without the check. A replacement
   * that overrides `failJob` must provide its own `failJobGuarded` or leave
   * it out, so guarded failures do not bypass its `failJob`.
   */
  failJobGuarded?(
    jobId: string,
    input: FailJobInput,
    ctx: ProgressServiceContext,
    transactionGuard: ProgressTransactionGuard,
  ): Promise<ProgressJob>
  cancelJob(jobId: string, ctx: ProgressServiceContext): Promise<ProgressJob>
  markCancelled(jobId: string, ctx: ProgressServiceContext): Promise<ProgressJob>
  isCancellationRequested(jobId: string, tenantId: string, organizationId?: string | null, organizationIds?: string[] | null): Promise<boolean>
  getActiveJobs(ctx: ProgressServiceContext): Promise<ProgressJob[]>
  getRecentlyCompletedJobs(ctx: ProgressServiceContext, sinceSeconds?: number): Promise<ProgressJob[]>
  getJob(jobId: string, ctx: ProgressServiceContext): Promise<ProgressJob | null>
  markStaleJobsFailed(tenantId: string, timeoutSeconds?: number, organizationId?: string | null, organizationIds?: string[] | null): Promise<number>
  // Optional so third-party ProgressService implementations keep compiling; callers must
  // optional-chain. Runs on a forked EntityManager, so it is safe to call while the shared
  // request/worker EM is mid-transaction (e.g. from a keepalive timer around adapter I/O).
  touchJobHeartbeat?(jobId: string, ctx: ProgressServiceContext): Promise<void>
}

export const HEARTBEAT_INTERVAL_MS = 5000
export const STALE_JOB_TIMEOUT_SECONDS = 60
export const STALE_PENDING_TIMEOUT_SECONDS = 900

// Every `errorMessage` the stale sweep writes starts with this, so recovery paths can tell
// a job the sweep gave up on from one that failed for a real reason and must keep its
// diagnostics. Declared here so the sweep and the revive filter cannot drift apart.
export const STALE_SWEEP_ERROR_PREFIX = 'Job stale:'

// Set in `ProgressJob.meta` when a job is failed before queue publication could be confirmed
// (e.g. an enqueue timeout whose outcome is uncertain). `startJob` refuses to restart such a
// job so a late queue delivery never executes work the user was already told failed.
export const PROGRESS_JOB_NON_RESTARTABLE_META_KEY = 'nonRestartable'

// `ProgressJob.meta` keys that start with this prefix are internal to the job's producer
// (for example a resume cursor that embeds a provider query). They stay on the stored job
// for the producer's own `getJob` reads, but `toClientProgressMeta` drops them from every
// progress API response and every progress event, since both reach browsers.
export const PROGRESS_JOB_INTERNAL_META_PREFIX = '__'

export function toClientProgressMeta(
  meta: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!meta) return null
  const visible: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(meta)) {
    if (!key.startsWith(PROGRESS_JOB_INTERNAL_META_PREFIX)) visible[key] = value
  }
  return visible
}

export function isNonRestartableProgressJob(job: Pick<ProgressJob, 'meta'> | null | undefined): boolean {
  return job?.meta?.[PROGRESS_JOB_NON_RESTARTABLE_META_KEY] === true
}

export function calculateEta(
  processedCount: number,
  totalCount: number,
  startedAt: Date,
): number | null {
  if (processedCount === 0 || totalCount === 0) return null

  const elapsedMs = Date.now() - startedAt.getTime()
  const rate = processedCount / elapsedMs
  const remaining = totalCount - processedCount

  if (rate <= 0) return null

  return Math.ceil(remaining / rate / 1000)
}

export function calculateProgressPercent(processedCount: number, totalCount: number | null): number {
  if (!totalCount || totalCount <= 0) return 0
  return Math.min(100, Math.round((processedCount / totalCount) * 100))
}
