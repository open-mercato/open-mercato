import { type Kysely, sql } from 'kysely'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { lookupSearchTokenEntityTypeId } from '@open-mercato/shared/lib/search/dictionary'
import {
  withSearchTokenStorageModeRetry,
  type SearchTokenStorageMode,
} from '@open-mercato/shared/lib/search/storageMode'
import {
  acquireSearchTokenShadowLocks,
  isSearchTokenUuid,
  normalizeSearchTokenUuid,
  runReadCommittedTransaction,
} from './search-tokens'

const SHADOW_DELETE_LOCK_BATCH_SIZE = 500

type PurgeOrphansOptions = {
  entityType: string
  tenantId?: string | null
  organizationId?: string | null
  partitionIndex: number | null
  partitionCount: number | null
  startedAt: Date
  /**
   * Records whose index rows must be preserved even though this run did not refresh
   * them. A row that failed to be written still looks untouched to the `updated_at`
   * predicate below, so without this the purge would delete the very entries the run
   * failed to rebuild.
   */
  excludeRecordIds?: string[]
}

async function searchTokensTableExists(db: Kysely<any>): Promise<boolean> {
  const row = await db
    .selectFrom('information_schema.tables' as any)
    .select(sql<number>`1`.as('one') as any)
    .where(sql<boolean>`table_schema = current_schema()`)
    .where('table_name' as any, '=', 'search_tokens')
    .limit(1)
    .executeTakeFirst()
  return !!row
}

function applyPurgeOrphanPredicates<Q extends { where: (...args: any[]) => Q }>(
  query: Q,
  targetTable: 'search_tokens' | 'search_tokens_v2',
  entityTypeValue: string | number,
  isCompact: boolean,
  options: PurgeOrphansOptions,
): Q {
  const { entityType, tenantId, partitionIndex, partitionCount, startedAt } = options
  let tokens = query.where('entity_type' as any, '=', entityTypeValue)
  if (tenantId !== undefined) {
    tokens = tenantId === null
      ? tokens.where('tenant_id' as any, 'is', null)
      : tokens.where('tenant_id' as any, '=', tenantId)
  }
  if (options.organizationId !== undefined) {
    tokens = options.organizationId === null
      ? tokens.where('organization_id' as any, 'is', null)
      : tokens.where('organization_id' as any, '=', options.organizationId)
  }
  if (partitionIndex != null && partitionCount != null) {
    tokens = tokens.where(sql<boolean>`mod(abs(hashtext(entity_id::text)::bigint), ${partitionCount}) = ${partitionIndex}`)
  }
  tokens = tokens.where('created_at' as any, '<', startedAt as any)
  if (options.excludeRecordIds?.length) {
    const excludeIds = isCompact
      ? options.excludeRecordIds.filter((id) => isSearchTokenUuid(id))
      : options.excludeRecordIds
    if (excludeIds.length) {
      tokens = tokens.where('entity_id' as any, 'not in', excludeIds)
    }
  }
  const entityIdRef = sql.ref(`${targetTable}.entity_id`)
  const tenantIdRef = sql.ref(`${targetTable}.tenant_id`)
  const organizationIdRef = sql.ref(`${targetTable}.organization_id`)
  const entityIdMatch = isCompact
    ? sql<boolean>`surviving.entity_id = ${entityIdRef}::text`
    : sql<boolean>`surviving.entity_id = ${entityIdRef}`

  return tokens.where(sql<boolean>`not exists (
    select 1 from entity_indexes as surviving
    where surviving.entity_type = ${entityType}
      and ${entityIdMatch}
      and surviving.tenant_id is not distinct from ${tenantIdRef}
      and surviving.organization_id is not distinct from ${organizationIdRef}
  )`)
}

async function purgeOrphanTokensFromTable(
  db: Kysely<any>,
  targetTable: 'search_tokens' | 'search_tokens_v2',
  isCompact: boolean,
  options: PurgeOrphansOptions,
): Promise<void> {
  const { entityType } = options
  let entityTypeValue: string | number = entityType
  if (isCompact) {
    const entityTypeId = await lookupSearchTokenEntityTypeId(db, entityType, { bypassNegativeCache: true })
    if (entityTypeId === null) return
    entityTypeValue = entityTypeId
  }

  if (!isCompact) {
    await applyPurgeOrphanPredicates(
      db.deleteFrom(targetTable as any),
      targetTable,
      entityTypeValue,
      isCompact,
      options,
    ).execute()
    return
  }

  const entityTypeId = entityTypeValue as number
  let cursorId: string | null = null
  while (true) {
    let idQuery = applyPurgeOrphanPredicates(
      db.selectFrom(targetTable as any).select('entity_id' as any).distinct(),
      targetTable,
      entityTypeId,
      true,
      options,
    )
    if (cursorId !== null) {
      idQuery = idQuery.where('entity_id' as any, '>', cursorId)
    }
    const idRows = await idQuery
      .orderBy('entity_id' as any, 'asc')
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
        await acquireSearchTokenShadowLocks(trx, options.entityType, candidateIds)
        await applyPurgeOrphanPredicates(
          trx.deleteFrom(targetTable as any),
          targetTable,
          entityTypeId,
          true,
          options,
        )
          .where('entity_id' as any, 'in', candidateIds)
          .execute()
      })
    }

    if (idRows.length < SHADOW_DELETE_LOCK_BATCH_SIZE) break
  }
}

export async function purgeOrphans(
  db: Kysely<any>,
  options: PurgeOrphansOptions,
): Promise<void> {
  const { entityType, tenantId, partitionIndex, partitionCount, startedAt } = options

  let q = db.deleteFrom('entity_indexes' as any).where('entity_type' as any, '=', entityType)
  if (tenantId !== undefined) {
    q = q.where(sql<boolean>`tenant_id is not distinct from ${tenantId ?? null}`)
  }
  if (options.organizationId !== undefined) {
    q = q.where(sql<boolean>`organization_id is not distinct from ${options.organizationId ?? null}`)
  }
  if (partitionIndex != null && partitionCount != null) {
    q = q.where(sql<boolean>`mod(abs(hashtext(entity_id::text)::bigint), ${partitionCount}) = ${partitionIndex}`)
  }
  q = q.where('updated_at' as any, '<', startedAt as any)
  if (options.excludeRecordIds?.length) {
    q = q.where('entity_id' as any, 'not in', options.excludeRecordIds)
  }
  await q.execute()

  try {
    if (!(await searchTokensTableExists(db))) return
    await withSearchTokenStorageModeRetry(db, async (mode: SearchTokenStorageMode) => {
      if (mode === 'compact_v2') {
        await purgeOrphanTokensFromTable(db, 'search_tokens', true, options)
        return
      }
      await purgeOrphanTokensFromTable(db, 'search_tokens', false, options)
      if (mode === 'legacy_v1_with_shadow') {
        await purgeOrphanTokensFromTable(db, 'search_tokens_v2', true, options)
      }
    })
  } catch (searchTokenError) {
    await recordIndexerError(
      { db },
      {
        source: 'fulltext',
        handler: 'query_index:purge-orphans',
        error: searchTokenError,
        entityType,
        tenantId: tenantId ?? null,
        organizationId: options.organizationId ?? null,
      },
    ).catch(() => undefined)
  }
}

type RetireScopedCatalogueRowsOptions = {
  entityType: string
  partitionIndex: number | null
  partitionCount: number | null
  /** Records this run failed to write keep their old rows, as in `purgeOrphans`. */
  excludeRecordIds?: string[]
}

export type CatalogueRetirementDatabase = {
  entity_indexes: { entity_type: string; entity_id: string; tenant_id: string | null; organization_id: string | null }
  search_tokens: { entity_type: string | number; entity_id: string; tenant_id: string | null; organization_id: string | null }
  search_tokens_v2?: { entity_type: number; entity_id: string; tenant_id: string | null; organization_id: string | null }
}

function applyRetireScopedPredicates<Q extends { where: (...args: any[]) => Q }>(
  query: Q,
  targetTable: 'search_tokens' | 'search_tokens_v2',
  entityTypeValue: string | number,
  isCompact: boolean,
  options: RetireScopedCatalogueRowsOptions,
): Q {
  const { entityType, partitionIndex, partitionCount } = options
  const scoped = sql<boolean>`(tenant_id is not null or organization_id is not null)`
  const inPartition = partitionIndex != null && partitionCount != null
    ? sql<boolean>`mod(abs(hashtext(entity_id::text)::bigint), ${partitionCount}) = ${partitionIndex}`
    : null

  let tokens = query.where('entity_type' as any, '=', entityTypeValue).where(scoped)
  if (inPartition) tokens = tokens.where(inPartition)
  if (options.excludeRecordIds?.length) {
    const excludeIds = isCompact
      ? options.excludeRecordIds.filter((id) => isSearchTokenUuid(id))
      : options.excludeRecordIds
    if (excludeIds.length) {
      tokens = tokens.where('entity_id' as any, 'not in', excludeIds)
    }
  }
  const entityIdRef = sql.ref(`${targetTable}.entity_id`)
  const tenantIdRef = sql.ref(`${targetTable}.tenant_id`)
  const organizationIdRef = sql.ref(`${targetTable}.organization_id`)
  const entityIdMatch = isCompact
    ? sql<boolean>`surviving.entity_id = ${entityIdRef}::text`
    : sql<boolean>`surviving.entity_id = ${entityIdRef}`

  return tokens.where(sql<boolean>`not exists (
    select 1 from entity_indexes as surviving
    where surviving.entity_type = ${entityType}
      and ${entityIdMatch}
      and surviving.tenant_id is not distinct from ${tenantIdRef}
      and surviving.organization_id is not distinct from ${organizationIdRef}
  )`)
}

async function retireScopedTokensFromTable(
  db: Kysely<any>,
  targetTable: 'search_tokens' | 'search_tokens_v2',
  isCompact: boolean,
  options: RetireScopedCatalogueRowsOptions,
): Promise<void> {
  const { entityType } = options
  let entityTypeValue: string | number = entityType
  if (isCompact) {
    const entityTypeId = await lookupSearchTokenEntityTypeId(db, entityType, { bypassNegativeCache: true })
    if (entityTypeId === null) return
    entityTypeValue = entityTypeId
  }

  if (!isCompact) {
    await applyRetireScopedPredicates(
      db.deleteFrom(targetTable as any),
      targetTable,
      entityTypeValue,
      isCompact,
      options,
    ).execute()
    return
  }

  const entityTypeId = entityTypeValue as number
  let cursorId: string | null = null
  while (true) {
    let idQuery = applyRetireScopedPredicates(
      db.selectFrom(targetTable as any).select('entity_id' as any).distinct(),
      targetTable,
      entityTypeId,
      true,
      options,
    )
    if (cursorId !== null) {
      idQuery = idQuery.where('entity_id' as any, '>', cursorId)
    }
    const idRows = await idQuery
      .orderBy('entity_id' as any, 'asc')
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
        await acquireSearchTokenShadowLocks(trx, options.entityType, candidateIds)
        await applyRetireScopedPredicates(
          trx.deleteFrom(targetTable as any),
          targetTable,
          entityTypeId,
          true,
          options,
        )
          .where('entity_id' as any, 'in', candidateIds)
          .execute()
      })
    }

    if (idRows.length < SHADOW_DELETE_LOCK_BATCH_SIZE) break
  }
}

export async function retireScopedCatalogueRows(
  db: Kysely<CatalogueRetirementDatabase>,
  options: RetireScopedCatalogueRowsOptions,
): Promise<void> {
  const { entityType, partitionIndex, partitionCount } = options
  const scoped = sql<boolean>`(tenant_id is not null or organization_id is not null)`
  const inPartition = partitionIndex != null && partitionCount != null
    ? sql<boolean>`mod(abs(hashtext(entity_id::text)::bigint), ${partitionCount}) = ${partitionIndex}`
    : null

  let projections = db.deleteFrom('entity_indexes').where('entity_type', '=', entityType).where(scoped)
  if (inPartition) projections = projections.where(inPartition)
  if (options.excludeRecordIds?.length) {
    projections = projections.where('entity_id', 'not in', options.excludeRecordIds)
  }
  await projections.execute()

  try {
    if (!(await searchTokensTableExists(db as Kysely<any>))) return
    await withSearchTokenStorageModeRetry(db as Kysely<any>, async (mode: SearchTokenStorageMode) => {
      if (mode === 'compact_v2') {
        await retireScopedTokensFromTable(db as Kysely<any>, 'search_tokens', true, options)
        return
      }
      await retireScopedTokensFromTable(db as Kysely<any>, 'search_tokens', false, options)
      if (mode === 'legacy_v1_with_shadow') {
        await retireScopedTokensFromTable(db as Kysely<any>, 'search_tokens_v2', true, options)
      }
    })
  } catch (searchTokenError) {
    await recordIndexerError(
      { db },
      {
        source: 'fulltext',
        handler: 'query_index:retire-scoped-catalogue-rows',
        error: searchTokenError,
        entityType,
        tenantId: null,
        organizationId: null,
      },
    ).catch(() => undefined)
  }
}
