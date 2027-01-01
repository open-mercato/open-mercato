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

async function findActiveJob(
  em: EntityManager,
  type: ReindexProgressType,
  tenantId: string,
  organizationId?: string | null,
): Promise<ProgressJob | null> {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('progress')) return null
  return em.findOne(
    ProgressJob,
    {
      ...buildScopeFilter(type, tenantId, organizationId),
      status: { $in: ['pending', 'running'] },
    },
    {
      orderBy: { createdAt: 'DESC' },
    },
  )
}

export async function findActiveReindexProgressJob(
  em: EntityManager,
  type: ReindexProgressType,
  tenantId: string,
  organizationId?: string | null,
): Promise<Pick<ProgressJob, 'id' | 'createdAt'> | null> {
  return findActiveJob(em, type, tenantId, organizationId)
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
  const current = await findActiveJob(params.em, params.type, params.tenantId, params.organizationId)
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
}): Promise<string | null> {
  const progressService = params.progressService
  if (!progressService) return null
  for (let attempt = 0; attempt < MAX_SUPERSEDED_JOBS; attempt += 1) {
    const orphan = await findActiveJob(params.em, params.type, params.tenantId, params.organizationId)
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
}): Promise<boolean> {
  if (!Number.isFinite(params.delta) || params.delta <= 0) return false
  const current = await findActiveJob(params.em, params.type, params.tenantId, params.organizationId)
  if (!current) return false
  const updated = await params.progressService.incrementProgress(
    current.id,
    params.delta,
    {
      tenantId: params.tenantId,
      organizationId: params.organizationId ?? null,
      userId: null,
    },
  )
<<<<<<< HEAD
=======
  if (updated.status === 'cancelled' || updated.status === 'failed') return false
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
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
  return (await findActiveJob(params.em, params.type, params.tenantId, params.organizationId)) != null
}

export async function completeReindexProgress(params: {
  em: EntityManager
  progressService: ProgressService | null
  type: ReindexProgressType
  tenantId: string
  organizationId?: string | null
  resultSummary?: Record<string, unknown>
}): Promise<void> {
  if (!params.progressService) return
  const current = await findActiveJob(params.em, params.type, params.tenantId, params.organizationId)
  if (!current) return
  await params.progressService.completeJob(
    current.id,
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
  progressJobId?: string
}): Promise<void> {
  if (!params.progressService) return
  const targetJobId = params.progressJobId
    ?? (await findActiveJob(params.em, params.type, params.tenantId, params.organizationId))?.id
  if (!targetJobId) return
  await params.progressService.failJob(
    targetJobId,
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
}): Promise<void> {
  if (!params.progressService) return
<<<<<<< HEAD
  const current = await findActiveJob(params.em, params.type, params.tenantId, params.organizationId)
  if (!current) return
  await params.progressService.cancelJob(
    current.id,
    {
      tenantId: params.tenantId,
      organizationId: params.organizationId ?? null,
      userId: params.userId ?? null,
    },
  )
=======
  const jobId = params.progressJobId === undefined
    ? (await findActiveReindexProgressJob(params.em, params.type, params.tenantId, params.organizationId))?.id
    : params.progressJobId
  if (!jobId) return
  const scope = {
    tenantId: params.tenantId,
    organizationId: params.organizationId ?? null,
    userId: params.userId ?? null,
  }
  await params.progressService.markCancelled(jobId, scope)
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
}
