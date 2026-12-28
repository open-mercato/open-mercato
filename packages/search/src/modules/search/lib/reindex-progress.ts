import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ProgressJob } from '@open-mercato/core/modules/progress/data/entities'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'

export type ReindexProgressType = 'fulltext' | 'vector'

const REINDEX_JOB_CONFIG: Record<ReindexProgressType, { jobType: string; name: string }> = {
  fulltext: {
    jobType: 'search.reindex.fulltext',
    name: 'Search fulltext reindex',
  },
  vector: {
    jobType: 'search.reindex.vector',
    name: 'Search vector reindex',
  },
}

function buildScopeFilter(
  type: ReindexProgressType,
  tenantId: string,
  organizationId?: string | null,
) {
  const config = REINDEX_JOB_CONFIG[type]
  return {
    jobType: config.jobType,
    tenantId,
    organizationId: organizationId ?? null,
  }
}

export async function findActiveReindexProgressJob(
  em: EntityManager,
  type: ReindexProgressType,
  tenantId: string,
  organizationId?: string | null,
  generation?: string,
): Promise<Pick<ProgressJob, 'id' | 'createdAt'> | null> {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('progress')) return null
  return em.findOne(
    ProgressJob,
    {
      ...buildScopeFilter(type, tenantId, organizationId),
      ...(generation === undefined ? {} : { meta: { reindexGeneration: generation } }),
      status: { $in: ['pending', 'running'] },
    },
    {
      orderBy: { createdAt: 'DESC' },
      disableIdentityMap: true,
      fields: ['id', 'createdAt'],
    },
  )
}

export async function ensureReindexProgressJob(params: {
  em: EntityManager
  progressService: ProgressService | null
  type: ReindexProgressType
  tenantId: string
  organizationId?: string | null
  userId?: string | null
  totalCount?: number | null
  description?: string | null
}): Promise<string | null> {
  const progressService = params.progressService
  if (!progressService) return null
  const current = await findActiveReindexProgressJob(params.em, params.type, params.tenantId, params.organizationId)
  if (current) {
    if (typeof params.totalCount === 'number') {
      await progressService.updateProgress(
        current.id,
        { totalCount: params.totalCount },
        {
          tenantId: params.tenantId,
          organizationId: params.organizationId ?? null,
          userId: params.userId ?? null,
        },
      )
    }
    return current.id
  }

  return createRunningJob({ ...params, progressService })
}

const MAX_SUPERSEDED_JOBS = 20

/**
 * Start a fresh progress job for a reindex run that has just acquired its lock.
 *
 * Holding the lock means no other run in this scope is alive, so any job still marked
 * active belongs to a run whose lock went stale; it is failed instead of adopted, so its
 * processed count cannot leak into the new run's totals. Call this before enqueueing
 * batches: workers drop the lock when they find no active job. `supersededMessage` is
 * stored as the failed job's error message, so pass it already translated.
 */
export async function startReindexProgressJob(params: {
  em: EntityManager
  progressService: ProgressService | null
  type: ReindexProgressType
  tenantId: string
  organizationId?: string | null
  userId?: string | null
  description?: string | null
  supersededMessage: string
  generation?: string
}): Promise<string | null> {
  const progressService = params.progressService
  if (!progressService) return null
  for (let attempt = 0; attempt < MAX_SUPERSEDED_JOBS; attempt += 1) {
    const orphan = await findActiveReindexProgressJob(params.em, params.type, params.tenantId, params.organizationId)
    if (!orphan) break
    const settled = await progressService.failJob(
      orphan.id,
      { errorMessage: params.supersededMessage },
      {
        tenantId: params.tenantId,
        organizationId: params.organizationId ?? null,
        userId: params.userId ?? null,
      },
    )
    if (settled.status === 'pending' || settled.status === 'running') break
  }
  return createRunningJob({ ...params, progressService })
}

async function createRunningJob(params: {
  progressService: ProgressService
  type: ReindexProgressType
  tenantId: string
  organizationId?: string | null
  userId?: string | null
  totalCount?: number | null
  description?: string | null
  generation?: string
}): Promise<string> {
  const config = REINDEX_JOB_CONFIG[params.type]
  const created = await params.progressService.createJob(
    {
      jobType: config.jobType,
      name: config.name,
      description: params.description ?? undefined,
      totalCount: params.totalCount ?? undefined,
      cancellable: true,
      meta: {
        source: 'search',
        type: params.type,
        ...(params.generation === undefined ? {} : { reindexGeneration: params.generation }),
      },
    },
    {
      tenantId: params.tenantId,
      organizationId: params.organizationId ?? null,
      userId: params.userId ?? null,
    },
  )
  await params.progressService.startJob(created.id, {
    tenantId: params.tenantId,
    organizationId: params.organizationId ?? null,
    userId: params.userId ?? null,
  })
  return created.id
}

export async function incrementReindexProgress(params: {
  em: EntityManager
  progressService: ProgressService
  type: ReindexProgressType
  tenantId: string
  organizationId?: string | null
  delta: number
  progressJobId?: string
}): Promise<boolean> {
  if (!Number.isFinite(params.delta) || params.delta <= 0) return false
  const jobId = params.progressJobId ?? (
    await findActiveReindexProgressJob(params.em, params.type, params.tenantId, params.organizationId)
  )?.id
  if (!jobId) return false
  const updated = await params.progressService.incrementProgress(
    jobId,
    params.delta,
    {
      tenantId: params.tenantId,
      organizationId: params.organizationId ?? null,
      userId: null,
    },
  )
  if (params.type === 'fulltext' && updated.status === 'cancelled') return false
  if (updated.totalCount && updated.processedCount >= updated.totalCount) {
    await params.progressService.completeJob(
      updated.id,
      {
        resultSummary: {
          processedCount: updated.processedCount,
          totalCount: updated.totalCount,
        },
      },
      {
        tenantId: params.tenantId,
        organizationId: params.organizationId ?? null,
        userId: null,
      },
    )
    return true
  }
  return false
}

export async function hasActiveReindexProgress(params: {
  em: EntityManager
  type: ReindexProgressType
  tenantId: string
  organizationId?: string | null
}): Promise<boolean> {
  return (await findActiveReindexProgressJob(params.em, params.type, params.tenantId, params.organizationId)) != null
}

export async function completeReindexProgress(params: {
  em: EntityManager
  progressService: ProgressService | null
  type: ReindexProgressType
  tenantId: string
  organizationId?: string | null
  resultSummary?: Record<string, unknown>
  progressJobId?: string | null
}): Promise<void> {
  if (!params.progressService) return
  const jobId = params.progressJobId === undefined
    ? (await findActiveReindexProgressJob(params.em, params.type, params.tenantId, params.organizationId))?.id
    : params.progressJobId
  if (!jobId) return
  await params.progressService.completeJob(
    jobId,
    { resultSummary: params.resultSummary ?? {} },
    {
      tenantId: params.tenantId,
      organizationId: params.organizationId ?? null,
      userId: null,
    },
  )
}

export async function failReindexProgress(params: {
  em: EntityManager
  progressService: ProgressService | null
  type: ReindexProgressType
  tenantId: string
  organizationId?: string | null
  errorMessage: string
  progressJobId?: string | null
}): Promise<void> {
  if (!params.progressService) return
  const jobId = params.progressJobId === undefined
    ? (await findActiveReindexProgressJob(params.em, params.type, params.tenantId, params.organizationId))?.id
    : params.progressJobId
  if (!jobId) return
  await params.progressService.failJob(
    jobId,
    { errorMessage: params.errorMessage },
    {
      tenantId: params.tenantId,
      organizationId: params.organizationId ?? null,
      userId: null,
    },
  )
}

export async function cancelReindexProgress(params: {
  em: EntityManager
  progressService: ProgressService | null
  type: ReindexProgressType
  tenantId: string
  organizationId?: string | null
  userId?: string | null
  progressJobId?: string | null
}): Promise<void> {
  if (!params.progressService) return
  const jobId = params.progressJobId === undefined
    ? (await findActiveReindexProgressJob(params.em, params.type, params.tenantId, params.organizationId))?.id
    : params.progressJobId
  if (!jobId) return
  const scope = {
    tenantId: params.tenantId,
    organizationId: params.organizationId ?? null,
    userId: params.userId ?? null,
  }
  if (params.type === 'fulltext') {
    await params.progressService.markCancelled(jobId, scope)
  } else {
    await params.progressService.cancelJob(jobId, scope)
  }
}
