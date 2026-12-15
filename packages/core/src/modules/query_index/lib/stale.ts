import { type Kysely, sql } from 'kysely'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import {
  getActiveSearchTokenProvider,
  type SearchTokenDbExecutor,
  type SearchTokenLogicalProjection,
} from '@open-mercato/shared/lib/search/tokenProvider'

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

function buildSurvivingProjectionAntiJoin(
  entityType: string,
  projection: SearchTokenLogicalProjection,
) {
  const entityIdRef = sql.ref(projection.recordIdRef)
  const tenantIdRef = sql.ref(projection.tenantIdRef)
  const organizationIdRef = sql.ref(projection.organizationIdRef)
  const entityIdMatch = projection.recordIdIsUuid
    ? sql<boolean>`surviving.entity_id = ${entityIdRef}::text`
    : sql<boolean>`surviving.entity_id = ${entityIdRef}`

  return sql<boolean>`not exists (
    select 1 from entity_indexes as surviving
    where surviving.entity_type = ${entityType}
      and ${entityIdMatch}
      and surviving.tenant_id is not distinct from ${tenantIdRef}
      and surviving.organization_id is not distinct from ${organizationIdRef}
  )`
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
    await getActiveSearchTokenProvider().purgeOrphans(db as SearchTokenDbExecutor, {
      entityType,
      tenantId,
      organizationId: options.organizationId,
      partitionIndex,
      partitionCount,
      startedAt,
      excludeRecordIds: options.excludeRecordIds,
      buildSurvivingProjectionPredicate: (projection) =>
        buildSurvivingProjectionAntiJoin(entityType, projection),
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
    await getActiveSearchTokenProvider().retireScopedCatalogue(db as unknown as SearchTokenDbExecutor, {
      entityType,
      partitionIndex,
      partitionCount,
      excludeRecordIds: options.excludeRecordIds,
      buildSurvivingProjectionPredicate: (projection) =>
        buildSurvivingProjectionAntiJoin(entityType, projection),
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
