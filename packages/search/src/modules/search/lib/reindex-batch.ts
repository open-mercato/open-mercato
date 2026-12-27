import type { EntityManager } from '@mikro-orm/postgresql'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import {
  claimReindexBatch,
  clearReindexLock,
  getActiveReindexLock,
  isReindexLockDrained,
  updateReindexProgress,
  withReindexTransaction,
  type ReindexLockType,
} from './reindex-lock'
import { completeReindexProgress, findActiveReindexProgressJob } from './reindex-progress'

export async function creditReindexBatch(params: {
  em: EntityManager
  progressService: ProgressService | null
  tenantId: string
  organizationId: string | null
  type: ReindexLockType
  generation: string
  batchIndex?: number
  count: number
}) {
  const { em, type, tenantId, organizationId, generation, batchIndex, count, progressService } = params
  await withReindexTransaction(em, tenantId, type, async (transaction) => {
    const db = transaction.getKysely()
    const active = await getActiveReindexLock(db, tenantId, type, organizationId, { forUpdate: true })
    if (active !== generation) return
    if (batchIndex !== undefined && !await claimReindexBatch(db, tenantId, type, organizationId, generation, batchIndex, count)) return
    const counts = await updateReindexProgress(db, tenantId, type, count, organizationId, generation)
    if (!counts) throw new Error('[internal] Reindex batch lost its active lock')
    const drained = isReindexLockDrained(counts)
    if (progressService) {
      const job = await findActiveReindexProgressJob(transaction, type, tenantId, organizationId, generation)
      if (job) {
        await progressService.updateProgress(job.id, {
          processedCount: counts.processedCount,
          totalCount: counts.totalCount ?? undefined,
        }, { tenantId, organizationId })
        if (drained) {
          await completeReindexProgress({
            em: transaction, progressService, type, tenantId, organizationId,
            progressJobId: job.id, resultSummary: { ...counts },
          })
        }
      }
    }
    if (drained) await clearReindexLock(db, tenantId, type, organizationId, generation)
  })
}
