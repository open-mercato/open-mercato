import { sql } from 'kysely'
import {
  acquireShadowLocks,
  isSearchTokenUuid,
  normalizeSearchTokenUuid,
  runReadCommittedTransaction,
} from './locks'
import type {
  LogicalCatalogueRetireInput,
  LogicalOrphanPurgeInput,
  SearchTokenDbExecutor,
  SearchTokenLogicalProjection,
  SearchTokenProbeExecutor,
  SearchTokenStorageMode,
} from './types'

const SHADOW_DELETE_LOCK_BATCH_SIZE = 500

function projectionForTable(
  targetTable: 'search_tokens' | 'search_tokens_v2',
  isCompact: boolean,
): SearchTokenLogicalProjection {
  return {
    entityTypeRef: `${targetTable}.entity_type`,
    recordIdRef: `${targetTable}.entity_id`,
    organizationIdRef: `${targetTable}.organization_id`,
    tenantIdRef: `${targetTable}.tenant_id`,
    recordIdIsUuid: isCompact,
  }
}

export function createPostgresMaintenanceService(deps: {
  tableExists: (db: SearchTokenDbExecutor) => Promise<boolean>
  withStorageModeRetry: <T>(
    db: SearchTokenProbeExecutor,
    operation: (mode: SearchTokenStorageMode) => Promise<T>,
  ) => Promise<T>
  lookupEntityTypeId: (
    db: SearchTokenDbExecutor,
    entityType: string,
    options?: { bypassNegativeCache?: boolean },
  ) => Promise<number | null>
}) {
  const applyPurgeOrphanPredicates = <Q extends { where: (...args: any[]) => Q }>(
    query: Q,
    targetTable: 'search_tokens' | 'search_tokens_v2',
    entityTypeValue: string | number,
    isCompact: boolean,
    input: LogicalOrphanPurgeInput,
  ): Q => {
    const { tenantId, organizationId, partitionIndex, partitionCount, startedAt, excludeRecordIds } = input
    let tokens = query.where('entity_type', '=', entityTypeValue)
    if (tenantId !== undefined) {
      tokens = tenantId === null
        ? tokens.where('tenant_id', 'is', null)
        : tokens.where('tenant_id', '=', tenantId)
    }
    if (organizationId !== undefined) {
      tokens = organizationId === null
        ? tokens.where('organization_id', 'is', null)
        : tokens.where('organization_id', '=', organizationId)
    }
    if (partitionIndex != null && partitionCount != null) {
      tokens = tokens.where(sql<boolean>`mod(abs(hashtext(entity_id::text)::bigint), ${partitionCount}) = ${partitionIndex}`)
    }
    tokens = tokens.where('created_at', '<', startedAt)
    if (excludeRecordIds?.length) {
      const excludeIds = isCompact
        ? excludeRecordIds.filter((id) => isSearchTokenUuid(id))
        : Array.from(excludeRecordIds)
      if (excludeIds.length) {
        tokens = tokens.where('entity_id', 'not in', excludeIds)
      }
    }
    const projection = projectionForTable(targetTable, isCompact)
    return tokens.where(input.buildSurvivingProjectionPredicate(projection))
  }

  const purgeOrphanTokensFromTable = async (
    db: SearchTokenDbExecutor,
    targetTable: 'search_tokens' | 'search_tokens_v2',
    isCompact: boolean,
    input: LogicalOrphanPurgeInput,
  ): Promise<void> => {
    let entityTypeValue: string | number = input.entityType
    if (isCompact) {
      const entityTypeId = await deps.lookupEntityTypeId(db, input.entityType, { bypassNegativeCache: true })
      if (entityTypeId === null) return
      entityTypeValue = entityTypeId
    }

    if (!isCompact) {
      await applyPurgeOrphanPredicates(
        (db as any).deleteFrom(targetTable),
        targetTable,
        entityTypeValue,
        isCompact,
        input,
      ).execute()
      return
    }

    const entityTypeId = entityTypeValue as number
    let cursorId: string | null = null
    while (true) {
      let idQuery = applyPurgeOrphanPredicates(
        (db as any).selectFrom(targetTable).select('entity_id').distinct(),
        targetTable,
        entityTypeId,
        true,
        input,
      )
      if (cursorId !== null) {
        idQuery = idQuery.where('entity_id', '>', cursorId)
      }
      const idRows = await idQuery
        .orderBy('entity_id', 'asc')
        .limit(SHADOW_DELETE_LOCK_BATCH_SIZE)
        .execute() as Array<{ entity_id: string }>
      if (!idRows.length) break

      cursorId = normalizeSearchTokenUuid(String(idRows[idRows.length - 1]!.entity_id))
      const candidateIds = idRows
        .map((row) => String(row.entity_id))
        .filter((id) => isSearchTokenUuid(id))
        .map((id) => normalizeSearchTokenUuid(id))

      if (candidateIds.length > 0) {
        await runReadCommittedTransaction(db, async (trx) => {
          await acquireShadowLocks(trx, input.entityType, candidateIds)
          await applyPurgeOrphanPredicates(
            (trx as any).deleteFrom(targetTable),
            targetTable,
            entityTypeId,
            true,
            input,
          )
            .where('entity_id', 'in', candidateIds)
            .execute()
        })
      }

      if (idRows.length < SHADOW_DELETE_LOCK_BATCH_SIZE) break
    }
  }

  const purgeOrphans = async (
    db: SearchTokenDbExecutor,
    input: LogicalOrphanPurgeInput,
  ): Promise<void> => {
    if (!(await deps.tableExists(db))) return
    await deps.withStorageModeRetry(db as unknown as SearchTokenProbeExecutor, async (mode) => {
      if (mode === 'compact_v2') {
        await purgeOrphanTokensFromTable(db, 'search_tokens', true, input)
        return
      }
      await purgeOrphanTokensFromTable(db, 'search_tokens', false, input)
      if (mode === 'legacy_v1_with_shadow') {
        await purgeOrphanTokensFromTable(db, 'search_tokens_v2', true, input)
      }
    })
  }

  const applyRetireScopedPredicates = <Q extends { where: (...args: any[]) => Q }>(
    query: Q,
    targetTable: 'search_tokens' | 'search_tokens_v2',
    entityTypeValue: string | number,
    isCompact: boolean,
    input: LogicalCatalogueRetireInput,
  ): Q => {
    const { partitionIndex, partitionCount, excludeRecordIds } = input
    const scoped = sql<boolean>`(tenant_id is not null or organization_id is not null)`
    const inPartition = partitionIndex != null && partitionCount != null
      ? sql<boolean>`mod(abs(hashtext(entity_id::text)::bigint), ${partitionCount}) = ${partitionIndex}`
      : null

    let tokens = query.where('entity_type', '=', entityTypeValue).where(scoped)
    if (inPartition) tokens = tokens.where(inPartition)
    if (excludeRecordIds?.length) {
      const excludeIds = isCompact
        ? excludeRecordIds.filter((id) => isSearchTokenUuid(id))
        : Array.from(excludeRecordIds)
      if (excludeIds.length) {
        tokens = tokens.where('entity_id', 'not in', excludeIds)
      }
    }
    const projection = projectionForTable(targetTable, isCompact)
    return tokens.where(input.buildSurvivingProjectionPredicate(projection))
  }

  const retireScopedTokensFromTable = async (
    db: SearchTokenDbExecutor,
    targetTable: 'search_tokens' | 'search_tokens_v2',
    isCompact: boolean,
    input: LogicalCatalogueRetireInput,
  ): Promise<void> => {
    let entityTypeValue: string | number = input.entityType
    if (isCompact) {
      const entityTypeId = await deps.lookupEntityTypeId(db, input.entityType, { bypassNegativeCache: true })
      if (entityTypeId === null) return
      entityTypeValue = entityTypeId
    }

    if (!isCompact) {
      await applyRetireScopedPredicates(
        (db as any).deleteFrom(targetTable),
        targetTable,
        entityTypeValue,
        isCompact,
        input,
      ).execute()
      return
    }

    const entityTypeId = entityTypeValue as number
    let cursorId: string | null = null
    while (true) {
      let idQuery = applyRetireScopedPredicates(
        (db as any).selectFrom(targetTable).select('entity_id').distinct(),
        targetTable,
        entityTypeId,
        true,
        input,
      )
      if (cursorId !== null) {
        idQuery = idQuery.where('entity_id', '>', cursorId)
      }
      const idRows = await idQuery
        .orderBy('entity_id', 'asc')
        .limit(SHADOW_DELETE_LOCK_BATCH_SIZE)
        .execute() as Array<{ entity_id: string }>
      if (!idRows.length) break

      cursorId = normalizeSearchTokenUuid(String(idRows[idRows.length - 1]!.entity_id))
      const candidateIds = idRows
        .map((row) => String(row.entity_id))
        .filter((id) => isSearchTokenUuid(id))
        .map((id) => normalizeSearchTokenUuid(id))

      if (candidateIds.length > 0) {
        await runReadCommittedTransaction(db, async (trx) => {
          await acquireShadowLocks(trx, input.entityType, candidateIds)
          await applyRetireScopedPredicates(
            (trx as any).deleteFrom(targetTable),
            targetTable,
            entityTypeId,
            true,
            input,
          )
            .where('entity_id', 'in', candidateIds)
            .execute()
        })
      }

      if (idRows.length < SHADOW_DELETE_LOCK_BATCH_SIZE) break
    }
  }

  const retireScopedCatalogue = async (
    db: SearchTokenDbExecutor,
    input: LogicalCatalogueRetireInput,
  ): Promise<void> => {
    if (!(await deps.tableExists(db))) return
    await deps.withStorageModeRetry(db as unknown as SearchTokenProbeExecutor, async (mode) => {
      if (mode === 'compact_v2') {
        await retireScopedTokensFromTable(db, 'search_tokens', true, input)
        return
      }
      await retireScopedTokensFromTable(db, 'search_tokens', false, input)
      if (mode === 'legacy_v1_with_shadow') {
        await retireScopedTokensFromTable(db, 'search_tokens_v2', true, input)
      }
    })
  }

  return {
    purgeOrphans,
    retireScopedCatalogue,
  }
}
