import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { SearchIndexer } from '../../../../../indexer/search-indexer'
import type { EmbeddingService } from '../../../../../vector'
import type { VectorStoreResolver } from '../../../../../vector/provider'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'

import type { EntityManager } from '@mikro-orm/postgresql'
import type { Kysely } from 'kysely'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveEmbeddingRuntimeConfig } from '../../../lib/embedding-config'
import { UnsafeOllamaBaseUrlError } from '../../../../../vector/lib/ollama-url-safety'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { searchDebug, searchDebugWarn, searchError } from '../../../../../lib/debug'
import { acquireReindexLock, clearReindexLock, getReindexLockStatus } from '../../../lib/reindex-lock'
import {
  completeReindexProgress,
  ensureReindexProgressJob,
  failReindexProgress,
} from '../../../lib/reindex-progress'
import { tryResolve } from '../../../lib/tryResolve'
import { canReadReindexProgress, resolveReindexOrganizationScope } from '../../../lib/reindex-scope'
import { embeddingsReindexOpenApi } from '../../openapi'

const EMBEDDINGS_REINDEX_FEATURES = ['search.embeddings.manage']

export const metadata = {
  POST: { requireAuth: true, requireFeatures: EMBEDDINGS_REINDEX_FEATURES },
}

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.sub) {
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
  const disposeContainer = async () => {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }

  let authorizedOrganizationId: string | null
  try {
    authorizedOrganizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })
  } catch (error) {
    await disposeContainer()
    if (isCrudHttpError(error)) {
      return NextResponse.json(
        error.body,
        { status: error.status, ...(error.headers ? { headers: error.headers } : {}) },
      )
    }
    throw error
  }

  const em = container.resolve('em') as EntityManager
  const reindexScope = await resolveReindexOrganizationScope(container, em, req, auth, auth.tenantId, EMBEDDINGS_REINDEX_FEATURES)
    .catch(async (error: unknown) => {
      await disposeContainer()
      throw error
    })
  if (!reindexScope.ok || (reindexScope.organizationIds !== null && reindexScope.organizationId === null)) {
    await disposeContainer()
    return reindexScope.ok || reindexScope.status === 403
      ? NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      : NextResponse.json({ error: t('search.api.errors.serviceUnavailable', 'Search service unavailable') }, { status: 503 })
  }
  const organizationId = isSuperAdminAuth(auth) ? authorizedOrganizationId : reindexScope.organizationId
  if (!organizationId && !isSuperAdminAuth(auth)) {
    await disposeContainer()
    return organizationScopeRequiredResponse()
  }

  // Validate active vector store readiness and required capabilities BEFORE acquiring
  // any lock or queueing background work.
  const vectorStoreResolver = tryResolve<VectorStoreResolver>(container, 'vectorStoreResolver')
  if (vectorStoreResolver) {
    if (purgeFirst && !vectorStoreResolver.hasCapability('purge')) {
      await disposeContainer()
      return NextResponse.json(
        { error: t('search.api.errors.vectorPurgeUnsupported', 'The active vector store does not support purging index entries.') },
        { status: 409 },
      )
    }
    const storeDescriptor = await vectorStoreResolver.getActiveStoreDescriptor()
    if (storeDescriptor.status === 'unavailable') {
      await disposeContainer()
      return NextResponse.json(
        { error: t('search.api.errors.vectorStoreUnavailable', 'The active vector store is currently unavailable.') },
        { status: 503 },
      )
    }
  }

  const progressService = tryResolve<ProgressService>(container, 'progressService')
  const db = (em as unknown as { getKysely: () => Kysely<any> }).getKysely()

  // Check if another vector reindex operation is already in progress
  const existingLock = await getReindexLockStatus(db, auth.tenantId, { type: 'vector' })
  if (existingLock) {
    await disposeContainer()
    const startedAt = new Date(existingLock.startedAt)
    const canReadProgress = canReadReindexProgress(reindexScope.organizationIds, existingLock.organizationId)
    return NextResponse.json(
      {
        error: t('search.api.errors.reindexInProgress', 'A reindex operation is already in progress'),
        ...(canReadProgress ? { lock: {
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
      scope: { tenantId: auth.tenantId },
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
      await disposeContainer()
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
    await disposeContainer()
    return NextResponse.json(
      { error: t('search.api.errors.indexUnavailable', 'Search indexer unavailable') },
      { status: 503 },
    )
  }

  // Acquire lock before starting the operation
  const { acquired: lockAcquired } = await acquireReindexLock(db, {
    type: 'vector',
    action: entityId ? `reindex:${entityId}` : 'reindex:all',
    tenantId: auth.tenantId,
    organizationId,
  })

  if (!lockAcquired) {
    await disposeContainer()
    return NextResponse.json(
      { error: t('search.api.errors.lockFailed', 'Failed to acquire reindex lock') },
      { status: 409 }
    )
  }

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
        tenantId: auth.tenantId ?? null,
        organizationId,
        details: { purgeFirst },
      },
    ).catch(() => undefined)

    // Use queue-based vector reindexing (similar to fulltext)
    // This enqueues batches for background processing by workers
    let result
    if (entityId) {
      result = await searchIndexer.reindexEntityToVector({
        entityId: entityId as EntityId,
        tenantId: auth.tenantId,
        organizationId,
        purgeFirst,
        useQueue: true,
      })
    } else {
      result = await searchIndexer.reindexAllToVector({
        tenantId: auth.tenantId,
        organizationId,
        purgeFirst,
        useQueue: true,
      })
    }

    await ensureReindexProgressJob({
      em,
      progressService,
      type: 'vector',
      tenantId: auth.tenantId,
      organizationId,
      userId: auth.isApiKey ? auth.userId ?? null : auth.sub,
      totalCount: result.recordsIndexed,
      description: entityId
        ? `Vector reindex ${entityId} (queued)`
        : 'Vector reindex all entities (queued)',
    })

    if ((result.jobsEnqueued ?? 0) === 0) {
      if (result.success) {
        await completeReindexProgress({
          em,
          progressService,
          type: 'vector',
          tenantId: auth.tenantId,
          organizationId,
          resultSummary: {
            entitiesProcessed: result.entitiesProcessed,
            recordsIndexed: result.recordsIndexed,
            jobsEnqueued: result.jobsEnqueued ?? 0,
            errors: result.errors.length,
          },
        })
      } else {
        await failReindexProgress({
          em,
          progressService,
          type: 'vector',
          tenantId: auth.tenantId,
          organizationId,
          errorMessage: result.errors[0]?.error ?? 'Vector reindex failed before queueing work',
        })
      }
      await clearReindexLock(db, auth.tenantId, 'vector', organizationId)
    }

    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'vector',
        handler: 'api:search.embeddings.reindex',
        message: result.jobsEnqueued
          ? `Vector reindex enqueued ${result.jobsEnqueued} jobs for ${entityId ?? 'all entities'}`
          : `Vector reindex completed for ${entityId ?? 'all entities'}`,
        entityType: entityId ?? null,
        tenantId: auth.tenantId ?? null,
        organizationId,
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
    await failReindexProgress({
      em,
      progressService,
      type: 'vector',
      tenantId: auth.tenantId,
      organizationId,
      errorMessage: error instanceof Error ? error.message : 'Vector reindex failed',
    })
    return NextResponse.json(
      { error: t('search.api.errors.reindexFailed', 'Vector reindex failed. Please try again or contact support.') },
      { status: status >= 400 ? status : 500 }
    )
  } finally {
    // Queued workers own the lock until completion.
    await disposeContainer()
  }
}

export const openApi = embeddingsReindexOpenApi
