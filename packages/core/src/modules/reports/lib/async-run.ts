import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { Report, ReportExecution } from '../data/entities'
import type { ReportsAccess } from './access'
import { getAsyncExecuteQueue } from './queues'
import { readTierConfig } from './tiers'

const logger = createLogger('reports').child({ component: 'async-run' })

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const record = value as Record<string, unknown>
  return '{' + Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((key) => JSON.stringify(key) + ':' + stableStringify(record[key])).join(',') + '}'
}

export function hashParams(params: Record<string, unknown> | undefined): string {
  const entries = Object.entries(params ?? {}).sort(([a], [b]) => a.localeCompare(b))
  return createHash('sha256').update(stableStringify(entries)).digest('hex').slice(0, 32)
}

/** Minimal progress contract the reports module needs (`progressService` from the progress module). */
export type ReportsProgressService = {
  createJob(
    input: { jobType: string; name: string; description?: string; totalCount?: number; cancellable?: boolean; meta?: Record<string, unknown> },
    ctx: { tenantId: string; organizationId?: string | null; userId?: string | null },
  ): Promise<{ id: string }>
  startJob(jobId: string, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
  updateProgress?(
    jobId: string,
    input: { processedCount?: number; totalCount?: number },
    ctx: { tenantId: string; organizationId?: string | null },
  ): Promise<unknown>
  completeJob(jobId: string, input: { resultSummary?: Record<string, unknown> } | undefined, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
  failJob(jobId: string, input: { errorMessage: string }, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
  cancelJob(jobId: string, ctx: { tenantId: string; organizationId?: string | null; userId?: string | null }): Promise<unknown>
  markCancelled(jobId: string, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
  isCancellationRequested(jobId: string, tenantId: string, organizationId?: string | null): Promise<boolean>
}

export const REPORTS_PROGRESS_JOB_TYPE = 'reports.execution'

/** Resolve `progressService` softly (progress is a core module, but a stripped app may disable it). */
export function tryResolveProgressService(container: { resolve: <T = unknown>(name: string) => T }): ReportsProgressService | null {
  try {
    return container.resolve('progressService') as ReportsProgressService
  } catch {
    return null
  }
}

export type AsyncDispatchResult = { executionId: string; progressJobId: string | null; deduplicated: boolean }

/**
 * Record a `pending` async execution for the requesting user, track it with a
 * cancellable `ProgressJob` and enqueue the async worker. An identical
 * pending/running execution (same report, params hash, visibility
 * fingerprint and requester) is reused instead of starting a second scan,
 * unless it started longer ago than the async timeout: such a row belongs to a
 * worker that died and can never finish.
 * The worker re-resolves the requester's live ACL before running.
 */
export async function dispatchAsyncRun(input: {
  em: EntityManager
  report: Report
  access: ReportsAccess
  params: Record<string, unknown>
  visibilityFingerprint?: string | null
  container?: { resolve: <T = unknown>(name: string) => T }
  /** Report timezone of the run (default UTC); part of the dedupe key. */
  timezone?: string
}): Promise<AsyncDispatchResult> {
  const timezone = input.timezone && input.timezone !== 'UTC' ? input.timezone : undefined
  const paramsHash = timezone ? hashParams({ params: input.params, timezone }) : hashParams(input.params)
  const fingerprint = input.visibilityFingerprint ?? null
  const liveSince = new Date(Date.now() - readTierConfig().asyncTimeoutMs)
  const existing = await input.em.findOne(
    ReportExecution,
    {
      tenantId: input.access.tenantId,
      organizationId: input.access.organizationId,
      reportId: input.report.id,
      paramsHash,
      status: { $in: ['pending', 'running'] },
      requestedByUserId: input.access.userId,
      visibilityFingerprint: fingerprint,
      cancelRequestedAt: null,
      startedAt: { $gt: liveSince },
    } as Record<string, unknown>,
    { orderBy: { createdAt: 'DESC' }, fields: ['id', 'progressJobId'] as never },
  )
  if (existing) return { executionId: existing.id, progressJobId: existing.progressJobId ?? null, deduplicated: true }

  const progress = input.container ? tryResolveProgressService(input.container) : null
  let progressJobId: string | null = null
  if (progress) {
    try {
      const job = await progress.createJob(
        {
          jobType: REPORTS_PROGRESS_JOB_TYPE,
          name: input.report.name.slice(0, 255),
          cancellable: true,
          meta: { reportId: input.report.id },
        },
        { tenantId: input.access.tenantId, organizationId: input.access.organizationId, userId: input.access.userId },
      )
      progressJobId = job.id
    } catch (err) {
      logger.warn('Could not create a progress job for an async report run', { reportId: input.report.id, err })
    }
  }

  const now = new Date()
  const execution = input.em.create(ReportExecution, {
    organizationId: input.access.organizationId,
    tenantId: input.access.tenantId,
    reportId: input.report.id,
    requestedByUserId: input.access.userId,
    paramsHash,
    status: 'pending',
    tier: 'async',
    progressJobId,
    visibilityFingerprint: fingerprint,
    startedAt: now,
    createdAt: now,
  })
  input.em.persist(execution)
  await input.em.flush()
  await getAsyncExecuteQueue().enqueue({
    executionId: execution.id,
    progressJobId: progressJobId ?? undefined,
    requestedByUserId: input.access.userId,
    reportId: input.report.id,
    tenantId: input.access.tenantId,
    organizationId: input.access.organizationId,
    params: input.params,
    ...(timezone ? { timezone } : {}),
    requestedAt: now.toISOString(),
  })
  return { executionId: execution.id, progressJobId, deduplicated: false }
}
