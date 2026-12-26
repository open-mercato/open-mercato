import { isDatabaseRuntimeEnabled, currentDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { isReservedSystemEntityType } from '@open-mercato/shared/lib/entities/system-entities'
import { runQueryIndexTenantContinuation } from './reindex-scopes'
import type { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, sql } from 'kysely'
import { DIRECTORY_ORGANIZATION_ENTITY_TYPE, resolveQueryIndexSourceTableMetadata, resolveQueryIndexSourceMetadata } from './subscriber-scope'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { encryptIndexDocForStorage } from '@open-mercato/shared/lib/encryption/indexDoc'
import { decryptIndexDocForTokens } from './decrypt-for-tokens'
import type { DecryptStatus } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  upsertIndexBatch,
  assertIndexBatchWritesLanded,
  createEmptyUpsertIndexBatchResult,
  mergeUpsertIndexBatchResults,
  QueryIndexBatchWriteError,
  type AnyRow,
} from './batch'
import { createSearchTokenGateQueryEngine } from './search-entity-policy'
import {
  refreshCoverageSnapshot,
  writeCoverageCounts,
  applyCoverageAdjustments,
  deleteScopedCoverageForEntity,
} from './coverage'
import { prepareJob, updateJobProgress, finalizeJob, type JobScope } from './jobs'
import { purgeOrphans, retireScopedCatalogueRows } from './stale'
import { customerProfileParentActive, isCustomerProfileEntityType } from './document'
import type { VectorIndexService } from '@open-mercato/search/vector'
import { isSearchDebugEnabled, resolveCiphertextGuard } from './search-tokens'
import { isTenantGlobalEntityType } from './tenant-global'
import { isQueryIndexExcludedEntityType } from './excluded-entity-types'
import { skipExcludedQueryIndexEntity } from './entity-exclusions'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('query_index').child({ component: 'reindexer' })

export type ReindexJobOptions = {
  entityType: string
  tenantId?: string | null
  organizationId?: string | null
  force?: boolean
  batchSize?: number
  emitVectorizeEvents?: boolean
  skipVectorOrphanPrune?: boolean
  eventBus?: {
    emitEvent(event: string, payload: any, options?: any): Promise<void>
  }
  partitionCount?: number
  partitionIndex?: number
  resetCoverage?: boolean
  onProgress?: (info: { processed: number; total: number; chunkSize: number }) => void
  vectorService?: VectorIndexService | null
}

/**
 * Why a sweep did no work, when it did none on purpose.
 *
 * A refused run is otherwise byte-identical to a successful sweep that found zero rows,
 * and the surfaces an operator reads - `indexer_status_logs`, the indexer status page,
 * the CLI's `0 / 0 (0.00%)` - report the second. The allowlist's safety argument is that
 * a missing `registerTenantGlobalEntityTypes()` declaration "shows up in the log", so the
 * log the product surfaces has to be able to say it.
 */
export type ReindexRefusalReason =
  /** The source table has no `tenant_id` column and the type is not a declared catalogue. */
  | 'no-tenant-column'
  /** `information_schema` could not be read, so no column could be proven to exist. */
  | 'column-probe-failed'
  /**
   * The type IS declared tenant-global, but its table carries `organization_id` while
   * lacking `tenant_id`. A global projection means both scope columns absent - the same
   * definition `loadQueryIndexRowScope()` uses - so the declaration cannot be honoured.
   */
  | 'declared-global-but-org-scoped'
  /** The entity type is declared with `registerQueryIndexExcludedEntityTypes()` and is never projected. */
  | 'excluded-entity-type'
  | 'configured-entity-exclusion'

export type ReindexJobResult = {
  processed: number
  total: number
  tenantScopes: Array<string | null>
  scopes: Array<{ tenantId: string | null; organizationId: string | null }>
  /** Absent on a sweep that ran. Present, with the reason, on one that deliberately did not. */
  refused?: ReindexRefusalReason
}

export const DEFAULT_REINDEX_PARTITIONS = 5
const DEFAULT_BATCH_SIZE = 500
/**
 * Above this many failed records the purge exclusion list stops being a sane query, so
 * the purge is skipped entirely instead. Failing closed keeps stale rows; the alternative
 * deletes index entries the run failed to rebuild.
 */
const MAX_PURGE_EXCLUSIONS = 1000
const COVERAGE_REFRESH_THROTTLE_MS = 5 * 60 * 1000
const lastCoverageReset = new Map<string, number>()

const REINDEX_DECRYPT_DEBUG_KEYS = ['display_name', 'first_name', 'last_name', 'brand_name', 'legal_name', 'primary_email', 'primary_phone'] as const

export type ReindexDecryptDebugPayload = {
  entityType: string
  tenantId: string | null
  organizationId: string | null
  keys: string[]
}

export function buildReindexDecryptDebugPayload(
  entityType: string,
  doc: Record<string, unknown>,
  scope: { organizationId: string | null; tenantId: string | null },
): ReindexDecryptDebugPayload {
  const presentKeys: string[] = []
  for (const key of REINDEX_DECRYPT_DEBUG_KEYS) {
    const value = doc[key]
    if (key in doc && value != null && value !== '') presentKeys.push(key)
  }
  return {
    entityType,
    tenantId: scope.tenantId ?? null,
    organizationId: scope.organizationId ?? null,
    keys: presentKeys,
  }
}

async function cleanupLegacyJobScopes(
  db: Kysely<any>,
  options: {
    entityType: string
    organizationId: string | null
    tenantId: string | null
    activePartitionCount: number | null
  },
): Promise<void> {
  await db
    .deleteFrom('entity_index_jobs' as any)
    .where('entity_type' as any, '=', options.entityType)
    .where(sql<boolean>`organization_id is not distinct from ${options.organizationId}`)
    .where(sql<boolean>`tenant_id is not distinct from ${options.tenantId}`)
    .where(sql<boolean>`partition_count is distinct from ${options.activePartitionCount}`)
    .execute()
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

/**
 * Returns `null` - never an empty set - when the probe itself fails.
 *
 * An empty set is indistinguishable from "this table has no columns we care about", so a
 * transient failure (an aborted transaction on the same connection, a statement timeout, a
 * blip during a partition-parallel sweep) would make every entity type look tenant-less and
 * refuse every tenant-scoped reindex, reported as a successful zero-row run. Failing closed
 * is right; failing closed silently and globally is the hardest state to diagnose.
 */
async function getColumnSet(db: Kysely<any>, tableName: string, schema?: string): Promise<Set<string> | null> {
  try {
    const rows = await db
      .selectFrom('information_schema.columns' as any)
      .select(['column_name' as any])
      .where(schema ? sql<boolean>`table_schema = ${schema}` : sql<boolean>`table_schema = current_schema()`)
      .where('table_name' as any, '=', tableName)
      .execute() as Array<{ column_name: string }>
    return new Set(rows.map((row) => String(row.column_name).toLowerCase()))
  } catch (error) {
    logger.warn('Failed to read information_schema.columns for a reindex target', {
      table: tableName,
      error: error instanceof Error ? error.message : String(error),
    })
    reportColumnProbeFailure(error, tableName)
    return null
  }
}

/**
 * The probe's caller refuses the sweep whatever happens here, so a telemetry backend that
 * throws must not turn that refusal into a failed job.
 */
function reportColumnProbeFailure(error: unknown, tableName: string): void {
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'query_index',
      code: 'query_index.column_probe_failed',
      attributes: { table: tableName },
    })
  } catch (telemetryError) {
    logger.warn('Failed to report a column probe failure', {
      table: tableName,
      error: telemetryError instanceof Error ? telemetryError.message : String(telemetryError),
    })
  }
}

type ReindexSourceMetadata = ReturnType<typeof resolveQueryIndexSourceTableMetadata>

function writesGlobalReindexProjection(
  entityType: string,
  columns: Set<string>,
  source: ReindexSourceMetadata,
): boolean {
  return columns.has('id')
    && !columns.has('tenant_id')
    && !columns.has('organization_id')
    && !source?.tenantColumn
    && !source?.organizationColumn
    && isTenantGlobalEntityType(entityType)
}

function resolveTenantlessRefusal(
  entityType: string,
  columns: Set<string>,
  source: ReindexSourceMetadata,
): Exclude<ReindexRefusalReason, 'column-probe-failed'> | null {
  if (columns.has('tenant_id')) return null
  if (writesGlobalReindexProjection(entityType, columns, source)) return null
  return isTenantGlobalEntityType(entityType) ? 'declared-global-but-org-scoped' : 'no-tenant-column'
}

/**
 * Answers, without logging, whether a tenant-scoped sweep of `entityType` would be refused
 * because its source table has no `tenant_id` column and the type is not a declared
 * tenant-global catalogue. Callers that enumerate every registered entity type for one
 * tenant (e.g. `mercato query_index reindex --tenant <id>` during `mercato init`) use it to
 * leave such types out up front, so the guard inside `reindexEntity()` keeps warning only
 * for callers that genuinely aimed a tenant-scoped sweep at a tenant-less table.
 *
 * Deliberately narrow: an unregistered type, a failed column probe, or a tenant-global
 * declaration that cannot be honoured all return `false`, so those still reach the guard
 * and surface their own diagnostics.
 */
export async function isTenantlessReindexTarget(
  em: EntityManager,
  entityType: string,
): Promise<boolean> {
  if (!entityType) return false
  const source = resolveQueryIndexSourceTableMetadata(em, entityType)
  if (!source?.table) return false
  const db = em.getKysely<Record<string, Record<string, unknown>>>()
  const columns = await getColumnSet(db, source.tableName ?? source.table, source.schema)
  if (columns === null) return false
  return resolveTenantlessRefusal(entityType, columns, source) === 'no-tenant-column'
}

export async function reindexEntity(
  em: EntityManager,
  options: ReindexJobOptions,
): Promise<ReindexJobResult> {
  const entityType = String(options?.entityType || '')
  if (!entityType) {
    return {
      processed: 0,
      total: 0,
      tenantScopes: [],
      scopes: [],
    }
  }
  const tenantIdInput = options?.tenantId
  const tenantId = tenantIdInput === 'undefined' ? undefined : tenantIdInput
  const organizationIdInput = options?.organizationId
  const organizationId = organizationIdInput === 'undefined' ? undefined : organizationIdInput
  const force = options?.force === true
  const batchSize = Number.isFinite(options?.batchSize) && options!.batchSize! > 0
    ? Math.max(1, Math.trunc(options!.batchSize!))
    : DEFAULT_BATCH_SIZE
  const emitVectorize = options?.emitVectorizeEvents === true
  const eventBus = options?.eventBus
  const vectorService = options?.vectorService ?? null
  const partitionCountRaw = Number.isFinite(options?.partitionCount)
    ? Math.max(1, Math.trunc(options!.partitionCount!))
    : 1
  const usingPartitions = partitionCountRaw > 1
  const partitionIndexRaw = Number.isFinite(options?.partitionIndex)
    ? Math.max(0, Math.trunc(options!.partitionIndex!))
    : 0
  const partitionIndex = usingPartitions
    ? Math.min(partitionIndexRaw, partitionCountRaw - 1)
    : null
  const resetCoverage = options?.resetCoverage ?? (!usingPartitions || partitionIndex === 0)
  if (isQueryIndexExcludedEntityType(entityType)) {
    return { processed: 0, total: 0, tenantScopes: [], scopes: [], refused: 'excluded-entity-type' }
  }

  if (skipExcludedQueryIndexEntity(entityType)) {
    return { processed: 0, total: 0, tenantScopes: [], scopes: [], refused: 'configured-entity-exclusion' }
  }

  const db = (em as any).getKysely() as Kysely<any>
  // Resolve the source table strictly via registered MikroORM metadata. We must
  // never fall back to a pluralized guess derived from the caller-supplied id
  // here: doing so would let a principal with `query_index.reindex` point the
  // reindexer at arbitrary tables (e.g. `auth_users`, `users`) and read their
  // rows into the index, bypassing tenant scoping and entity-level encryption.
  const source = isDatabaseRuntimeEnabled() ? resolveQueryIndexSourceMetadata(em, entityType) : resolveQueryIndexSourceTableMetadata(em, entityType)
  const table = source?.table
  if (!table || isReservedSystemEntityType(entityType) || table === 'search_tokens') {
    if (!table) {
      logger.warn('Refusing to reindex unregistered entity type', {
        entityType,
      })
    }
    return {
      processed: 0,
      total: 0,
      tenantScopes: [],
      scopes: [],
    }
  }
  const columns = await getColumnSet(db, source?.tableName ?? table, source?.schema)
  // A probe failure proves nothing about the table, so it cannot be read as "no tenant
  // column". Refuse with its own reason rather than letting a database blip masquerade as
  // a permanent classification - and refuse rather than proceed, because proceeding would
  // drop the tenant predicate and stamp the caller's tenant, which is the defect this guard
  // exists for.
  if (columns === null) {
    logger.warn("Refusing reindex: could not read the source table's columns", {
      entityType,
      table,
      tenantId,
    })
    return { processed: 0, total: 0, tenantScopes: [], scopes: [], refused: 'column-probe-failed' }
  }
  if (!columns.has('id')) {
    logger.debug('Skipping query index reindex for table without single `id` column', {
      entityType,
      table,
    })
    return { processed: 0, total: 0, tenantScopes: [], scopes: [] }
  }
  const hasOrgCol = columns.has('organization_id')
  const hasTenantCol = columns.has('tenant_id')
  const hasDeletedCol = columns.has('deleted_at')

  if (isDatabaseRuntimeEnabled() && tenantId == null && hasTenantCol) {
    if (currentDatabaseExecutionContext()?.kind !== 'maintenance') {
      throw new Error('[internal] Global reindex requires a classified maintenance context')
    }
    let tenantQuery = db.selectFrom(table).select('tenant_id').distinct().where('tenant_id', 'is not', null)
    if (hasOrgCol && organizationId != null) tenantQuery = tenantQuery.where('organization_id', '=', organizationId)
    const tenantRows = await tenantQuery.execute() as Array<{ tenant_id: unknown }>
    const aggregate: ReindexJobResult = { processed: 0, total: 0, tenantScopes: [], scopes: [] }
    for (const row of tenantRows) {
      const result = await runQueryIndexTenantContinuation(row.tenant_id, organizationId, async (container, scopedTenantId) => {
        let scopedVectorService: VectorIndexService | null = null
        try { scopedVectorService = container.resolve<VectorIndexService>('vectorIndexService') } catch { scopedVectorService = null }
        return reindexEntity(container.resolve<EntityManager>('em'), {
          ...options, tenantId: scopedTenantId, eventBus: container.resolve('eventBus'), vectorService: scopedVectorService,
        })
      })
      if (result === null) {
        logger.warn('Skipping global reindex for an unavailable tenant binding', { entityType, tenantId: row.tenant_id, organizationId })
        continue
      }
      aggregate.processed += result.processed
      aggregate.total += result.total
      aggregate.tenantScopes.push(...result.tenantScopes)
      aggregate.scopes.push(...result.scopes)
    }
    return aggregate
  }

  // `applyBaseWhere()` below can only apply the tenant predicate when the source
  // table HAS a `tenant_id` column; when it does not, it silently drops the
  // predicate the caller asked for. `scopeOverrides.tenantId` further down then
  // stamps every swept row with the caller's tenant anyway. A tenant-scoped
  // reindex of a tenant-less table therefore does two wrong things at once: it
  // reads every tenant's rows, and it files them under whichever tenant happened
  // to run it. Nothing downstream corrects that, because both readers ask for an
  // exact tenant match with no NULL branch, so the rows become searchable and
  // readable as that tenant's own.
  //
  // The condition is derived, not enumerated: it is exactly the set of inputs
  // where a predicate is dropped AND an override is stamped. A `tenantId` of
  // `undefined` or `null` sets no override, so those rows land under
  // `tenant_id = NULL` — invisible to both readers, but filed under nobody — and
  // are deliberately left alone here.
  //
  // Indexing every tenant-less table under NULL was considered as the general fix
  // and rejected: an unqualified NULL branch in the readers overloads a value that
  // also means "written by an unscoped reindex", so every mis-scoped row would
  // become globally visible — fail-open, in a fix whose whole value is failing
  // closed. `isTenantGlobalEntityType` is the narrow allowlist for the catalogue
  // case instead; see its comment in ./tenant-global. The readers widen for exactly
  // that declared set and for nothing else, and the projection of a declared type is
  // written under the null tenant just below.
  // A declared platform-wide catalogue has one row per record for every tenant to
  // share, so its projection belongs to no tenant and no organization in particular and
  // is written under `tenant_id = NULL, organization_id = NULL`. That is already where
  // the incremental path files these rows: `resolveQueryIndexRecordScope()` resolves a
  // source table with NEITHER scope column to `kind: 'global'` and requires an explicitly
  // null tenant AND organization. Before this, the sweep disagreed with it and stamped the
  // caller's scope, and since `entity_indexes` is unique on
  // (entity_type, entity_id, organization_id_coalesced) the last caller to reindex simply
  // took the catalogue from the previous one. Both readers in `@open-mercato/search` now
  // carry the matching NULL branch for declared types.
  //
  // The condition matches `loadQueryIndexRowScope()`'s definition of global exactly -
  // NEITHER column, not just no tenant column. Keying on the tenant column alone would let
  // a third-party declaration of a table that HAS `organization_id` take the global branch
  // for a record the event path never classifies as global, so the two writers would
  // disagree again on a different axis.
  //
  // Only the PROJECTION scope moves. `jobScope` keeps the caller's tenant and organization:
  // it records who ran the sweep, so two tenants reindexing the catalogue remain two jobs
  // rather than one that blocks the other behind the active-job guard.
  const writesGlobalProjection = writesGlobalReindexProjection(entityType, columns, source)
  const projectionTenantId = writesGlobalProjection ? null : tenantId
  const projectionOrganizationId = writesGlobalProjection ? null : organizationId
  // Vector work keeps the caller's scope even where the projection moves. Its consumers -
  // the `query_index.vectorize_one` and `query_index.vectorize_purge` subscribers and
  // `removeOrphans` - need a real tenant, and nothing defines a shared vector across
  // dispatch, storage and reads, so a declared catalogue's vectors stay filed per tenant
  // exactly as they were before its projection moved to the null scope.
  const vectorTenantId = writesGlobalProjection ? tenantId : projectionTenantId
  const vectorOrganizationId = writesGlobalProjection ? organizationId : projectionOrganizationId

  // Refuse anything tenant-less that is not writing a global projection. That is the
  // no-tenant-column case, and also a declaration this module cannot honour: a declared
  // type whose table carries `organization_id` but no `tenant_id`. Letting the second
  // through would silently drop the tenant predicate and stamp the caller's tenant - the
  // exact defect the guard exists for - while the author believes the declaration took
  // effect. Fail closed and name it, in the spirit of the allowlist itself.
  const tenantlessRefusal = tenantId != null || isDatabaseRuntimeEnabled() ? resolveTenantlessRefusal(entityType, columns, source) : null
  if (tenantlessRefusal) {
    logger.warn(
      tenantlessRefusal === 'declared-global-but-org-scoped'
        ? 'Refusing tenant-scoped reindex: entity type is declared tenant-global but its table has an organization_id column'
        : 'Refusing tenant-scoped reindex of a table with no tenant_id column',
      { entityType, table, tenantId },
    )
    return {
      processed: 0,
      total: 0,
      tenantScopes: [],
      scopes: [],
      refused: tenantlessRefusal,
    }
  }

  const jobScope: JobScope = {
    entityType,
    organizationId: organizationId ?? null,
    tenantId: tenantId ?? null,
    partitionIndex,
    partitionCount: usingPartitions ? partitionCountRaw : null,
  }

  if (!force) {
    const activeJob = await db
      .selectFrom('entity_index_jobs' as any)
      .select(['id' as any])
      .where('entity_type' as any, '=', entityType)
      .where('finished_at' as any, 'is', null as any)
      .where(sql<boolean>`organization_id is not distinct from ${null}`)
      .where(sql<boolean>`tenant_id is not distinct from ${tenantId ?? null}`)
      .where(sql<boolean>`partition_index is not distinct from ${partitionIndex}`)
      .where(sql<boolean>`partition_count is not distinct from ${usingPartitions ? partitionCountRaw : null}`)
      .executeTakeFirst()
    if (activeJob) {
      return {
        processed: 0,
        total: 0,
        tenantScopes: [],
        scopes: [],
      }
    }
  }

  if (resetCoverage) {
    await cleanupLegacyJobScopes(db, {
      entityType,
      organizationId: jobScope.organizationId ?? null,
      tenantId: jobScope.tenantId ?? null,
      activePartitionCount: jobScope.partitionCount ?? null,
    })
  }

  const scopeKey = (tenantValue: string | null, orgValue: string | null) => `${tenantValue ?? '__null__'}|${orgValue ?? '__null__'}`

  const applyBaseWhere = <QB extends { where: (...args: any[]) => QB }>(q: QB): QB => {
    let chain = q
    if (hasDeletedCol) chain = chain.where('b.deleted_at' as any, 'is', null as any)
    if (isCustomerProfileEntityType(entityType)) chain = chain.where(customerProfileParentActive('b'))
    if (tenantId !== undefined && hasTenantCol) {
      chain = tenantId === null
        ? chain.where('b.tenant_id' as any, 'is', null as any)
        : chain.where('b.tenant_id' as any, '=', tenantId)
    }
    if (organizationId !== undefined && hasOrgCol) {
      chain = organizationId === null
        ? chain.where('b.organization_id' as any, 'is', null as any)
        : chain.where('b.organization_id' as any, '=', organizationId)
    }
    if (usingPartitions && partitionIndex !== null) {
      chain = chain.where(sql<boolean>`mod(abs(hashtext(b.id::text)), ${partitionCountRaw}) = ${partitionIndex}`)
    }
    return chain
  }

  type ScopeStats = { tenantId: string | null; organizationId: string | null; count: number }
  const baseCounts = new Map<string, ScopeStats>()
  const registerBaseCount = (tenantValue: string | null, orgValue: string | null, count: number) => {
    const key = scopeKey(tenantValue, orgValue)
    baseCounts.set(key, { tenantId: tenantValue, organizationId: orgValue, count })
  }

  const groupByTenant = hasTenantCol && tenantId === undefined
  const groupByOrg = hasOrgCol && organizationId === undefined

  if (groupByTenant || groupByOrg) {
    let groupQuery = applyBaseWhere(
      db.selectFrom(`${table} as b` as any).select(sql<number>`count(*)`.as('count')),
    )
    if (groupByTenant) {
      groupQuery = groupQuery.select('b.tenant_id as tenant_id' as any).groupBy('b.tenant_id' as any)
    }
    if (groupByOrg) {
      groupQuery = groupQuery.select('b.organization_id as organization_id' as any).groupBy('b.organization_id' as any)
    }
    const rows = await groupQuery.execute() as Array<Record<string, unknown>>
    for (const row of rows) {
      const bucketTenant = groupByTenant
        ? ((row as any)?.tenant_id ?? null)
        : (projectionTenantId === undefined ? null : projectionTenantId ?? null)
      const bucketOrg = groupByOrg
        ? ((row as any)?.organization_id ?? null)
        : (projectionOrganizationId === undefined ? null : projectionOrganizationId ?? null)
      registerBaseCount(bucketTenant, bucketOrg, toNumber((row as any)?.count))
    }
  } else {
    const row = await applyBaseWhere(
      db.selectFrom(`${table} as b` as any).select(sql<number>`count(*)`.as('count')),
    ).executeTakeFirst() as { count: unknown } | undefined
    const bucketTenant = projectionTenantId === undefined ? null : projectionTenantId ?? null
    const bucketOrg = projectionOrganizationId === undefined ? null : projectionOrganizationId ?? null
    registerBaseCount(bucketTenant, bucketOrg, toNumber(row?.count))
  }

  const total = Array.from(baseCounts.values()).reduce((acc, value) => acc + (Number.isFinite(value.count) ? value.count : 0), 0)
  await prepareJob(db, jobScope, 'reindexing', { totalCount: total })
  const jobRow = await db
    .selectFrom('entity_index_jobs' as any)
    .select(['started_at' as any])
    .where('entity_type' as any, '=', entityType)
    .where('organization_id' as any, 'is', null as any)
    .where(sql<boolean>`tenant_id is not distinct from ${tenantId ?? null}`)
    .where(sql<boolean>`partition_index is not distinct from ${partitionIndex}`)
    .where(sql<boolean>`partition_count is not distinct from ${usingPartitions ? partitionCountRaw : null}`)
    .orderBy('started_at' as any, 'desc')
    .executeTakeFirst() as { started_at: Date | string } | undefined
  const jobStartedAt = jobRow?.started_at ? new Date(jobRow.started_at) : new Date()
  const deriveOrg = entityType === DIRECTORY_ORGANIZATION_ENTITY_TYPE
    ? (row: AnyRow) => String(row.id)
    : undefined

  const scopeOverrides: { tenantId?: string; orgId?: string } = {}
  if (projectionTenantId !== undefined && projectionTenantId !== null) {
    scopeOverrides.tenantId = String(projectionTenantId)
  }
  if (projectionOrganizationId !== undefined && projectionOrganizationId !== null) {
    scopeOverrides.orgId = String(projectionOrganizationId)
  }

  const scopeEntries = Array.from(baseCounts.values()).map((entry) => ({
    tenantId: entry.tenantId,
    organizationId: entry.organizationId,
  }))
  const tenantScopes = Array.from(
    new Set(scopeEntries.map((entry) => entry.tenantId ?? null)),
  )

  let processed = 0
  let lastId: string | null = null
  let jobFailed = false
  const writeTotals = createEmptyUpsertIndexBatchResult()

  // A forced rebuild deletes no index row before rewriting it. The `purgeOrphans` sweep after
  // the write loop already removes every row of this slice that the run did not rewrite, and
  // keeps the ones whose record failed to write. Deleting up front would lose those for good:
  // under the `reject` policy a record whose tenant key is unavailable is never rewritten (D37).

  // The vector purge is scope-wide and cannot be partitioned — the queued job deletes every
  // vector for the scope. Emitting it from one partition while siblings are already queueing
  // per-record vectorize jobs is the same race the row purge just had, so a partitioned run
  // leaves it to the caller that owns the fan-out (`api/reindex.ts` queues it once, before
  // dispatching any partition).
  if (force && resetCoverage && !usingPartitions && emitVectorize && eventBus) {
    if (vectorTenantId !== undefined) {
      const payload: Record<string, unknown> = {
        entityType,
        tenantId: vectorTenantId ?? null,
      }
      if (vectorOrganizationId !== undefined) payload.organizationId = vectorOrganizationId ?? null
      try {
        await eventBus.emitEvent('query_index.vectorize_purge', payload)
      } catch (err) {
        logger.warn('Failed to queue vector purge before force reindex', {
          entityType,
          tenantId: tenantId ?? null,
          organizationId: organizationId ?? null,
          error: err instanceof Error ? err.message : err,
        })
      }
    } else {
      logger.warn('Skipping vector purge for force reindex without tenant scope', {
        entityType,
      })
    }
  }

  if (resetCoverage) {
    // Only meaningful for an unpartitioned run: `baseCounts` holds this partition's slice,
    // so writing it as the scope's base count under-reports by the partition factor, and
    // zeroing indexed_count scope-wide discards deltas siblings have already applied. The
    // authoritative `refreshCoverageSnapshot` at the end of every partition owns the counts
    // for partitioned runs.
    const nowTs = Date.now()
    for (const scope of usingPartitions ? [] : baseCounts.values()) {
      const key = `${entityType}|${scopeKey(scope.tenantId, scope.organizationId)}`
      const last = lastCoverageReset.get(key) ?? 0
      if (force || nowTs - last >= COVERAGE_REFRESH_THROTTLE_MS) {
        await writeCoverageCounts(em, {
          entityType,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          withDeleted: false,
        }, {
          baseCount: scope.count,
          indexedCount: 0,
          vectorCount: emitVectorize ? 0 : undefined,
        })
        lastCoverageReset.set(key, nowTs)
      }
    }
  }

  try {
    await options?.onProgress?.({ processed, total, chunkSize: 0 })
    while (true) {
      let query = applyBaseWhere(
        db
          .selectFrom(`${table} as b` as any)
          .selectAll('b' as any)
          .orderBy('b.id' as any, 'asc')
          .limit(batchSize),
      )
      if (lastId !== null) {
        query = query.where('b.id' as any, '>', lastId)
      }
      const rows = await query.execute() as AnyRow[]
      if (!rows.length) break

      const encryption = resolveTenantEncryptionService(em as any)
      const searchTokenGateQueryEngine = createSearchTokenGateQueryEngine(em)
      const dekKeyCache = new Map<string | null, string | null>()
      let decryptStatus: DecryptStatus | undefined
      const encryptDoc = async (
        targetEntity: string,
        doc: Record<string, unknown>,
        scope: { organizationId: string | null; tenantId: string | null },
      ) => {
        return await encryptIndexDocForStorage(
          targetEntity,
          doc,
          { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId ?? null },
          encryption,
        )
      }
      const decryptDoc = async (
        targetEntity: string,
        doc: Record<string, unknown>,
        scope: { organizationId: string | null; tenantId: string | null },
      ) => {
        const tenantId = scope.tenantId ?? null
        if (dekKeyCache.get(tenantId) === null) dekKeyCache.delete(tenantId)
        const status: DecryptStatus = {}
        decryptStatus = status
        const result = await decryptIndexDocForTokens(
          targetEntity,
          doc,
          { tenantId, organizationId: scope.organizationId ?? null },
          encryption,
          dekKeyCache,
          status,
        )
        if (isSearchDebugEnabled()) {
          logger.debug('Reindex decrypt', buildReindexDecryptDebugPayload(targetEntity, result as Record<string, unknown>, scope))
        }
        return result
      }

      const batchResult = await upsertIndexBatch(db, entityType, rows, scopeOverrides, {
        deriveOrganizationId: deriveOrg,
        encryptDoc,
        decryptDoc,
        encryptionService: encryption,
        keyDeps: encryption ? { encryptionService: encryption } : undefined,
        searchTokenGateQueryEngine,
        ciphertextGuard: () => resolveCiphertextGuard(encryption, decryptStatus),
      })
      mergeUpsertIndexBatchResults(writeTotals, batchResult)

      // A whole batch failing is infrastructural (pool exhausted, disk full, KMS down),
      // not a poison record. Abort now instead of grinding through the rest of the table.
      if (batchResult.written === 0 && batchResult.attempted > 0) {
        throw new QueryIndexBatchWriteError(entityType, writeTotals)
      }

      const failedInBatch = new Set(batchResult.failedRecordIds)
      const writtenRows = failedInBatch.size ? rows.filter((row) => !failedInBatch.has(String(row.id))) : rows

      const coverageDeltas = new Map<string, { tenantId: string | null; organizationId: string | null; delta: number }>()
      for (const row of writtenRows) {
        const scopeTenant = projectionTenantId !== undefined
          ? projectionTenantId ?? null
          : (hasTenantCol ? ((row as AnyRow).tenant_id ?? null) : null)
        const scopeOrg = projectionOrganizationId !== undefined
          ? projectionOrganizationId ?? null
          : (hasOrgCol ? ((row as AnyRow).organization_id ?? null) : (deriveOrg ? deriveOrg(row) ?? null : null))
        const key = scopeKey(scopeTenant ?? null, scopeOrg ?? null)
        const existingDelta = coverageDeltas.get(key)
        if (existingDelta) existingDelta.delta += 1
        else coverageDeltas.set(key, {
          tenantId: scopeTenant ?? null,
          organizationId: scopeOrg ?? null,
          delta: 1,
        })
      }
      if (coverageDeltas.size > 0) {
        await applyCoverageAdjustments(
          em,
          Array.from(coverageDeltas.values()).map((entry) => ({
            entityType,
            tenantId: entry.tenantId,
            organizationId: entry.organizationId,
            withDeleted: false,
            deltaBase: 0,
            deltaIndex: entry.delta,
          })),
        )
      }

      if (emitVectorize && eventBus) {
        await Promise.all(
          writtenRows.map((row) => {
            const scopeOrg = vectorOrganizationId !== undefined
              ? vectorOrganizationId ?? null
              : hasOrgCol
                ? ((row as AnyRow).organization_id ?? null)
                : (deriveOrg ? deriveOrg(row) ?? null : null)
            const scopeTenant = vectorTenantId !== undefined
              ? vectorTenantId ?? null
              : (hasTenantCol ? ((row as AnyRow).tenant_id ?? null) : null)
            return eventBus
              .emitEvent('query_index.vectorize_one', {
                entityType,
                recordId: String(row.id),
                organizationId: scopeOrg,
                tenantId: scopeTenant,
              })
              .catch(() => undefined)
          }),
        )
      }

      processed += batchResult.written
      lastId = String(rows[rows.length - 1]!.id)
      await options?.onProgress?.({ processed, total, chunkSize: batchResult.written })
      await updateJobProgress(db, jobScope, batchResult.written)
    }

    // Records this run failed to write still look untouched to the purge predicate, so
    // without the exclusion the purge would delete the index rows it just failed to
    // rebuild — turning a stale entry into a missing one.
    const purgeExclusions = writeTotals.failedRecordIds
    if (purgeExclusions.length > MAX_PURGE_EXCLUSIONS) {
      logger.warn('Skipping orphan purge after widespread write failures', {
        entityType,
        failedRecords: purgeExclusions.length,
      })
    } else {
      await purgeOrphans(db, {
        entityType,
        tenantId: projectionTenantId,
        organizationId: projectionOrganizationId,
        partitionIndex: usingPartitions ? partitionIndex : null,
        partitionCount: usingPartitions ? partitionCountRaw : null,
        startedAt: jobStartedAt,
        excludeRecordIds: purgeExclusions,
      })
      // The purge above only sees the canonical null scope. Rows earlier sweeps stamped with
      // a caller's tenant and organization are other keys of the same records, so a sweep of
      // a declared catalogue also retires them - after the canonical rows are written, so the
      // catalogue never goes unserved in between.
      if (writesGlobalProjection) {
        await retireScopedCatalogueRows(db, {
          entityType,
          partitionIndex: usingPartitions ? partitionIndex : null,
          partitionCount: usingPartitions ? partitionCountRaw : null,
          excludeRecordIds: purgeExclusions,
        })
        if (resetCoverage) await deleteScopedCoverageForEntity(db, entityType)
      }
    }

    if (force && options.skipVectorOrphanPrune !== true && vectorService && (!usingPartitions || partitionIndex === null)) {
      try {
        await vectorService.removeOrphans({
          entityId: entityType,
          tenantId: vectorTenantId,
          organizationId: vectorOrganizationId,
          olderThan: jobStartedAt,
        })
      } catch (error) {
        logger.warn('Failed to prune vector orphans after reindex', {
          entityType,
          tenantId: tenantId ?? null,
          organizationId: organizationId ?? null,
          error: error instanceof Error ? error.message : error,
        })
      }
    }

    for (const scope of scopeEntries) {
      await refreshCoverageSnapshot(
        em,
        {
          entityType,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          withDeleted: false,
        },
      )
    }

    // Deliberately after the coverage refresh: the authoritative recount is what keeps
    // indexed_count truthful, and it is most worth having when a run has just failed.
    // Throwing here fails the queue job so the loss is visible instead of silent.
    if (writeTotals.searchTokenFailures > 0) {
      logger.warn('Search token writes failed during reindex', {
        entityType,
        batches: writeTotals.searchTokenFailures,
      })
    }
    assertIndexBatchWritesLanded(entityType, writeTotals)
  } catch (error) {
    jobFailed = true
    throw error
  } finally {
    // Still finalized on failure: the scope stays wedged behind the active-job guard
    // while finished_at is null. The status carries the outcome instead.
    await finalizeJob(db, jobScope, jobFailed ? { status: 'failed' } : {})
  }

  return {
    processed,
    total,
    scopes: scopeEntries,
    tenantScopes,
  }
}
