import type { EntityManager } from '@mikro-orm/postgresql'
import type { SubscriberContext } from '@open-mercato/events'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { reindexEntity } from '../lib/reindexer'
import type { ReindexRefusalReason } from '../lib/reindexer'
import type { VectorIndexService } from '@open-mercato/search/vector'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { resolveQueryIndexReindexScope } from '../lib/subscriber-scope'

/** Operator-facing text for a sweep that deliberately did no work. */
const REINDEX_REFUSAL_MESSAGES: Record<ReindexRefusalReason, string> = {
  'configured-entity-exclusion':
    'the entity type is excluded from query indexing (default exclusion or OM_QUERY_INDEX_ENTITY_BLOCKLIST).',
  'no-tenant-column':
    'the source table has no tenant_id column and the entity type is not declared tenant-global. ' +
    'Declare it with registerTenantGlobalEntityTypes() if it is a global catalogue.',
  'column-probe-failed':
    'the source table\'s columns could not be read, so no scope could be proven. This is usually ' +
    'transient - retry the reindex.',
  'declared-global-but-org-scoped':
    'the entity type is declared tenant-global but its table carries an organization_id column. ' +
    'A global projection requires a table with neither scope column; remove the declaration or ' +
    'the column.',
  'excluded-entity-type':
    'the entity type is excluded from the query index because its rows hold values with no index consumer.',
}

export const metadata = { event: 'query_index.reindex', persistent: true }

function forkReindexEntityManager(em: EntityManager): EntityManager {
  const fork = (em as unknown as { fork?: (options?: Record<string, unknown>) => EntityManager }).fork
  if (typeof fork !== 'function') return em
  return fork.call(em, { clear: true, freshEventManager: true, useContext: false })
}

export default async function handle(payload: Record<string, unknown>, ctx: SubscriberContext) {
  const entityType = String(payload?.entityType || '')
  if (!entityType) return
  if (!ctx.eventScope) throw new Error('[internal] Query index reindex requires trusted event scope')
  const allowAllTenants = ctx.eventScope.tenantId === null && ctx.eventScope.allowAllTenants === true
  const { tenantId, organizationId } = resolveQueryIndexReindexScope({
    tenantId: allowAllTenants ? undefined : ctx.eventScope.tenantId,
    organizationId: ctx.eventScope.organizationId,
    allowAllTenants,
  })

  const em = forkReindexEntityManager(ctx.resolve<EntityManager>('em'))
  const eventBus = ctx.resolve<any>('eventBus')
  let vectorService: VectorIndexService | null = null
  try {
    vectorService = ctx.resolve<VectorIndexService>('vectorIndexService')
  } catch {
    vectorService = null
  }
  const forceFull: boolean = Boolean(payload?.force)
  const batchSize = Number.isFinite(payload?.batchSize) ? Number(payload.batchSize) : undefined
  const partitionCount = Number.isFinite(payload?.partitionCount) ? Math.max(1, Math.trunc(Number(payload.partitionCount))) : undefined
  const partitionIndex = Number.isFinite(payload?.partitionIndex) ? Math.max(0, Math.trunc(Number(payload.partitionIndex))) : undefined
  const resetCoverage = typeof payload?.resetCoverage === 'boolean' ? payload.resetCoverage : undefined
  const requestedByUserId = typeof payload?.requestedByUserId === 'string' ? payload.requestedByUserId : null

  const progressTenantId = typeof tenantId === 'string' && tenantId.length > 0 ? tenantId : null
  const progressOrganizationId = typeof organizationId === 'string' && organizationId.length > 0 ? organizationId : null
  const progressPartitionIndex = Number.isFinite(partitionIndex) ? partitionIndex : null
  const progressPartitionCount = Number.isFinite(partitionCount) ? partitionCount : null
  let progressService: ProgressService | null = null
  let progressJobId: string | null = null
  let progressEnabled = false
  try {
    progressService = ctx.resolve<ProgressService>('progressService')
    progressEnabled = progressService != null && progressTenantId != null
  } catch {
    progressService = null
    progressEnabled = false
  }

  const updateProgress = async (
    info: { processed: number; total: number },
    options?: { complete?: boolean; failed?: boolean; errorMessage?: string },
  ): Promise<void> => {
    if (!progressEnabled || !progressService || !progressTenantId) return
    const progressCtx = {
      tenantId: progressTenantId,
      organizationId: progressOrganizationId,
      userId: requestedByUserId,
    }
    const totalCount = Number.isFinite(info.total) ? Math.max(0, info.total) : 0
    const processedCount = Number.isFinite(info.processed) ? Math.max(0, info.processed) : 0
    const progressPercent = totalCount > 0 ? Math.min(100, Math.round((processedCount / totalCount) * 100)) : 0
    try {
      if (!progressJobId) {
        const created = await progressService.createJob({
          jobType: 'query_index.reindex',
          name: `Query index reindex: ${entityType}`,
          description: progressPartitionCount && progressPartitionCount > 1
            ? `Partition ${((progressPartitionIndex ?? 0) + 1).toString()} of ${progressPartitionCount.toString()}`
            : undefined,
          totalCount: totalCount > 0 ? totalCount : undefined,
          cancellable: false,
          meta: {
            entityType,
            partitionIndex: progressPartitionIndex,
            partitionCount: progressPartitionCount,
          },
          partitionIndex: progressPartitionIndex ?? undefined,
          partitionCount: progressPartitionCount ?? undefined,
        }, progressCtx)
        progressJobId = created.id
        await progressService.startJob(progressJobId, progressCtx)
      }

      await progressService.updateProgress(
        progressJobId,
        {
          processedCount,
          totalCount: totalCount > 0 ? totalCount : undefined,
          progressPercent,
        },
        progressCtx,
      )

      if (options?.complete) {
        await progressService.completeJob(
          progressJobId,
          {
            resultSummary: {
              entityType,
              processed: processedCount,
              total: totalCount,
            },
          },
          progressCtx,
        )
      } else if (options?.failed) {
        await progressService.failJob(
          progressJobId,
          {
            errorMessage: options.errorMessage ?? `Reindex failed for ${entityType}`,
          },
          progressCtx,
        )
      }
    } catch {
      // Never block query_index subscriber execution because of progress tracking.
    }
  }

  try {
    await recordIndexerLog(
      { em },
      {
        source: 'query_index',
        handler: 'event:query_index.reindex',
        message: `Reindex started for ${entityType}`,
        entityType,
        tenantId: tenantId ?? null,
        organizationId: organizationId ?? null,
        details: {
          force: forceFull,
          batchSize: batchSize ?? null,
          partitionCount: partitionCount ?? null,
          partitionIndex: partitionIndex ?? null,
          resetCoverage: resetCoverage ?? null,
        },
      },
    )
    const result = await reindexEntity(em, {
      entityType,
      tenantId,
      organizationId,
      force: forceFull,
      batchSize,
      eventBus,
      emitVectorizeEvents: true,
      partitionCount,
      partitionIndex,
      resetCoverage,
      vectorService,
      onProgress: (info) => updateProgress(info),
    })
    await updateProgress(
      { processed: result.processed, total: result.total },
      { complete: true },
    )
    // A refused sweep is byte-identical to a successful zero-row one, so without this the
    // status page - the one screen built to answer "why is this entity type not indexed" -
    // reports a green completion with no stated reason. That undercuts the guard's own
    // safety argument, which is that a missing declaration "shows up in the log".
    await recordIndexerLog(
      { em },
      {
        source: 'query_index',
        handler: 'event:query_index.reindex',
        level: result.refused ? 'warn' : undefined,
        message: result.refused
          ? `Reindex refused for ${entityType}: ${REINDEX_REFUSAL_MESSAGES[result.refused]}`
          : `Reindex completed for ${entityType}`,
        entityType,
        tenantId: tenantId ?? null,
        organizationId: organizationId ?? null,
        details: {
          processed: result.processed,
          total: result.total,
          tenantScopes: result.tenantScopes,
          scopes: result.scopes,
          ...(result.refused ? { refused: result.refused } : {}),
        },
      },
    )
  } catch (error) {
    await updateProgress(
      { processed: 0, total: 0 },
      { failed: true, errorMessage: error instanceof Error ? error.message : String(error) },
    )
    await recordIndexerLog(
      { em },
      {
        source: 'query_index',
        handler: 'event:query_index.reindex',
        level: 'warn',
        message: `Reindex failed for ${entityType}`,
        entityType,
        tenantId: tenantId ?? null,
        organizationId: organizationId ?? null,
        details: {
          error: error instanceof Error ? error.message : String(error),
        },
      },
    ).catch(() => undefined)
    await recordIndexerError(
      { em },
      {
        source: 'query_index',
        handler: 'event:query_index.reindex',
        error,
        entityType,
        tenantId: tenantId ?? null,
        organizationId: organizationId ?? null,
        payload,
      },
    )
    throw error
  }
}
