import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AwilixContainer } from 'awilix'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { SearchStrategy } from '@open-mercato/shared/modules/search'
import type { SearchIndexer } from '@open-mercato/search/indexer'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import type { EntityManager } from '@mikro-orm/postgresql'
<<<<<<< HEAD
import type { Kysely } from 'kysely'
import { searchDebug, searchError } from '../../../../lib/debug'
=======
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { reportSearchError, searchDebug, searchError, searchWarn } from '../../../../lib/debug'
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))
import {
  acquireReindexLock,
  clearReindexLock,
  getReindexLockStatus,
  isReindexLockDrained,
  setReindexLockTotal,
} from '../../lib/reindex-lock'
import {
  completeReindexProgress,
  failReindexProgress,
  startReindexProgressJob,
} from '../../lib/reindex-progress'
import { tryResolve } from '../../lib/tryResolve'
import { FULLTEXT_REINDEX_FEATURES, canReadReindexProgress, resolveReindexOrganizationScope } from '../../lib/reindex-scope'
import { reindexOpenApi } from '../openapi'

/** Strategy with optional stats support */
type StrategyWithStats = SearchStrategy & {
  getIndexStats?: (tenantId: string) => Promise<Record<string, unknown> | null>
  clearIndex?: (tenantId: string) => Promise<void>
  canClearOrganization?: () => boolean
  clearOrganization?: (tenantId: string, organizationId: string, entityId?: EntityId) => Promise<void>
  recreateIndex?: (tenantId: string) => Promise<void>
}

/** Collect stats from all strategies that support it */
async function collectStrategyStats(
  strategies: StrategyWithStats[],
  tenantId: string
): Promise<Record<string, Record<string, unknown> | null>> {
  const stats: Record<string, Record<string, unknown> | null> = {}
  for (const strategy of strategies) {
    if (typeof strategy.getIndexStats === 'function') {
      try {
        const isAvailable = await strategy.isAvailable()
        if (isAvailable) {
          stats[strategy.id] = await strategy.getIndexStats(tenantId)
        }
      } catch {
        // Skip strategy if stats collection fails
      }
    }
  }
  return stats
}

export const metadata = {
  POST: { requireAuth: true, requireFeatures: FULLTEXT_REINDEX_FEATURES },
}

type ReindexAction = 'clear' | 'recreate' | 'reindex'

const toJson = (payload: Record<string, unknown>, init?: ResponseInit) => NextResponse.json(payload, init)

const unauthorized = async () => {
  const { t } = await resolveTranslations()
  return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
}

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.sub) {
    return await unauthorized()
  }

  // Capture tenantId as non-null for TypeScript (we checked above)
  const tenantId = auth.tenantId

  let payload: { action?: ReindexAction; entityId?: string; useQueue?: boolean } = {}
  try {
    payload = await req.json()
  } catch {
    // Default to reindex
  }

  const action: ReindexAction =
    payload.action === 'clear' ? 'clear' :
    payload.action === 'recreate' ? 'recreate' : 'reindex'
  const entityId = typeof payload.entityId === 'string' ? payload.entityId : undefined
  // Use queue by default (requires queue workers to be running), can be disabled with useQueue: false
  const useQueue = payload.useQueue !== false
  const container = await createRequestContainer()
  try {
    const em = container.resolve<EntityManager>('em')
    const scope = await resolveReindexOrganizationScope(container, em, req, auth, tenantId)
    const forbidden = () => toJson({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
    if (!scope.ok) {
      return scope.status === 403 ? forbidden() : toJson({
        error: t('search.api.errors.serviceUnavailable', 'Search service unavailable'),
      }, { status: 503 })
    }
    const recreatingWholeIndex = action === 'recreate' && !entityId
    if (recreatingWholeIndex && !scope.canRecreateTenantIndex) return forbidden()

    const organizationIds = recreatingWholeIndex ? null : scope.organizationIds
    const organizationId = action === 'reindex'
      ? scope.organizationId
      : organizationIds?.length === 1 ? organizationIds[0] : null
    if (action === 'reindex' && organizationIds !== null && organizationId === null) return forbidden()

    return await runReindex(container, { tenantId, organizationIds, organizationId, userId: auth.sub, action, entityId, useQueue, t })
  } catch (error: unknown) {
    if (isCrudHttpError(error)) {
      return await crudHttpErrorResponse(error)
    }
    searchError('search.reindex', 'Failed', {
      err: error,
      tenantId,
    })
    reportSearchError('search.reindex', error, 'search.reindex_failed', { action })
    return toJson(
      { error: t('search.api.errors.reindexFailed', 'Reindex operation failed. Please try again or contact support.') },
      { status: 500 },
    )
  } finally {
    await container.dispose?.()
  }
}

async function runReindex(container: AwilixContainer, {
  tenantId,
  organizationIds,
  organizationId,
  userId,
  action,
  entityId,
  useQueue,
  t,
}: {
  tenantId: string
  organizationIds: string[] | null
  organizationId: string | null
  userId: string
  action: ReindexAction
  entityId: string | undefined
  useQueue: boolean
  t: Awaited<ReturnType<typeof resolveTranslations>>['t']
}) {
  let keepLockForQueuedWorkers = false
  const em = container.resolve('em') as EntityManager
  const progressService = tryResolve<ProgressService>(container, 'progressService')
  const db = (em as unknown as { getKysely: () => Kysely<any> }).getKysely()

  // Check if another fulltext reindex operation is already in progress
  const existingLock = await getReindexLockStatus(db, tenantId, { type: 'fulltext' })
  if (existingLock) {
    const startedAt = new Date(existingLock.startedAt)
    const canReadProgress = canReadReindexProgress(organizationIds, existingLock.organizationId)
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

  // Acquire lock before starting the operation
  const { acquired: lockAcquired } = await acquireReindexLock(db, {
    type: 'fulltext',
    action,
    tenantId: tenantId,
    organizationId: organizationId,
  })

  if (!lockAcquired) {
    return NextResponse.json(
      { error: t('search.api.errors.lockFailed', 'Failed to acquire reindex lock') },
      { status: 409 }
    )
  }

  try {
    // Get all search strategies
    const searchStrategies = (container.resolve('searchStrategies') as StrategyWithStats[] | undefined) ?? []

    // Find a strategy that supports index management (clear/recreate)
    const indexableStrategy = searchStrategies.find(
      (s) => typeof s.clearIndex === 'function' || typeof s.recreateIndex === 'function'
    )

    if (!indexableStrategy) {
      return toJson(
        { error: t('search.api.errors.noIndexableStrategy', 'No indexable search strategy is configured') },
        { status: 503 }
      )
    }

    // Check if strategy is available
    const isAvailable = await indexableStrategy.isAvailable()
    if (!isAvailable) {
      return toJson(
        { error: t('search.api.errors.strategyUnavailable', 'Search strategy is not available') },
        { status: 503 }
      )
    }

    // Perform the requested action
    if (action === 'reindex') {
      // Full reindex: recreate index and re-index all data
      const searchIndexer = container.resolve('searchIndexer') as SearchIndexer | undefined
      if (!searchIndexer) {
        return toJson(
          { error: t('search.api.errors.indexerUnavailable', 'Search indexer is not available') },
          { status: 503 }
        )
      }

      let result
      const orgId = organizationId
      const progressScope = {
        tenantId,
        organizationId: organizationId,
        userId: userId,
      }
      const progressJobId = await startReindexProgressJob({
        em,
        progressService,
        type: 'fulltext',
        ...progressScope,
        description: entityId
          ? `Reindex ${entityId} (${useQueue ? 'queued' : 'sync'})`
          : `Reindex all entities (${useQueue ? 'queued' : 'sync'})`,
        supersededMessage: t('search.api.errors.reindexSuperseded', 'Superseded by a newer reindex.'),
      })

      // Debug: List enabled entities
      const enabledEntities = searchIndexer.listEnabledEntities()
      searchDebug('search.reindex', 'Starting reindex', {
        tenantId: tenantId,
        orgId,
        enabledEntities,
        entityId: entityId ?? 'all',
        useQueue,
      })

      // Log reindex started
      await recordIndexerLog(
        { em },
        {
          source: 'fulltext',
          handler: 'api:search.reindex',
          message: entityId
            ? `Starting Meilisearch reindex for ${entityId}`
            : `Starting Meilisearch reindex for all entities (${enabledEntities.join(', ')})`,
          entityType: entityId ?? null,
          tenantId: tenantId,
          organizationId: orgId,
          details: { enabledEntities, useQueue },
        },
      )

      if (entityId) {
        // Reindex specific entity
        result = await searchIndexer.reindexEntityToFulltext({
          entityId: entityId as EntityId,
          tenantId: tenantId,
          organizationId: orgId,
          recreateIndex: true,
          useQueue,
          onProgress: (progress) => {
            searchDebug('search.reindex', 'Progress', progress)
            // Note: Heartbeat is updated by workers during job processing, not during enqueueing
          },
        })
        searchDebug('search.reindex', 'Reindexed entity to Meilisearch', {
          entityId,
          tenantId: tenantId,
          recordsIndexed: result.recordsIndexed,
          jobsEnqueued: result.jobsEnqueued,
          errors: result.errors,
        })

        // Log to indexer status logs
        await recordIndexerLog(
          { em },
          {
            source: 'fulltext',
            handler: 'api:search.reindex',
            message: useQueue
              ? `Enqueued ${result.jobsEnqueued ?? 0} jobs for Meilisearch reindex of ${entityId}`
              : `Reindexed ${result.recordsIndexed} records to Meilisearch for ${entityId}`,
            entityType: entityId,
            tenantId: tenantId,
            organizationId: orgId,
            details: {
              recordsIndexed: result.recordsIndexed,
              jobsEnqueued: result.jobsEnqueued,
              useQueue,
              errors: result.errors.length > 0 ? result.errors : undefined,
            },
          },
        )

        // Log any batch errors to error logs
        for (const err of result.errors) {
          await recordIndexerError(
            { em },
            {
              source: 'fulltext',
              handler: 'api:search.reindex',
              error: new Error(err.error),
              entityType: err.entityId,
              tenantId: tenantId,
              organizationId: orgId,
              payload: { action, useQueue },
            },
          )
        }
      } else {
        // Reindex all entities
        result = await searchIndexer.reindexAllToFulltext({
          tenantId: tenantId,
          organizationId: orgId,
          recreateIndex: true,
          useQueue,
          onProgress: (progress) => {
            searchDebug('search.reindex', 'Progress', progress)
            // Note: Heartbeat is updated by workers during job processing, not during enqueueing
          },
        })
        searchDebug('search.reindex', 'Reindexed all entities to Meilisearch', {
          tenantId: tenantId,
          entitiesProcessed: result.entitiesProcessed,
          recordsIndexed: result.recordsIndexed,
          jobsEnqueued: result.jobsEnqueued,
          errors: result.errors,
        })

        // Log to indexer status logs
        await recordIndexerLog(
          { em },
          {
            source: 'fulltext',
            handler: 'api:search.reindex',
            message: useQueue
              ? `Enqueued ${result.jobsEnqueued ?? 0} jobs for Meilisearch reindex of all entities`
              : `Reindexed ${result.recordsIndexed} records to Meilisearch for ${result.entitiesProcessed} entities`,
            tenantId: tenantId,
            organizationId: orgId,
            details: {
              entitiesProcessed: result.entitiesProcessed,
              recordsIndexed: result.recordsIndexed,
              jobsEnqueued: result.jobsEnqueued,
              useQueue,
              errors: result.errors.length > 0 ? result.errors : undefined,
            },
          },
        )

        // Log any batch errors to error logs
        for (const err of result.errors) {
          await recordIndexerError(
            { em },
            {
              source: 'fulltext',
              handler: 'api:search.reindex',
              error: new Error(err.error),
              entityType: err.entityId,
              tenantId: tenantId,
              organizationId: orgId,
              payload: { action, useQueue },
            },
          )
        }
      }

<<<<<<< HEAD
      if (progressService && progressJobId) {
        await progressService.updateProgress(progressJobId, { totalCount: result.recordsIndexed }, progressScope)
      }
      const jobsEnqueued = result.jobsEnqueued ?? 0
      const lockCounts = useQueue && jobsEnqueued > 0
        ? await setReindexLockTotal(db, tenantId, 'fulltext', result.recordsIndexed, organizationId)
        : null
      if (useQueue && jobsEnqueued > 0 && !isReindexLockDrained(lockCounts)) {
        keepLockForQueuedWorkers = true
      } else if (!result.success) {
        await failReindexProgress({
          em,
          progressService,
          type: 'fulltext',
          tenantId,
          organizationId: organizationId,
          errorMessage: result.errors[0]?.error ?? t('search.api.errors.reindexFailed', 'Reindex operation failed.'),
        })
      } else {
        await completeReindexProgress({
          em,
          progressService,
          type: 'fulltext',
          tenantId,
          organizationId: organizationId,
          resultSummary: {
            entitiesProcessed: result.entitiesProcessed,
            recordsIndexed: result.recordsIndexed,
            jobsEnqueued: result.jobsEnqueued ?? 0,
            errors: result.errors.length,
          },
        })
      }
=======
      const enabledEntitySet = new Set<string>(enabledEntities)
      const genericReindexError = t('search.api.errors.reindexFailed', 'Reindex operation failed.')
      for (const err of result.errors) {
        const entityError = new Error(err.error)
        const trustedEntityId = enabledEntitySet.has(err.entityId) ? err.entityId : undefined
        searchError('search.reindex', 'Reindex entity failed', {
          ...(trustedEntityId ? { entityId: trustedEntityId } : {}),
          tenantId,
          organizationId: orgId,
          err: entityError,
        })
        reportSearchError('search.reindex', entityError, 'search.reindex_entity_failed', {
          ...(trustedEntityId ? { entityId: trustedEntityId } : {}),
          action,
        })
      }

      keepLockForQueuedWorkers = await withinRun(async (transaction) => {
        if (progressService && progressJobId) {
          await progressService.updateProgress(progressJobId, { totalCount: result.recordsIndexed }, progressScope)
        }
        const jobsEnqueued = result.jobsEnqueued ?? 0
        const lockCounts = useQueue && jobsEnqueued > 0
          ? await setReindexLockTotal(transaction.getKysely(), tenantId, 'fulltext', result.recordsIndexed, organizationId, generation)
          : null
        if (useQueue && jobsEnqueued > 0 && !isReindexLockDrained(lockCounts)) return true

        const progress = { em: transaction, progressService, type: 'fulltext' as const, tenantId, organizationId, progressJobId }
        if (!result.success) {
          await failReindexProgress({
            ...progress,
            errorMessage: genericReindexError,
          })
        } else {
          await completeReindexProgress({
            ...progress,
            resultSummary: {
              entitiesProcessed: result.entitiesProcessed,
              recordsIndexed: result.recordsIndexed,
              jobsEnqueued,
              errors: result.errors.length,
            },
          })
        }
        return false
      }) ?? false
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))

      // Get updated stats from all strategies
      const stats = organizationIds === null ? await collectStrategyStats(searchStrategies, tenantId) : {}
      const sanitizedErrors = result.errors.length > 0
        ? result.errors.map((entry) => ({
            entityId: entry.entityId,
            error: genericReindexError,
          }))
        : undefined

      return toJson({
        ok: result.success,
        ...(result.success
          ? {}
          : { error: t('search.api.errors.reindexIncomplete', 'Reindex did not complete. Check the search activity log for details.') }),
        action,
        entityId: entityId ?? null,
        useQueue,
        result: {
          entitiesProcessed: result.entitiesProcessed,
          recordsIndexed: result.recordsIndexed,
          jobsEnqueued: result.jobsEnqueued ?? 0,
          errors: sanitizedErrors,
        },
        stats,
      })
    } else if (organizationIds !== null) {
      if (!indexableStrategy.clearOrganization || indexableStrategy.canClearOrganization?.() === false) {
        return toJson({ error: t('search.api.errors.strategyUnavailable', 'Search strategy is not available') }, { status: 503 })
      }
      for (const scopedOrganizationId of organizationIds) {
        await indexableStrategy.clearOrganization(tenantId, scopedOrganizationId, entityId as EntityId | undefined)
      }
      await recordIndexerLog(
        { em },
        {
          source: 'fulltext',
          handler: 'api:search.reindex',
          message: entityId ? 'Purged entity from authorized organizations' : 'Cleared authorized organizations from search index',
          entityType: entityId ?? null,
          tenantId,
          organizationId,
          details: { organizationIds },
        },
      )
    } else if (entityId) {
      // Purge specific entity
      await indexableStrategy.purge?.(entityId as EntityId, tenantId)
      searchDebug('search.reindex', 'Purged entity', { strategyId: indexableStrategy.id, entityId, tenantId: tenantId })

      await recordIndexerLog(
        { em },
        {
          source: 'fulltext',
          handler: 'api:search.reindex',
          message: `Purged entity ${entityId} from Meilisearch`,
          entityType: entityId,
          tenantId: tenantId,
          organizationId: organizationId,
        },
      )
    } else if (action === 'clear') {
      // Clear all documents but keep index
      if (indexableStrategy.clearIndex) {
        await indexableStrategy.clearIndex(tenantId)
        searchDebug('search.reindex', 'Cleared index', { strategyId: indexableStrategy.id, tenantId: tenantId })

        await recordIndexerLog(
          { em },
          {
            source: 'fulltext',
            handler: 'api:search.reindex',
            message: 'Cleared all documents from Meilisearch index',
            tenantId: tenantId,
            organizationId: organizationId,
          },
        )
      }
    } else {
      // Recreate the entire index
      if (indexableStrategy.recreateIndex) {
        await indexableStrategy.recreateIndex(tenantId)
        searchDebug('search.reindex', 'Recreated index', { strategyId: indexableStrategy.id, tenantId: tenantId })

        await recordIndexerLog(
          { em },
          {
            source: 'fulltext',
            handler: 'api:search.reindex',
            message: 'Recreated Meilisearch index',
            tenantId: tenantId,
            organizationId: organizationId,
          },
        )
      }
    }

    // Get updated stats from all strategies
    const stats = organizationIds === null ? await collectStrategyStats(searchStrategies, tenantId) : {}

    return toJson({
      ok: true,
      action,
      entityId: entityId ?? null,
      stats,
    })
  } catch (error: unknown) {
    const genericReindexError = t('search.api.errors.reindexFailed', 'Reindex operation failed.')

    if (isCrudHttpError(error)) {
      try {
        await withinRun((transaction) => failReindexProgress({
          em: transaction,
          progressService,
          type: 'fulltext',
          tenantId,
          organizationId: organizationId,
          progressJobId,
          errorMessage: genericReindexError,
        }))
      } catch (cleanupError) {
        searchWarn('search.reindex', 'Failed to mark reindex progress failed after HTTP error', {
          err: cleanupError,
          tenantId,
        })
        reportSearchError('search.reindex', cleanupError, 'search.reindex_progress_fail_failed', { action })
      }
      return await crudHttpErrorResponse(error)
    }

    // Log full error details server-side only
    searchError('search.reindex', 'Failed', {
      err: error,
      tenantId: tenantId,
    })
    reportSearchError('search.reindex', error, 'search.reindex_failed', { action })

    // Record error to indexer error logs
    try {
      await recordIndexerError(
        { em },
        {
          source: 'fulltext',
          handler: 'api:search.reindex',
          error,
          entityType: entityId ?? null,
          tenantId: tenantId,
          organizationId: organizationId,
          payload: { action, entityId, useQueue },
        },
      )
    } catch (logError) {
      searchWarn('search.reindex', 'Failed to persist indexer error log', {
        err: logError,
        tenantId,
      })
      reportSearchError('search.reindex', logError, 'search.reindex_error_log_failed', { action })
    }

<<<<<<< HEAD
    await failReindexProgress({
      em,
      progressService,
      type: 'fulltext',
      tenantId,
      organizationId: organizationId,
      errorMessage: error instanceof Error ? error.message : 'Fulltext reindex failed',
    })
=======
    try {
      await withinRun((transaction) => failReindexProgress({
        em: transaction,
        progressService,
        type: 'fulltext',
        tenantId,
        organizationId: organizationId,
        progressJobId,
        errorMessage: genericReindexError,
      }))
    } catch (progressError) {
      searchWarn('search.reindex', 'Failed to mark reindex progress as failed', {
        err: progressError,
        tenantId,
      })
      reportSearchError('search.reindex', progressError, 'search.reindex_progress_fail_failed', { action })
    }
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))

    // Return generic message to client - don't expose internal error details
    return toJson(
      { error: t('search.api.errors.reindexFailed', 'Reindex operation failed. Please try again or contact support.') },
      { status: 500 }
    )
  } finally {
    // Only clear lock immediately if NOT using queue mode
    // When using queue mode, workers update heartbeat and stale detection handles cleanup
    if (!keepLockForQueuedWorkers) {
<<<<<<< HEAD
      await clearReindexLock(db, tenantId, 'fulltext', organizationId)
=======
      try {
        await clearReindexLock(db, tenantId, 'fulltext', organizationId, generation)
      } catch (lockError) {
        searchWarn('search.reindex', 'Failed to clear reindex lock', {
          err: lockError,
          tenantId,
        })
        reportSearchError('search.reindex', lockError, 'search.reindex_lock_clear_failed', { action })
      }
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))
    }
  }
}

export const openApi = reindexOpenApi
