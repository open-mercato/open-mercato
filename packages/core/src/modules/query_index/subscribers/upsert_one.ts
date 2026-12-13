import type { EntityManager } from '@mikro-orm/postgresql'
import type { SubscriberContext } from '@open-mercato/events'
import { sql, type Transaction } from 'kysely'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { isReadProjectionAlwaysConsistent } from '@open-mercato/shared/lib/data/consistency'
import { isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import { upsertIndexRow, reindexSearchTokensForRecord } from '../lib/indexer'
import { applyCoverageAdjustments, createCoverageAdjustments } from '../lib/coverage'
import {
  loadQueryIndexRowScope,
  resolveQueryIndexRecordScope,
  resolveQueryIndexSourceMetadata,
  type QueryIndexScope,
  type QueryIndexSourceMetadata,
} from '../lib/subscriber-scope'

export const metadata = { event: 'query_index.upsert_one', persistent: false }

async function lockLiveTranslationOwner(
  trx: Transaction<Record<string, Record<string, unknown>>>,
  source: QueryIndexSourceMetadata,
  recordId: string,
  scope: QueryIndexScope,
): Promise<boolean> {
  const { tenantColumn, organizationColumn, deletedAtColumn } = source
  if ((!tenantColumn && !organizationColumn)
    || (!tenantColumn && scope.tenantId !== null)
    || (!organizationColumn && scope.organizationId !== null)) return false

  let owner = trx.selectFrom(source.table).select('id').where('id', '=', recordId)
  if (tenantColumn) {
    owner = owner.where(sql<boolean>`${sql.ref(tenantColumn)} is not distinct from ${scope.tenantId}`)
  }
  if (organizationColumn) {
    owner = owner.where(sql<boolean>`${sql.ref(organizationColumn)} is not distinct from ${scope.organizationId}`)
  }
  if (deletedAtColumn) owner = owner.where(deletedAtColumn, 'is', null)
  return !!(await owner.forShare().executeTakeFirst())
}

export default async function handle(payload: any, ctx: SubscriberContext) {
  // Run index maintenance on a FORKED EntityManager (fresh identity map + UnitOfWork)
  // so it can never disturb the originating CRUD write's `em`. The data engine awaits
  // this emit for read-your-writes consistency, which means the subscriber runs
  // synchronously on the request `em`; sharing it would let our `em.find` / raw
  // `getKysely()` queries reset the caller's UoW change-tracking and silently drop the
  // caller's pending write (e.g. the deal's `setCustomFields` insert). The fork reads
  // the same committed DB rows via the shared connection but keeps its own UoW.
  const baseEm = ctx.resolve<EntityManager>('em')
  const em = typeof baseEm?.fork === 'function' ? baseEm.fork() : baseEm
  const entityType = String(payload?.entityType || '')
  const recordId = String(payload?.recordId || '')
  if (!entityType || !recordId) return
  let organizationId: string | null = payload?.organizationId ?? null
  let tenantId: string | null = payload?.tenantId ?? null
  const suppressCoverage = payload?.suppressCoverage === true
  const coverageDelayMs = typeof payload?.coverageDelayMs === 'number' ? payload.coverageDelayMs : undefined
  const alwaysConsistent = isReadProjectionAlwaysConsistent()
  const translationRefresh = payload?.translationRefresh === true
  try {
    if (translationRefresh && !isOrmBackedSystemEntityId(em, entityType)) return
    const source = resolveQueryIndexSourceMetadata(em, entityType)
    if (translationRefresh) {
      const scope = ctx.eventScope
      if (!scope || scope.tenantId === undefined || scope.organizationId === undefined || scope.allowAllTenants) {
        throw new Error('[internal] Translation projection requires trusted tenant and organization scope')
      }
      organizationId = scope.organizationId
      tenantId = scope.tenantId
    } else {
      const resolvedScope = resolveQueryIndexRecordScope({
        payloadOrganizationId: payload?.organizationId,
        payloadTenantId: payload?.tenantId,
        hasPayloadOrganizationId: Object.prototype.hasOwnProperty.call(payload ?? {}, 'organizationId'),
        hasPayloadTenantId: Object.prototype.hasOwnProperty.call(payload ?? {}, 'tenantId'),
        sourceScope: await loadQueryIndexRowScope(em, source, recordId),
      })
      organizationId = resolvedScope.organizationId
      tenantId = resolvedScope.tenantId
    }

    const searchTokenDoc = typeof payload?.searchTokenDoc === 'object' && payload.searchTokenDoc && !Array.isArray(payload.searchTokenDoc)
      ? (payload.searchTokenDoc as Record<string, unknown>)
      : null
    if (alwaysConsistent || translationRefresh) {
      const db = em.getKysely<Record<string, Record<string, unknown>>>()
      const projected = await db.transaction().execute(async (trx) => {
        if (translationRefresh && !await lockLiveTranslationOwner(trx, source, recordId, { tenantId, organizationId })) {
          return false
        }
        const result = await upsertIndexRow(em, {
          entityType,
          recordId,
          organizationId,
          tenantId,
          searchTokenDoc,
          deferSearchTokens: false,
          trx,
        })
        if (!suppressCoverage) {
          const doc = result.doc
          const isActive = !!doc && (doc.deleted_at == null || doc.deleted_at === null)
          let baseDelta: number | undefined =
            typeof payload?.coverageBaseDelta === 'number' ? payload.coverageBaseDelta : undefined
          let indexDelta: number | undefined =
            typeof payload?.coverageIndexDelta === 'number' ? payload.coverageIndexDelta : undefined
          const crudAction = typeof payload?.crudAction === 'string' ? payload.crudAction : undefined

          if (baseDelta === undefined) {
            if (result.revived) baseDelta = 1
            else if (crudAction === 'created') baseDelta = 1
            else baseDelta = 0
          }

          if (indexDelta === undefined) {
            if (isActive && (result.created || result.revived)) indexDelta = 1
            else indexDelta = 0
          }

          if (!isActive && baseDelta > 0) baseDelta = 0
          if (!isActive && indexDelta > 0) indexDelta = 0
          if (!Number.isFinite(baseDelta)) baseDelta = 0
          if (!Number.isFinite(indexDelta)) indexDelta = 0

          const adjustments = createCoverageAdjustments({
            entityType,
            tenantId: tenantId ?? null,
            organizationId: organizationId ?? null,
            baseDelta,
            indexDelta,
          })
          if (adjustments.length) {
            // Stays inside the transaction: `alwaysConsistent` exists to make the read
            // projection and its coverage counters commit together, and the adjustment is a
            // one incrementing statement in steady state (see `applyCoverageAdjustments`), so
            // it holds the coverage row's lock only for that statement.
            await applyCoverageAdjustments(em, adjustments, { trx })
          }
        }
        return true
      })
      if (!projected) return

      const bus = ctx.resolve<any>('eventBus')
      const eventScope = { entityType, recordId, organizationId, tenantId }
      await bus.emitEvent('query_index.vectorize_one', eventScope, { rethrowHandlerErrors: true })
      await bus.emitEvent('search.index_record', { entityId: entityType, recordId, organizationId, tenantId }, { rethrowHandlerErrors: true })
      if (!suppressCoverage && coverageDelayMs !== undefined && coverageDelayMs >= 0) {
        await bus.emitEvent('query_index.coverage.refresh', {
          entityType,
          tenantId: tenantId ?? null,
          organizationId: organizationId ?? null,
          delayMs: coverageDelayMs,
        }, { rethrowHandlerErrors: true })
      }
      return
    }
    // Update the projection row synchronously so list reads (`customValues`) are
    // consistent the moment the write returns; rebuild search tokens afterward.
    const result = await upsertIndexRow(em, {
      entityType,
      recordId,
      organizationId,
      tenantId,
      searchTokenDoc,
      deferSearchTokens: true,
    })
    if (!suppressCoverage) {
      const doc = result.doc
      const isActive = !!doc && (doc.deleted_at == null || doc.deleted_at === null)
      let baseDelta: number | undefined =
        typeof payload?.coverageBaseDelta === 'number' ? payload.coverageBaseDelta : undefined
      let indexDelta: number | undefined =
        typeof payload?.coverageIndexDelta === 'number' ? payload.coverageIndexDelta : undefined
      const crudAction = typeof payload?.crudAction === 'string' ? payload.crudAction : undefined

      if (baseDelta === undefined) {
        if (result.revived) baseDelta = 1
        else if (crudAction === 'created') baseDelta = 1
        else baseDelta = 0
      }

      if (indexDelta === undefined) {
        if (isActive && (result.created || result.revived)) indexDelta = 1
        else indexDelta = 0
      }

      if (!isActive && baseDelta > 0) baseDelta = 0
      if (!isActive && indexDelta > 0) indexDelta = 0
      if (!Number.isFinite(baseDelta)) baseDelta = 0
      if (!Number.isFinite(indexDelta)) indexDelta = 0

      const adjustments = createCoverageAdjustments({
        entityType,
        tenantId: tenantId ?? null,
        organizationId: organizationId ?? null,
        baseDelta,
        indexDelta,
      })
      if (adjustments.length) {
        await applyCoverageAdjustments(em, adjustments)
      }
      if (coverageDelayMs !== undefined && coverageDelayMs >= 0) {
        try {
          const bus = ctx.resolve<any>('eventBus')
          await bus.emitEvent('query_index.coverage.refresh', {
            entityType,
            tenantId: tenantId ?? null,
            organizationId: organizationId ?? null,
            delayMs: coverageDelayMs,
          })
        } catch {}
      }
    }
    const eventScope = { entityType, recordId, organizationId, tenantId }
    const resolvedDoc = result.doc
    try {
      await reindexSearchTokensForRecord(em, { ...eventScope, doc: resolvedDoc, searchTokenDoc })
      const bus = ctx.resolve<any>('eventBus')
      await bus.emitEvent('query_index.vectorize_one', eventScope)
      await bus.emitEvent('search.index_record', { entityId: entityType, recordId, organizationId, tenantId })
    } catch (error) {
      await recordIndexerError(
        { em },
        {
          source: 'query_index',
          handler: 'event:query_index.upsert_one:search_tokens',
          error,
          entityType,
          recordId,
          tenantId: tenantId ?? null,
          organizationId: organizationId ?? null,
          payload,
        },
      ).catch(() => {})
    }
  } catch (error) {
    await recordIndexerError(
      { em },
      {
        source: 'query_index',
        handler: 'event:query_index.upsert_one',
        error,
        entityType,
        recordId,
        tenantId: tenantId ?? null,
        organizationId: organizationId ?? null,
        payload,
      },
    )
    throw error
  }
}
