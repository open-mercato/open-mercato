import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { SearchIndexer } from '../../../../../indexer/search-indexer'
import type { EmbeddingService } from '../../../../../vector'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'

import type { EntityManager } from '@mikro-orm/postgresql'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveEmbeddingRuntimeConfig } from '../../../lib/embedding-config'
import { UnsafeOllamaBaseUrlError } from '../../../../../vector/lib/ollama-url-safety'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { searchDebug, searchDebugWarn, searchError } from '../../../../../lib/debug'
import {
  acquireReindexLock,
  clearReindexLock,
  REINDEX_HEARTBEAT_MS,
  reindexGeneration,
  getActiveReindexLock,
  getReindexLockStatus,
  isReindexLockDrained,
  setReindexLockTotal,
  updateReindexProgress,
  withReindexTransaction,
} from '../../../lib/reindex-lock'
import {
  completeReindexProgress,
  startReindexProgressJob,
  failReindexProgress,
} from '../../../lib/reindex-progress'
import { tryResolve } from '../../../lib/tryResolve'
import { canReadReindexProgress } from '../../../lib/reindex-scope'
import { resolveVectorReindexScope } from '../../../lib/vector-reindex-scope'
import { embeddingsReindexOpenApi } from '../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['search.embeddings.manage'] },
}

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
<<<<<<< HEAD
  if (!auth?.tenantId) {
=======
  if (!auth?.tenantId || !auth.sub) {
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
    return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  let payload: { entityId?: string; purgeFirst?: boolean } = {}
  try {
    payload = await req.json()
  } catch {
    // Default values
  }

  const entityId = typeof payload?.entityId === 'string' ? payload.entityId : undefined
  const purgeFirst = payload?.purgeFirst === true

  const container = await createRequestContainer()
<<<<<<< HEAD
  const disposeContainer = async () => {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
  const em = container.resolve('em') as EntityManager
=======
  try {
    const em = container.resolve<EntityManager>('em')
    const scope = await resolveVectorReindexScope([container, em, req, auth, auth.tenantId, metadata.POST.requireFeatures], t)
    if (scope instanceof Response) return scope
    return await runVectorReindex(container, em, {
      tenantId: auth.tenantId, organizationId: scope.organizationId, organizationIds: scope.organizationIds,
      userId: auth.sub, entityId, purgeFirst, t,
    })
  } finally {
    await container.dispose?.()
  }
}

async function runVectorReindex(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  em: EntityManager,
  { tenantId, organizationId, organizationIds, userId, entityId, purgeFirst, t }: {
    tenantId: string
    organizationId: string | null
    organizationIds: string[] | null
    userId: string
    entityId?: string
    purgeFirst: boolean
    t: Awaited<ReturnType<typeof resolveTranslations>>['t']
  },
) {
  // Validate active vector store readiness and required capabilities BEFORE acquiring
  // any lock or queueing background work.
  const vectorStoreResolver = tryResolve<VectorStoreResolver>(container, 'vectorStoreResolver')
  if (vectorStoreResolver) {
    if (purgeFirst && !vectorStoreResolver.hasCapability('purge')) {
      return NextResponse.json(
        { error: t('search.api.errors.vectorPurgeUnsupported', 'The active vector store does not support purging index entries.') },
        { status: 409 },
      )
    }
    const storeDescriptor = await vectorStoreResolver.getActiveStoreDescriptor()
    if (storeDescriptor.status === 'unavailable') {
      return NextResponse.json(
        { error: t('search.api.errors.vectorStoreUnavailable', 'The active vector store is currently unavailable.') },
        { status: 503 },
      )
    }
  }

>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
  const progressService = tryResolve<ProgressService>(container, 'progressService')
  const db = em.getKysely()

  // Check if another vector reindex operation is already in progress
  const existingLock = await getReindexLockStatus(db, tenantId, { type: 'vector' })
  if (existingLock) {
    const startedAt = new Date(existingLock.startedAt)
    return NextResponse.json(
      {
        error: t('search.api.errors.reindexInProgress', 'A reindex operation is already in progress'),
        ...(canReadReindexProgress(organizationIds, existingLock.organizationId) ? { lock: {
          type: existingLock.type,
          action: existingLock.action,
          startedAt: existingLock.startedAt,
          elapsedMinutes: Math.round((Date.now() - startedAt.getTime()) / 60000),
          processedCount: existingLock.processedCount,
          totalCount: existingLock.totalCount,
        } } : {}),
      },
      { status: 409 }
    )
  }

  // Validate and configure the provider before taking the reindex lock.
  try {
    const { config: embeddingConfig, source } = await resolveEmbeddingRuntimeConfig(container, {
      defaultValue: null,
      scope: { tenantId },
    })
    if (embeddingConfig) {
      const embeddingService = container.resolve<EmbeddingService>('vectorEmbeddingService')
      embeddingService.updateConfig(embeddingConfig, { enforceTenantDestinationPolicy: source === 'tenant' })
      searchDebug('search.embeddings.reindex', 'using embedding config', {
        providerId: embeddingConfig.providerId,
        model: embeddingConfig.model,
        dimension: embeddingConfig.dimension,
      })
    }
  } catch (err) {
    if (err instanceof UnsafeOllamaBaseUrlError) {
      return NextResponse.json(
        {
          error: t(
            'search.api.errors.invalidOllamaBaseUrl',
            'Ollama base URL is not allowed. Set OLLAMA_BASE_URL in the environment, or add the host to OM_SEARCH_OLLAMA_BASE_URL_ALLOWLIST.',
          ),
          reason: err.reason,
        },
        { status: 400 },
      )
    }
    searchDebugWarn('search.embeddings.reindex', 'failed to load embedding config, using defaults', {
      error: err instanceof Error ? err.message : err,
    })
  }

  const searchIndexer = tryResolve<SearchIndexer>(container, 'searchIndexer')
  if (!searchIndexer) {
    return NextResponse.json(
      { error: t('search.api.errors.indexUnavailable', 'Search indexer unavailable') },
      { status: 503 },
    )
  }

  // Acquire lock before starting the operation
<<<<<<< HEAD
  const { acquired: lockAcquired } = await acquireReindexLock(db, {
    type: 'vector',
    action: entityId ? `reindex:${entityId}` : 'reindex:all',
    tenantId: auth.tenantId,
    organizationId: auth.orgId ?? null,
  })
=======
  const generation = reindexGeneration(randomUUID())
  const { acquired: lockAcquired } = await withReindexTransaction(em, tenantId, 'vector', (transaction) =>
    acquireReindexLock(transaction.getKysely(), {
      type: 'vector',
      action: entityId ? `reindex:${entityId}` : 'reindex:all',
      tenantId,
      organizationId,
      generation,
    }),
  )
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))

  if (!lockAcquired) {
    return NextResponse.json(
      { error: t('search.api.errors.lockFailed', 'Failed to acquire reindex lock') },
      { status: 409 }
    )
  }

  const withinRun = <Result>(write: (transaction: EntityManager) => Promise<Result>) =>
    withReindexTransaction(em, tenantId, 'vector', async (transaction) => {
      const current = await getActiveReindexLock(transaction.getKysely(), tenantId, 'vector', organizationId, { forUpdate: true })
      return current === generation ? write(transaction) : undefined
    })
  let progressJobId: string | null = null
  let draining = false
  let pendingHeartbeat: ReturnType<typeof updateReindexProgress> | null = null
  const heartbeat = setInterval(() => {
    if (pendingHeartbeat) return
    pendingHeartbeat = updateReindexProgress(db, tenantId, 'vector', 0, organizationId, generation)
      .finally(() => { pendingHeartbeat = null })
  }, REINDEX_HEARTBEAT_MS)
  heartbeat.unref()

  try {
    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'vector',
        handler: 'api:search.embeddings.reindex',
        message: entityId
          ? `Vector reindex requested for ${entityId}`
          : 'Vector reindex requested for all entities',
        entityType: entityId ?? null,
<<<<<<< HEAD
        tenantId: auth.tenantId ?? null,
        organizationId: auth.orgId ?? null,
=======
        tenantId,
        organizationId,
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
        details: { purgeFirst },
      },
    ).catch(() => undefined)

<<<<<<< HEAD
    // Use queue-based vector reindexing (similar to fulltext)
    // This enqueues batches for background processing by workers
    let result
    if (entityId) {
      result = await searchIndexer.reindexEntityToVector({
        entityId: entityId as EntityId,
        tenantId: auth.tenantId,
        organizationId: auth.orgId ?? null,
        purgeFirst,
        useQueue: true,
      })
    } else {
      result = await searchIndexer.reindexAllToVector({
        tenantId: auth.tenantId,
        organizationId: auth.orgId ?? null,
        purgeFirst,
        useQueue: true,
      })
    }

    await ensureReindexProgressJob({
      em,
      progressService,
      type: 'vector',
      tenantId: auth.tenantId,
      organizationId: auth.orgId ?? null,
      userId: auth.sub ?? null,
      totalCount: result.recordsIndexed,
      description: entityId
        ? `Vector reindex ${entityId} (queued)`
        : 'Vector reindex all entities (queued)',
    })
=======
    const scope = { tenantId, organizationId, userId }
    const progressId = await withinRun((transaction) => startReindexProgressJob({
      em: transaction,
      progressService,
      type: 'vector',
      ...scope,
      generation,
      description: entityId ? `Vector reindex ${entityId} (queued)` : 'Vector reindex all entities (queued)',
      supersededMessage: t('search.api.errors.reindexSuperseded', 'Superseded by a newer reindex.'),
    }))
    if (progressId === undefined) {
      return NextResponse.json({ error: t('search.api.errors.reindexSuperseded', 'Superseded by a newer reindex.') }, { status: 409 })
    }
    progressJobId = progressId
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))

    let nextBatchIndex = 0
    const run = {
      generation,
      isActive: async () => (await getActiveReindexLock(db, tenantId, 'vector', organizationId)) === generation,
      enqueue: async (publish: (batchIndex?: number) => Promise<unknown>) => (await withinRun(async (transaction) => {
        const active = await updateReindexProgress(transaction.getKysely(), tenantId, 'vector', 0, organizationId, generation)
        if (!active) return false
        await publish(nextBatchIndex++)
        return true
      })) ?? false,
    }
    const options = { tenantId, organizationId, purgeFirst, useQueue: true, run }
    const result = entityId
      ? await searchIndexer.reindexEntityToVector({ ...options, entityId: entityId as EntityId })
      : await searchIndexer.reindexAllToVector(options)

    draining = await withinRun(async (transaction) => {
      const jobsEnqueued = result.jobsEnqueued ?? 0
      const counts = jobsEnqueued > 0
        ? await setReindexLockTotal(transaction.getKysely(), tenantId, 'vector', result.recordsIndexed, organizationId, generation)
        : null
      if (jobsEnqueued > 0 && !counts) throw new Error('[internal] Vector reindex total unavailable')
      if (progressService && progressJobId) {
        await progressService.updateProgress(progressJobId, {
          totalCount: result.recordsIndexed,
          processedCount: counts?.processedCount ?? 0,
        }, scope)
      }

      const queued = jobsEnqueued > 0 && !isReindexLockDrained(counts)
      const progress = { em: transaction, progressService, type: 'vector' as const, tenantId, organizationId, progressJobId }
      if (!result.success) {
        await failReindexProgress({
          ...progress,
          errorMessage: result.errors[0]?.error ?? t('search.api.errors.reindexFailed', 'Vector reindex failed. Please try again or contact support.'),
        })
      } else if (!queued) {
        await completeReindexProgress({
<<<<<<< HEAD
          em,
          progressService,
          type: 'vector',
          tenantId: auth.tenantId,
          organizationId: auth.orgId ?? null,
=======
          ...progress,
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
          resultSummary: {
            entitiesProcessed: result.entitiesProcessed,
            recordsIndexed: result.recordsIndexed,
            jobsEnqueued,
            errors: result.errors.length,
          },
        })
<<<<<<< HEAD
      } else {
        await failReindexProgress({
          em,
          progressService,
          type: 'vector',
          tenantId: auth.tenantId,
          organizationId: auth.orgId ?? null,
          errorMessage: result.errors[0]?.error ?? 'Vector reindex failed before queueing work',
        })
      }
      await clearReindexLock(db, auth.tenantId, 'vector', auth.orgId ?? null)
    }
=======
      }
      return queued
    }) ?? false
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))

    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'vector',
        handler: 'api:search.embeddings.reindex',
        message: result.jobsEnqueued
          ? `Vector reindex enqueued ${result.jobsEnqueued} jobs for ${entityId ?? 'all entities'}`
          : `Vector reindex completed for ${entityId ?? 'all entities'}`,
        entityType: entityId ?? null,
<<<<<<< HEAD
        tenantId: auth.tenantId ?? null,
        organizationId: auth.orgId ?? null,
=======
        tenantId,
        organizationId,
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
        details: {
          purgeFirst,
          recordsIndexed: result.recordsIndexed,
          jobsEnqueued: result.jobsEnqueued,
          success: result.success,
        },
      },
    ).catch(() => undefined)

    return NextResponse.json({
      ok: result.success,
      recordsIndexed: result.recordsIndexed,
      jobsEnqueued: result.jobsEnqueued,
      entitiesProcessed: result.entitiesProcessed,
      errors: result.errors.length > 0 ? result.errors : undefined,
    })
  } catch (error: unknown) {
    const err = error as { message?: string; status?: number; statusCode?: number }
    const status = typeof err?.status === 'number'
      ? err.status
      : (typeof err?.statusCode === 'number' ? err.statusCode : 500)
    searchError('search.embeddings.reindex', 'failed', {
      error: error instanceof Error ? error.message : error,
      stack: error instanceof Error ? error.stack : undefined,
      status,
    })
    await withinRun((transaction) => failReindexProgress({
      em: transaction,
      progressService,
      type: 'vector',
<<<<<<< HEAD
      tenantId: auth.tenantId,
      organizationId: auth.orgId ?? null,
=======
      tenantId,
      organizationId,
      progressJobId,
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
      errorMessage: error instanceof Error ? error.message : 'Vector reindex failed',
    }))
    return NextResponse.json(
      { error: t('search.api.errors.reindexFailed', 'Vector reindex failed. Please try again or contact support.') },
      { status: status >= 400 ? status : 500 }
    )
  } finally {
    clearInterval(heartbeat)
    await pendingHeartbeat
    if (!draining) await clearReindexLock(db, tenantId, 'vector', organizationId, generation)
  }
}

export const openApi = embeddingsReindexOpenApi
