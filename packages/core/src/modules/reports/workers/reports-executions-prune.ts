import type { EntityManager } from '@mikro-orm/postgresql'
import { ReportExecution, ReportSnapshot, ReportSnapshotRow } from '../data/entities'
import { snapshotRetentionCutoff } from '../lib/snapshots'
import {
  REPORTS_EXECUTIONS_PRUNE_QUEUE,
  calculateOrphanCutoff,
  calculateRetentionCutoff,
  formatTimeoutError,
  readPruneConfigFromEnv,
  type ReportsPruneRunResult,
} from '../lib/prune'
import { readJobTenantId } from '../lib/queues'
import { releaseExportFile } from '../lib/export-storage'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('reports').child({ component: 'workers/executions-prune' })

export const metadata = {
  queue: REPORTS_EXECUTIONS_PRUNE_QUEUE,
  id: 'reports:executions-prune',
  concurrency: 1,
}

type HandlerContext = {
  resolve: <T = unknown>(name: string) => T
}

/**
 * Daily retention pass over `reports_executions`.
 *
 * Two passes per tick:
 *   1. Release the stored export files of rows where `started_at < now -
 *      retentionDays` (attachments), then delete those rows.
 *   2. Reap orphan `running` rows whose `started_at` predates
 *      `now - asyncTimeoutMs - 60s` — mark them `failed` instead of
 *      deleting so the schedule UI can still surface the failure.
 *
 * The worker is enqueued daily per tenant by the scheduler job registered in
 * `setup.ts` (payload scoped to the tenant), or manually (all tenants). It is
 * deliberately idempotent — invoking it twice in the same minute does
 * nothing harmful because both queries are bounded by the same cutoff
 * timestamps.
 */
export default async function handle(job: unknown, ctx: HandlerContext): Promise<ReportsPruneRunResult> {
  const em = (ctx.resolve('em') as EntityManager).fork()
  const config = readPruneConfigFromEnv()
  const now = new Date()
  const retentionCutoff = calculateRetentionCutoff(now, config.retentionDays)
  const orphanCutoff = calculateOrphanCutoff(now, config.asyncTimeoutMs)
  const tenantId = readJobTenantId(job)
  const tenantScope = tenantId ? { tenantId } : {}

  const filesReleased = await releaseExpiredExportFiles(em, ctx, retentionCutoff, tenantScope)

  const prunedCount = await em.nativeDelete(ReportExecution, {
    ...tenantScope,
    startedAt: { $lt: retentionCutoff },
    $or: [{ resultAttachmentId: null }, { id: { $in: filesReleased.releasedExecutionIds } }],
  } as Record<string, unknown>)

  const orphanRows = await em.find(ReportExecution, {
    ...tenantScope,
    status: 'running',
    startedAt: { $lt: orphanCutoff },
  } as Record<string, unknown>)
  let reapedCount = 0
  if (orphanRows.length > 0) {
    const timeoutMessage = formatTimeoutError(config.asyncTimeoutMs)
    for (const row of orphanRows) {
      row.status = 'failed'
      row.completedAt = now
      row.errorText = timeoutMessage
      reapedCount += 1
    }
    await em.flush()
  }

  const snapshotRowsPruned = await pruneSnapshotRows(em, now, tenantScope)

  if (prunedCount > 0 || reapedCount > 0 || filesReleased.failed > 0 || snapshotRowsPruned > 0) {
    logger.info('Executions prune completed', {
      prunedCount,
      reapedCount,
      filesReleased: filesReleased.releasedExecutionIds.length,
      filesKept: filesReleased.failed,
      snapshotRowsPruned,
      retentionCutoff: retentionCutoff.toISOString(),
      orphanCutoff: orphanCutoff.toISOString(),
    })
  }

  return { prunedCount, reapedCount, retentionCutoff, orphanCutoff }
}

const SNAPSHOT_PRUNE_LIMIT_PER_RUN = 1000

/**
 * Snapshot retention (spec 8): rows older than each snapshot's
 * `retention_days` (default 730) are deleted; rows of deleted snapshots are
 * deleted outright.
 */
export async function pruneSnapshotRows(em: EntityManager, now: Date, tenantScope: { tenantId?: string }): Promise<number> {
  const snapshots = await em.find(
    ReportSnapshot,
    { ...tenantScope } as Record<string, unknown>,
    { fields: ['id', 'tenantId', 'organizationId', 'retentionDays', 'deletedAt'] as never, limit: SNAPSHOT_PRUNE_LIMIT_PER_RUN, orderBy: { lastRunAt: 'ASC' } },
  )
  let pruned = 0
  for (const snapshot of snapshots) {
    const where: Record<string, unknown> = { snapshotId: snapshot.id, tenantId: snapshot.tenantId, organizationId: snapshot.organizationId }
    if (!snapshot.deletedAt) where.snapshotAt = { $lt: snapshotRetentionCutoff(now, snapshot.retentionDays) }
    pruned += await em.nativeDelete(ReportSnapshotRow, where)
  }
  return pruned
}

const RELEASE_LIMIT_PER_RUN = 2000

/**
 * Release the stored export files of expired executions (attachment row +
 * bytes). Executions whose file could not be released stay for the next
 * run, so no file is ever orphaned by deleting its execution first.
 */
export async function releaseExpiredExportFiles(
  em: EntityManager,
  ctx: HandlerContext,
  cutoff: Date,
  tenantScope: { tenantId?: string },
): Promise<{ releasedExecutionIds: string[]; failed: number }> {
  const releasedExecutionIds: string[] = []
  let failed = 0
  const rows = await em.find(
    ReportExecution,
    { ...tenantScope, startedAt: { $lt: cutoff }, resultAttachmentId: { $ne: null } } as Record<string, unknown>,
    { fields: ['id', 'tenantId', 'organizationId', 'resultAttachmentId'] as never, limit: RELEASE_LIMIT_PER_RUN },
  )
  for (const row of rows) {
    if (!row.resultAttachmentId) continue
    try {
      const released = await releaseExportFile(ctx, {
        attachmentId: row.resultAttachmentId,
        executionId: row.id,
        tenantId: row.tenantId,
        organizationId: row.organizationId,
      })
      if (released) releasedExecutionIds.push(row.id)
      else failed += 1
    } catch (err) {
      failed += 1
      logger.warn('Could not release an expired export file', { executionId: row.id, err })
    }
  }
  return { releasedExecutionIds, failed }
}
