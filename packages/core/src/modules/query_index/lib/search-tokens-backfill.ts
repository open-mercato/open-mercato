import type { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, type Transaction, sql } from 'kysely'
import type { EventBus } from '@open-mercato/events'
import { currentDatabaseExecutionContext, isDatabaseRuntimeEnabled } from '@open-mercato/shared/lib/db/runtime'
import { createKmsService, describeKmsMode, resolveWriteDek, type KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { WriteKeyService } from '@open-mercato/shared/lib/encryption/serviceKeys'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { flattenSystemEntityIds } from '@open-mercato/shared/lib/entities/system-entities'
import {
  buildCustomFieldDefinitionIndexFromRows,
  normalizeDefinitionKey,
  selectDefinitionForRecord,
  type CustomFieldDefinitionRow,
} from '@open-mercato/shared/lib/crud/custom-field-definition-index'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import {
  ensureSearchTokenEntityTypeId,
  ensureSearchTokenFieldIds,
  lookupSearchTokenEntityTypeId,
  SEARCH_TOKEN_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD,
  SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID,
  SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD,
} from '@open-mercato/shared/lib/search/dictionary'
import { resolveEntitySearchFieldPolicy } from '@open-mercato/shared/lib/search/fieldPolicy'
import {
  detectSearchTokenStorageMode,
  invalidateAllSearchTokenSchemaCaches,
  type SearchTokenStorageMode,
} from '@open-mercato/shared/lib/search/storageMode'
import {
  assertSearchTokenKeyConfigured,
  hashSearchToken,
  resolveSearchTokenReadKeys,
  resolveSearchTokenWriteKeySet,
  SEARCH_TOKEN_SYSTEM_KEY_ID,
  type SearchTokenKeyDeps,
  type SearchTokenKeySet,
} from '@open-mercato/shared/lib/search/tokenKey'
import { createTokenDocDecryptor } from './decrypt-for-tokens'
import { buildIndexDocument, type IndexCustomFieldValue } from './document'
import { createSearchTokenGateQueryEngine, passesSearchTokenIndexGates, resolveSearchTokenIndexGates } from './search-entity-policy'
import {
  acquireSearchTokenShadowLocks,
  assertCompactEncryptedFieldsResolved,
  collectNormalizedSearchTokens,
  createAccessExcludedFieldsLookup,
  isSearchTokenUuid,
  isTokenExcludedEntityType,
  logNonUuidSearchTokenSkip,
  normalizeSearchTokenUuid,
  resolveEncryptedFieldsForTokenPolicy,
  sanitizeWriteKeyUnavailableError,
  type CompactSearchTokenRow,
} from './search-tokens'
import { resolveQueryIndexSourceTableMetadata } from './subscriber-scope'
import { COVERAGE_ORG_PLACEHOLDER } from './coverage'
import { isTenantGlobalEntityType } from './tenant-global'

const logger = createLogger('query_index').child({ component: 'search-tokens-backfill' })

function safeReportTelemetryError(
  error: unknown,
  context: Parameters<typeof reportTelemetryError>[1],
): void {
  try {
    reportTelemetryError(error, context)
  } catch {
    // Telemetry faults must not disrupt backfill or status reporting.
  }
}

export const SEARCH_TOKENS_MIGRATION_SENTINEL = '__migration__'
export const SEARCH_TOKENS_DEFAULT_BACKFILL_BATCH = 500
export const SEARCH_TOKENS_DEFAULT_PARTITIONS = 1
export const SEARCH_TOKENS_MAX_PARTITIONS = 32_767
export const SEARCH_TOKENS_DEFAULT_LOCK_TIMEOUT_MS = 5_000
export const SEARCH_TOKENS_DEFAULT_SWAP_RETRIES = 3
export const SEARCH_TOKENS_DEFAULT_PURGE_BATCH = 10_000
export const SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE =
  'Post-purge maintenance: if you run VACUUM FULL search_tokens (or VACUUM FULL entity_indexes / pg_repack) ' +
  'to reclaim disk space, you MUST follow it with plain VACUUM and ANALYZE (for example: ' +
  'VACUUM ANALYZE search_tokens;) so PostgreSQL populates the Visibility Map (relallvisible) and ' +
  'Index Only Scan on search_tokens_covering_lookup_idx does not degrade to heap fetches.'

const INSERT_CHUNK_SIZE = 500
export const SHADOW_INDEX_SPECS = [
  {
    shadowName: 'search_tokens_v2_covering_lookup_idx',
    canonicalName: 'search_tokens_covering_lookup_idx',
    definition: '("tenant_id", "token_hash", "entity_type", "field", "organization_id") INCLUDE ("entity_id")',
  },
  {
    shadowName: 'search_tokens_v2_entity_idx',
    canonicalName: 'search_tokens_entity_idx',
    definition: '("entity_type", "entity_id")',
  },
  {
    shadowName: 'search_tokens_v2_presence_idx',
    canonicalName: 'search_tokens_presence_idx',
    definition: '("entity_type", "tenant_id", "organization_id")',
  },
] as const

const LEGACY_NON_PK_INDEX_RENAMES = [
  { oldName: 'search_tokens_lookup_idx', legacyName: 'search_tokens_legacy_lookup_idx' },
  { oldName: 'search_tokens_entity_idx', legacyName: 'search_tokens_legacy_entity_idx' },
  { oldName: 'search_tokens_tenant_token_hash_idx', legacyName: 'search_tokens_legacy_tenant_token_hash_idx' },
  { oldName: 'search_tokens_presence_idx', legacyName: 'search_tokens_legacy_presence_idx' },
] as const

export type SearchTokensBackfillPhase =
  | 'dual_write'
  | 'backfilling'
  | 'ready_to_swap'
  | 'completed'
  | 'unknown'

export type SearchTokensStatusReport = {
  storageMode: SearchTokenStorageMode
  phase: SearchTokensBackfillPhase
  tables: {
    hasShadowTable: boolean
    hasLegacyTable: boolean
  }
  dictionary: {
    entityTypes: { count: number; capacity: number; warning: boolean }
    fields: { count: number; capacity: number; warning: boolean }
  }
  shadowIndexes: Array<{ name: string; exists: boolean; valid: boolean }>
  backfill: {
    totalPartitions: number
    completedPartitions: number
    runningPartitions: number
    failedPartitions: number
    pendingPartitions: number
    processedRows: number
  }
  keyVersions: Array<{
    tenantId: string | null
    keyVersion: number
    rowCount: number
  }>
  keyVersionCollisionWithOldKey: boolean
}

export type BackfillSearchTokensOptions = {
  tenantId?: string | null
  entityType?: string | null
  partitions?: number
  partitionIndex?: number
  batchSize?: number
  skipIndexes?: boolean
  resume?: boolean
  force?: boolean
  kmsService?: KmsService | null
  encryptionService?: WriteKeyService | null
  eventBus?: Pick<EventBus, 'emitEvent'> | null
  onProgress?: (info: { entityType: string; partitionIndex: number; processed: number }) => void
  /**
   * Optional hook invoked after candidate IDs are enumerated and before the
   * lock-before-read transaction begins. Primarily used by concurrency tests to
   * interleave live mutations and deletes cleanly between enumeration and locking.
   */
  onCandidatesEnumerated?: (info: {
    entityType: string
    phase: 'partition' | 'catch_up'
    partitionIndex: number | null
    candidateIds: readonly string[]
  }) => Promise<void> | void
}

export type BackfillSearchTokensResult = {
  storageMode: SearchTokenStorageMode
  targetTable: 'search_tokens_v2' | 'search_tokens'
  entitiesProcessed: number
  rowsScanned: number
  rowsWritten: number
  rowsCleared: number
  catchUpRowsScanned: number
  indexesBuilt: boolean
  skippedReason?: 'search-disabled'
}

export type BuildSearchTokenIndexesOptions = {
  concurrently?: boolean
}

export type BuildSearchTokenIndexesResult = {
  indexesBuilt: string[]
  invalidStubsDropped: string[]
  phase: 'ready_to_swap'
}

export type SwapSearchTokensOptions = {
  dropLegacy?: boolean
  lockTimeoutMs?: number
  retries?: number
  eventBus?: Pick<EventBus, 'emitEvent'> | null
}

export type SwapSearchTokensResult = {
  swapped: boolean
  legacyDropped: boolean
  attempts: number
  phase: 'completed'
}

export type DropLegacySearchTokensResult = {
  dropped: boolean
}

export type RekeySearchTokensOptions = {
  tenantId: string | null
  entityType?: string | null
  batchSize?: number
  partitions?: number
  partitionIndex?: number
  resume?: boolean
  force?: boolean
  kmsService?: KmsService | null
  encryptionService?: WriteKeyService | null
  eventBus?: Pick<EventBus, 'emitEvent'> | null
  /** Optional test hook invoked after each batch's candidates are enumerated, before locking/rewriting. */
  onCandidatesEnumerated?: (info: {
    entityType: string
    partitionIndex: number
    candidateIds: readonly string[]
  }) => Promise<void> | void
}

function clampPositiveInt(value: number | undefined, fallback: number, min = 1, max?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const clamped = Math.max(min, Math.floor(value))
  return max !== undefined ? Math.min(max, clamped) : clamped
}

function validatePartitionIndex(partitionIndex: number | undefined, partitions: number): number | undefined {
  if (partitionIndex === undefined) return undefined
  if (
    typeof partitionIndex !== 'number'
    || !Number.isInteger(partitionIndex)
    || partitionIndex < 0
    || partitionIndex >= partitions
  ) {
    throw new Error(
      `[internal] Invalid partitionIndex (${String(partitionIndex)}): expected an integer in 0..${partitions - 1} for partitions=${partitions}.`,
    )
  }
  return partitionIndex
}

type BackfillGetEncryptedFieldNamesOptions = Parameters<TenantDataEncryptionService['getEncryptedFieldNames']>[3]
type BackfillGetEncryptedFieldNamesBatchOptions = Parameters<TenantDataEncryptionService['getEncryptedFieldNamesBatch']>[3]

function bindEncryptionServiceToEm(
  service: ReturnType<typeof resolveTenantEncryptionService>,
  batchEm: EntityManager,
): ReturnType<typeof resolveTenantEncryptionService> {
  if (!service) return service
  return new Proxy(service, {
    get(target, prop, receiver) {
      if (prop === 'getEncryptedFieldNames' && typeof target.getEncryptedFieldNames === 'function') {
        return (
          entityId: string,
          tenantId: string | null | undefined,
          organizationId?: string | null,
          options?: BackfillGetEncryptedFieldNamesOptions,
        ) => target.getEncryptedFieldNames(
          entityId,
          tenantId,
          organizationId,
          { ...options, em: options?.em ?? batchEm },
        )
      }
      if (prop === 'getEncryptedFieldNamesBatch' && typeof target.getEncryptedFieldNamesBatch === 'function') {
        return (
          entityIds: ReadonlyArray<string>,
          tenantId: string | null | undefined,
          organizationId?: string | null,
          options?: BackfillGetEncryptedFieldNamesBatchOptions,
        ) => target.getEncryptedFieldNamesBatch(
          entityIds,
          tenantId,
          organizationId,
          { ...options, em: options?.em ?? batchEm },
        )
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function docHasEncryptedPayload(doc: Record<string, unknown>): boolean {
  for (const value of Object.values(doc)) {
    if (typeof value === 'string' && looksLikeEncryptedPayload(value)) return true
    if (Array.isArray(value) && value.some((entry) => typeof entry === 'string' && looksLikeEncryptedPayload(entry))) {
      return true
    }
  }
  return false
}

export type RekeySearchTokensResult = {
  tenantId: string | null
  targetKeyVersion: number
  entitiesScanned: number
  recordsScanned: number
  recordsRekeyed: number
  remainingStaleRows: number
  remainingStaleEntityTypes: string[]
  skippedReason?: 'search-disabled'
}

type SourceTarget = {
  entityType: string
  tableName: string
  schema?: string
  isGlobal: boolean
  idIsUuid: boolean
  hasTenantColumn: boolean
  tenantNullable: boolean
  hasOrganizationColumn: boolean
  hasDeletedColumn: boolean
  hasUpdatedAtColumn: boolean
}

type CustomFieldRow = {
  record_id: string
  field_key: string
  value_text: string | null
  value_multiline: string | null
  value_int: number | null
  value_float: number | null
  value_bool: boolean | null
  organization_id: string | null
  tenant_id: string | null
}

function getDb(em: EntityManager): Kysely<any> {
  return em.getKysely<any>()
}

function chunkArray<T>(items: T[], size: number): T[][] {
  if (size <= 0) return [items]
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

function readPgErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string' && direct.length > 0) return direct
  const cause = (error as { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const nested = (cause as { code?: unknown }).code
    if (typeof nested === 'string' && nested.length > 0) return nested
  }
  return null
}

async function tableExistsInCurrentSchema(db: Kysely<any>, tableName: string): Promise<boolean> {
  const result = await sql<{ exists: boolean }>`
    select exists (
      select 1
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = current_schema()
        and c.relname = ${tableName}
        and c.relkind = 'r'
    ) as exists
  `.execute(db)
  return Boolean(result.rows[0]?.exists)
}

type OptionalBackfillTables = {
  hasCustomFieldValues: boolean
  hasCustomFieldDefs: boolean
  hasEntityTranslations: boolean
}

async function detectOptionalBackfillTables(db: Kysely<any>): Promise<OptionalBackfillTables> {
  const [hasCustomFieldValues, hasCustomFieldDefs, hasEntityTranslations] = await Promise.all([
    tableExistsInCurrentSchema(db, 'custom_field_values'),
    tableExistsInCurrentSchema(db, 'custom_field_defs'),
    tableExistsInCurrentSchema(db, 'entity_translations'),
  ])
  return { hasCustomFieldValues, hasCustomFieldDefs, hasEntityTranslations }
}

async function inspectIndexStates(
  db: Kysely<any>,
  indexNames: readonly string[],
): Promise<Map<string, { exists: boolean; valid: boolean }>> {
  const stateMap = new Map<string, { exists: boolean; valid: boolean }>()
  for (const name of indexNames) {
    stateMap.set(name, { exists: false, valid: false })
  }
  if (!indexNames.length) return stateMap

  const result = await sql<{ index_name: string; is_valid: boolean }>`
    select c.relname as index_name, i.indisvalid as is_valid
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_index i on i.indexrelid = c.oid
    where n.nspname = current_schema()
      and c.relname = any(${sql.val(Array.from(indexNames))}::text[])
  `.execute(db)

  for (const row of result.rows) {
    stateMap.set(row.index_name, { exists: true, valid: Boolean(row.is_valid) })
  }
  return stateMap
}

type ColumnMeta = {
  dataType: string
  isNullable: boolean
}

async function getColumnTypes(db: Kysely<any>, tableName: string, schema?: string): Promise<Map<string, ColumnMeta>> {
  const rows = await db
    .selectFrom('information_schema.columns' as any)
    .select(['column_name' as any, 'data_type' as any, 'is_nullable' as any])
    .where(schema ? sql<boolean>`table_schema = ${schema}` : sql<boolean>`table_schema = current_schema()`)
    .where('table_name' as any, '=', tableName)
    .execute() as Array<{ column_name: string; data_type: string; is_nullable?: string | null }>
  const map = new Map<string, ColumnMeta>()
  for (const row of rows) {
    map.set(String(row.column_name).toLowerCase(), {
      dataType: String(row.data_type ?? '').toLowerCase(),
      isNullable: String(row.is_nullable ?? '').toUpperCase() === 'YES',
    })
  }
  return map
}

export async function resolveTargetEntities(
  em: EntityManager,
  options: { entityType?: string | null; tenantId?: string | null },
): Promise<SourceTarget[]> {
  if (options.entityType && isTokenExcludedEntityType(options.entityType)) {
    logger.warn('Refused search-token backfill for an excluded entity type', { entityType: options.entityType })
    return []
  }
  const db = getDb(em)
  const candidates = options.entityType
    ? [options.entityType]
    : flattenSystemEntityIds(getEntityIds() as Record<string, Record<string, string>>)

  const targets: SourceTarget[] = []
  for (const entityType of Array.from(new Set(candidates))) {
    if (!entityType || isTokenExcludedEntityType(entityType)) continue
    const source = resolveQueryIndexSourceTableMetadata(em, entityType)
    if (!source?.table) continue
    const tableName = source.tableName ?? source.table
    const columns = await getColumnTypes(db, tableName, source.schema)
    const idCol = columns.get('id')
    if (!idCol) continue
    const idIsUuid = idCol.dataType === 'uuid'
    const tenantCol = columns.get('tenant_id')
    const hasTenantColumn = Boolean(tenantCol)
    const tenantNullable = Boolean(tenantCol?.isNullable)
    const hasOrganizationColumn = columns.has('organization_id')
    const isGlobal =
      !hasTenantColumn
      && !hasOrganizationColumn
      && !source.tenantColumn
      && !source.organizationColumn
      && isTenantGlobalEntityType(entityType)
    if (!hasTenantColumn && !isGlobal) continue
    if (options.tenantId === null && !isGlobal && !(hasTenantColumn && tenantNullable)) continue
    if (typeof options.tenantId === 'string' && !hasTenantColumn) continue
    targets.push({
      entityType,
      tableName,
      schema: source.schema,
      isGlobal,
      idIsUuid,
      hasTenantColumn,
      tenantNullable,
      hasOrganizationColumn,
      hasDeletedColumn: columns.has('deleted_at'),
      hasUpdatedAtColumn: columns.has('updated_at'),
    })
  }
  return targets
}

function buildBackfillScopeKey(entityType: string, partitionIndex: number, partitionCount = 1, tenantId?: string | null): string {
  if (entityType === SEARCH_TOKENS_MIGRATION_SENTINEL) return SEARCH_TOKENS_MIGRATION_SENTINEL
  const tenantPart = tenantId === null ? '#t:null' : tenantId ? `#t:${tenantId}` : ''
  return `${entityType}#p${partitionIndex}/${partitionCount}${tenantPart}`
}

async function upsertBackfillStateRow(
  db: Kysely<any>,
  params: {
    entityType: string
    scopeKey?: string
    targetKeyVersion?: number
    partitionIndex: number
    partitionCount?: number
    tenantId?: string | null
    phase?: string
    lastEntityId?: string | null
    resetCursor?: boolean
    processedRows?: number
    tokensWritten?: number
    status?: string
    startedAt?: Date | 'now' | null
    updateStartedAt?: boolean
    completedAt?: Date | 'now' | null
    lastError?: string | null
  },
): Promise<void> {
  const isSentinel = params.entityType === SEARCH_TOKENS_MIGRATION_SENTINEL
  const partitionCount = params.partitionCount ?? 1
  const scopeKey = params.scopeKey ?? buildBackfillScopeKey(params.entityType, params.partitionIndex, partitionCount, params.tenantId)
  const phase = isSentinel
    ? (params.phase ?? 'backfilling')
    : (params.status ?? params.phase ?? 'running')
  const recordsProcessed = params.processedRows ?? 0
  const tokensWritten = params.tokensWritten ?? 0
  const lastEntityId = params.lastEntityId ?? null
  const errorMessage = params.lastError ?? null
  const startedExpr = params.startedAt === 'now'
    ? sql`now()`
    : params.startedAt instanceof Date
      ? sql`${params.startedAt}`
      : sql`now()`
  const completedExpr = params.completedAt === 'now'
    ? sql`now()`
    : params.completedAt instanceof Date
      ? sql`${params.completedAt}`
      : sql`null`

  await sql`
    insert into "search_token_backfill_state" (
      "scope_key",
      "phase",
      "entity_type",
      "tenant_id",
      "partition_index",
      "partition_count",
      "last_entity_id",
      "target_key_version",
      "records_processed",
      "tokens_written",
      "error_message",
      "started_at",
      "updated_at",
      "completed_at"
    )
    values (
      ${scopeKey},
      ${phase},
      ${isSentinel ? null : params.entityType},
      ${params.tenantId ?? null}::uuid,
      ${params.partitionIndex},
      ${partitionCount},
      ${lastEntityId}::uuid,
      ${params.targetKeyVersion ?? null},
      ${recordsProcessed},
      ${tokensWritten},
      ${errorMessage},
      ${startedExpr},
      now(),
      ${completedExpr}
    )
    on conflict ("scope_key") do update set
      "phase" = excluded."phase",
      "target_key_version" = excluded."target_key_version",
      "last_entity_id" = ${params.resetCursor ? sql`excluded."last_entity_id"` : sql`coalesce(excluded."last_entity_id", "search_token_backfill_state"."last_entity_id")`},
      "records_processed" = excluded."records_processed",
      "tokens_written" = excluded."tokens_written",
      "error_message" = excluded."error_message",
      "started_at" = ${params.updateStartedAt ? sql`excluded."started_at"` : sql`"search_token_backfill_state"."started_at"`},
      "updated_at" = now(),
      "completed_at" = excluded."completed_at"
  `.execute(db)
}

/** @internal Exported for targeted unit tests. */
export async function loadBackfillDocsForChunk(params: {
  em: EntityManager
  db: Kysely<any> | Transaction<any>
  target: SourceTarget
  rows: Array<Record<string, unknown>>
  optionalTables: OptionalBackfillTables
  inTransaction?: boolean
  encryptedFieldsByTenant?: Map<string, Set<string> | null>
  encryption: ReturnType<typeof resolveTenantEncryptionService>
  decryptDoc: ReturnType<typeof createTokenDocDecryptor>['decryptDoc']
  ciphertextGuard: ReturnType<typeof createTokenDocDecryptor>['ciphertextGuard']
  gateQueryEngine: ReturnType<typeof createSearchTokenGateQueryEngine>
}): Promise<Array<{
  recordId: string
  tenantId: string | null
  organizationId: string | null
  doc: Record<string, unknown>
  guardCiphertext: boolean
  encryptedFields: Set<string> | null
  multilineCustomFields: Set<string>
}>> {
  const {
    db,
    target,
    rows,
    optionalTables,
    inTransaction = false,
    encryptedFieldsByTenant: prewarmedEncryptedFields,
    encryption,
    decryptDoc,
    ciphertextGuard,
    gateQueryEngine,
  } = params
  if (!rows.length) return []

  const recordIds = rows.map((row) => String(row.id))
  const tenantIds = Array.from(new Set(
    rows
      .map((row) => (target.isGlobal || row.tenant_id == null ? null : String(row.tenant_id)))
      .filter((id): id is string => id !== null),
  ))
  const organizationIds = Array.from(new Set(
    rows
      .map((row) => (target.isGlobal || row.organization_id == null ? null : String(row.organization_id)))
      .filter((id): id is string => id !== null && id.length > 0),
  ))

  let cfRows: CustomFieldRow[] = []
  if (optionalTables.hasCustomFieldValues) {
    try {
      let cfQuery = db
        .selectFrom('custom_field_values' as any)
        .select([
          'record_id' as any,
          'field_key' as any,
          'value_text' as any,
          'value_multiline' as any,
          'value_int' as any,
          'value_float' as any,
          'value_bool' as any,
          'organization_id' as any,
          'tenant_id' as any,
        ])
        .where('entity_id' as any, '=', target.entityType)
        .where('record_id' as any, 'in', recordIds)
        .where('deleted_at' as any, 'is', null as any)
      if (tenantIds.length > 0) {
        cfQuery = cfQuery.where((eb: any) => eb.or([
          eb('tenant_id', 'in', tenantIds),
          eb('tenant_id', 'is', null),
        ]))
      } else {
        cfQuery = cfQuery.where('tenant_id' as any, 'is', null as any)
      }
      cfRows = await cfQuery.execute() as CustomFieldRow[]
    } catch (error) {
      logger.warn('Failed to load custom_field_values during search-tokens backfill', {
        entityType: target.entityType,
        err: error,
      })
      try {
        reportTelemetryError(error, {
          module: 'query_index',
          code: 'query_index.backfill_cf_values_failed',
          attributes: { entityType: target.entityType },
        })
      } catch {
        // Telemetry faults must not mask backfill errors.
      }
      throw error
    }
  }

  const cfByRecord = new Map<string, IndexCustomFieldValue[]>()
  const multilineCfByRecord = new Map<string, Set<string>>()
  const presentCfKeys = new Set<string>()
  for (const cf of cfRows) {
    if (cf.field_key) presentCfKeys.add(cf.field_key)
    const bucket = cfByRecord.get(cf.record_id) ?? []
    const value =
      cf.value_text ??
      cf.value_multiline ??
      cf.value_int ??
      cf.value_float ??
      cf.value_bool ??
      null
    if (cf.value_multiline != null && cf.value_multiline !== '') {
      let mlSet = multilineCfByRecord.get(cf.record_id)
      if (!mlSet) {
        mlSet = new Set<string>()
        multilineCfByRecord.set(cf.record_id, mlSet)
      }
      mlSet.add(`cf:${cf.field_key.toLowerCase()}`)
    }
    if (value !== null) {
      bucket.push({
        key: cf.field_key,
        value,
        organizationId: cf.organization_id,
        tenantId: cf.tenant_id,
      })
      cfByRecord.set(cf.record_id, bucket)
    }
  }

  let defIndex: ReturnType<typeof buildCustomFieldDefinitionIndexFromRows> | null = null
  let cfDefsFailed = false
  if (optionalTables.hasCustomFieldDefs && presentCfKeys.size > 0) {
    try {
      let defQuery = db
        .selectFrom('custom_field_defs' as any)
        .select(['key' as any, 'kind' as any, 'config_json' as any, 'organization_id' as any, 'tenant_id' as any, 'updated_at' as any])
        .where('entity_id' as any, '=', target.entityType)
        .where('key' as any, 'in', Array.from(presentCfKeys))
        .where('is_active' as any, '=', true)
        .where('deleted_at' as any, 'is', null as any)
      if (tenantIds.length > 0) {
        defQuery = defQuery.where((eb: any) => eb.or([
          eb('tenant_id', 'in', tenantIds),
          eb('tenant_id', 'is', null),
        ]))
      } else {
        defQuery = defQuery.where('tenant_id' as any, 'is', null as any)
      }
      if (organizationIds.length > 0) {
        defQuery = defQuery.where((eb: any) => eb.or([
          eb('organization_id', 'in', organizationIds),
          eb('organization_id', 'is', null),
        ]))
      } else {
        defQuery = defQuery.where('organization_id' as any, 'is', null as any)
      }
      const defRows = await defQuery.execute() as Array<Record<string, any>>
      defIndex = buildCustomFieldDefinitionIndexFromRows(
        defRows.map((row): CustomFieldDefinitionRow => ({
          key: String(row.key ?? ''),
          entityId: target.entityType,
          kind: typeof row.kind === 'string' ? row.kind : null,
          configJson: row.config_json,
          organizationId: row.organization_id ?? null,
          tenantId: row.tenant_id ?? null,
          deletedAt: null,
          updatedAt: row.updated_at ?? null,
        })),
        { organizationIds },
      )
    } catch (error) {
      cfDefsFailed = true
      logger.warn('Failed to load custom_field_defs during search-tokens backfill; failing closed', {
        entityType: target.entityType,
        err: error,
      })
      try {
        reportTelemetryError(error, {
          module: 'query_index',
          code: 'query_index.backfill_cf_defs_failed',
          attributes: { entityType: target.entityType },
        })
      } catch {
        // Telemetry faults must not mask backfill errors.
      }
      if (inTransaction) throw error
    }
  }

  const makeTranslationScopeKey = (
    entityId: string,
    tenantId: string | null,
    organizationId: string | null,
  ): string => `${normalizeSearchTokenUuid(entityId)}|${tenantId ?? '__null__'}|${organizationId ?? '__null__'}`

  const translationsByRecord = new Map<string, Record<string, Record<string, string>>>()
  if (optionalTables.hasEntityTranslations) {
    try {
      let translationQuery = db
        .selectFrom('entity_translations' as any)
        .select(['entity_id' as any, 'tenant_id' as any, 'organization_id' as any, 'translations' as any])
        .where('entity_type' as any, '=', target.entityType)
        .where('entity_id' as any, 'in', recordIds)
      if (tenantIds.length > 0) {
        translationQuery = translationQuery.where((eb: any) => eb.or([
          eb('tenant_id', 'in', tenantIds),
          eb('tenant_id', 'is', null),
        ]))
      } else {
        translationQuery = translationQuery.where('tenant_id' as any, 'is', null as any)
      }
      if (organizationIds.length > 0) {
        translationQuery = translationQuery.where((eb: any) => eb.or([
          eb('organization_id', 'in', organizationIds),
          eb('organization_id', 'is', null),
        ]))
      } else {
        translationQuery = translationQuery.where('organization_id' as any, 'is', null as any)
      }
      const translationRows = await translationQuery.execute() as Array<{
        entity_id: string
        tenant_id: string | null
        organization_id: string | null
        translations: Record<string, Record<string, string>> | null
      }>
      for (const row of translationRows) {
        if (row.translations && typeof row.translations === 'object') {
          const scopeKey = makeTranslationScopeKey(
            String(row.entity_id),
            row.tenant_id == null ? null : String(row.tenant_id),
            row.organization_id == null ? null : String(row.organization_id),
          )
          translationsByRecord.set(scopeKey, row.translations)
        }
      }
    } catch (error) {
      logger.warn('Failed to load entity_translations during search-tokens backfill', {
        entityType: target.entityType,
        err: error,
      })
      try {
        reportTelemetryError(error, {
          module: 'query_index',
          code: 'query_index.backfill_translations_failed',
          attributes: { entityType: target.entityType },
        })
      } catch {
        // Telemetry faults must not mask backfill errors.
      }
      throw error
    }
  }

  const policy = resolveEntitySearchFieldPolicy(target.entityType)
  const indexGates = resolveSearchTokenIndexGates(target.entityType)
  const encryptedFieldsByTenant = new Map<string, Set<string> | null>(prewarmedEncryptedFields)
  const trxExecutor = inTransaction || (db as { isTransaction?: boolean }).isTransaction === true
    ? db
    : undefined

  const prepared: Array<{
    recordId: string
    tenantId: string | null
    organizationId: string | null
    doc: Record<string, unknown>
    guardCiphertext: boolean
    encryptedFields: Set<string> | null
    multilineCustomFields: Set<string>
  }> = []

  for (const row of rows) {
    const rawRecordId = String(row.id)
    const recordId = normalizeSearchTokenUuid(rawRecordId)
    if (!isSearchTokenUuid(recordId)) {
      logNonUuidSearchTokenSkip(target.entityType)
      continue
    }
    const tenantId = target.isGlobal || row.tenant_id == null ? null : String(row.tenant_id)
    const organizationId = target.isGlobal || row.organization_id == null ? null : String(row.organization_id)
    const cfValues = cfByRecord.get(rawRecordId) ?? cfByRecord.get(recordId) ?? []
    const translations = translationsByRecord.get(makeTranslationScopeKey(recordId, tenantId, organizationId))
    const baseDoc = buildIndexDocument(
      row as Record<string, unknown>,
      cfValues,
      { organizationId, tenantId },
      { entityType: target.entityType },
    )
    if (translations) {
      for (const [locale, fields] of Object.entries(translations)) {
        if (!fields || typeof fields !== 'object') continue
        for (const [fieldKey, fieldValue] of Object.entries(fields)) {
          if (typeof fieldValue === 'string' && fieldValue.length > 0) {
            baseDoc[`l10n:${locale}:${fieldKey}`] = fieldValue
          }
        }
      }
    }

    let decryptedDoc: Record<string, unknown> = baseDoc
    let guardCiphertext = false
    try {
      const decrypted = await decryptDoc(target.entityType, baseDoc, {
        tenantId,
        organizationId,
        em: params.em,
        ...(trxExecutor ? { trx: trxExecutor } : {}),
      })
      if (decrypted && typeof decrypted === 'object') decryptedDoc = decrypted
      guardCiphertext = ciphertextGuard()
    } catch (error) {
      if (isEncryptionUnavailableError(error)) {
        throw error
      }
      logger.warn('Failed to decrypt document during search-tokens backfill; preserving existing tokens', {
        entityType: target.entityType,
        recordId,
        err: error,
      })
      try {
        reportTelemetryError(error, {
          module: 'query_index',
          code: 'query_index.backfill_decrypt_failed',
          attributes: { entityType: target.entityType },
        })
      } catch {
        // Telemetry faults must not disrupt backfill error handling.
      }
      guardCiphertext = true
    }

    if (indexGates.length > 0 && gateQueryEngine) {
      const allowed = await passesSearchTokenIndexGates(target.entityType, indexGates, {
        recordId,
        record: decryptedDoc,
        tenantId,
        organizationId,
        queryEngine: gateQueryEngine,
        executor: db,
      })
      if (!allowed) continue
    }

    const encryptedCustomFields = cfDefsFailed ? null : new Set<string>()
    const multilineCustomFields = new Set<string>(
      multilineCfByRecord.get(rawRecordId) ?? multilineCfByRecord.get(recordId) ?? [],
    )
    if (!cfDefsFailed && defIndex) {
      for (const key of Object.keys(decryptedDoc)) {
        if (!key.startsWith('cf:')) continue
        const bare = key.slice(3)
        const definitions = (defIndex.get(normalizeDefinitionKey(bare)) ?? []).filter(
          (entry) =>
            (entry.tenantId == null || entry.tenantId === tenantId)
            && (entry.organizationId == null || entry.organizationId === organizationId),
        )
        const def = selectDefinitionForRecord(definitions, organizationId, tenantId)
        if (!def) continue
        const normalizedCf = `cf:${bare.toLowerCase()}`
        if (def.encrypted === true && isTenantDataEncryptionEnabled()) encryptedCustomFields!.add(normalizedCf)
        if (def.kind === 'multiline') multilineCustomFields.add(normalizedCf)
      }
    }

    const scopeCacheKey = `${tenantId ?? '__null__'}|${organizationId ?? '__null__'}`
    let baseEncryptedFields = encryptedFieldsByTenant.get(scopeCacheKey)
    if (baseEncryptedFields === undefined) {
      baseEncryptedFields = await resolveEncryptedFieldsForTokenPolicy({
        entityType: target.entityType,
        tenantId,
        organizationId,
        encryption,
        policy,
        em: params.em,
        ...(trxExecutor ? { trx: trxExecutor } : {}),
      })
      encryptedFieldsByTenant.set(scopeCacheKey, baseEncryptedFields)
    }

    let mergedEncryptedFields: Set<string> | null
    if (baseEncryptedFields === null || encryptedCustomFields === null) {
      mergedEncryptedFields = null
    } else {
      mergedEncryptedFields = new Set(baseEncryptedFields)
      for (const cfKey of encryptedCustomFields) {
        mergedEncryptedFields.add(cfKey.startsWith('cf:') ? cfKey : `cf:${cfKey}`)
      }
    }

    prepared.push({
      recordId,
      tenantId,
      organizationId,
      doc: decryptedDoc,
      guardCiphertext,
      encryptedFields: mergedEncryptedFields,
      multilineCustomFields,
    })
  }

  return prepared
}

/**
 * Lock-before-read backfill batch writer shared by the partition scan and final catch-up sweep.
 *
 * Acquires the shared per-record `pg_advisory_xact_lock` in deterministic ascending UUID order
 * BEFORE reading authoritative base/CF/translation rows inside a `READ COMMITTED` transaction,
 * so any live edit, hard delete, soft delete, or zero-token rewrite committed before lock
 * acquisition is visible to the fresh read, while any live shadow mutation arriving after lock
 * acquisition blocks until this transaction commits.
 */
async function backfillLockedCandidateBatch(params: {
  em: EntityManager
  db: Kysely<any>
  targetTable: 'search_tokens_v2' | 'search_tokens'
  target: SourceTarget
  candidateIds: readonly string[]
  tenantFilter?: string | null
  optionalTables: OptionalBackfillTables
  encryption: ReturnType<typeof resolveTenantEncryptionService>
  decryptDoc: ReturnType<typeof createTokenDocDecryptor>['decryptDoc']
  ciphertextGuard: ReturnType<typeof createTokenDocDecryptor>['ciphertextGuard']
  keyDeps: SearchTokenKeyDeps
}): Promise<{ written: number; cleared: number }> {
  const {
    em,
    db,
    targetTable,
    target,
    candidateIds,
    tenantFilter,
    optionalTables,
    encryption,
    decryptDoc,
    ciphertextGuard,
    keyDeps,
  } = params

  const config = resolveSearchConfig()
  if (!config.enabled) return { written: 0, cleared: 0 }

  const validUuidIds: string[] = []
  for (const rawId of candidateIds) {
    const id = normalizeSearchTokenUuid(String(rawId))
    if (isSearchTokenUuid(id)) {
      validUuidIds.push(id)
    } else {
      logNonUuidSearchTokenSkip(target.entityType)
    }
  }
  const sortedIds = Array.from(new Set(validUuidIds)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (!sortedIds.length) return { written: 0, cleared: 0 }

  // Allocate entityTypeId on non-transactional `db` so a rolled-back batch can never poison
  // the process-global dictionary cache with phantom IDs.
  const entityTypeId = await ensureSearchTokenEntityTypeId(db, target.entityType)
  const qualifiedTable = target.schema ? `${target.schema}.${target.tableName}` : target.tableName

  // Pre-warm encrypted-field policy, per-(tenant, org) encryption maps, read DEKs, and HMAC write
  // keys OUTSIDE the transaction so `trx` does not check out nested pool connections or perform
  // KMS/Vault network I/O while holding advisory locks.
  const policy = resolveEntitySearchFieldPolicy(target.entityType)
  const prewarmTenantIds = new Set<string | null>()
  const prewarmScopes = new Map<string, { tenantId: string | null; organizationId: string | null }>()
  const recordPrewarmScope = (tenantId: string | null, organizationId: string | null): void => {
    prewarmTenantIds.add(tenantId)
    prewarmScopes.set(`${tenantId ?? '__null__'}|${organizationId ?? '__null__'}`, { tenantId, organizationId })
  }
  if (target.isGlobal) {
    recordPrewarmScope(null, null)
  } else if (target.hasTenantColumn || target.hasOrganizationColumn) {
    const scopeCols: string[] = []
    if (target.hasTenantColumn) scopeCols.push('tenant_id')
    if (target.hasOrganizationColumn) scopeCols.push('organization_id')
    let scopeQuery = db
      .selectFrom(qualifiedTable as any)
      .select(scopeCols as any)
      .distinct()
      .where('id' as any, 'in', sortedIds)
    if (typeof tenantFilter === 'string' && target.hasTenantColumn) {
      scopeQuery = scopeQuery.where('tenant_id' as any, '=', tenantFilter)
    } else if (tenantFilter === null && target.hasTenantColumn) {
      scopeQuery = scopeQuery.where('tenant_id' as any, 'is', null as any)
    }
    if (target.hasDeletedColumn) {
      scopeQuery = scopeQuery.where('deleted_at' as any, 'is', null as any)
    }
    const scopeRows = await scopeQuery.execute() as Array<{ tenant_id?: unknown; organization_id?: unknown }>
    for (const row of scopeRows) {
      const tenantId = target.hasTenantColumn
        ? (row.tenant_id == null ? null : String(row.tenant_id))
        : (tenantFilter ?? null)
      const organizationId = target.hasOrganizationColumn && row.organization_id != null
        ? String(row.organization_id)
        : null
      recordPrewarmScope(tenantId, organizationId)
    }
    if (!scopeRows.length && tenantFilter !== undefined) {
      recordPrewarmScope(tenantFilter, null)
    }
  } else if (tenantFilter !== undefined) {
    recordPrewarmScope(tenantFilter, null)
  }

  // Fork a batch-scoped EntityManager so policyMemo.ts memoizes pre-warmed encryption policies
  // per batch outside request scope and automatically drops them when the batch finishes.
  const batchEm: EntityManager = typeof (em as { fork?: () => EntityManager })?.fork === 'function'
    ? (em as { fork: () => EntityManager }).fork()
    : em
  const batchEncryption = bindEncryptionServiceToEm(encryption, batchEm)

  const prewarmedEncryptedFields = new Map<string, Set<string> | null>()
  const prewarmedKeySetsByTenant = new Map<string, SearchTokenKeySet>()
  for (const [scopeKey, { tenantId, organizationId }] of prewarmScopes.entries()) {
    const resolvedFields = await resolveEncryptedFieldsForTokenPolicy({
      entityType: target.entityType,
      tenantId,
      organizationId,
      encryption: batchEncryption,
      policy,
    })
    prewarmedEncryptedFields.set(scopeKey, resolvedFields)
  }
  for (const tenantId of prewarmTenantIds) {
    const scopeKey = tenantId ?? '__null__'
    if (encryption && tenantId !== null && typeof encryption.getReadDeks === 'function') {
      try {
        await encryption.getReadDeks(tenantId)
      } catch {
        // Defer read-DEK unavailability errors to decryptDoc inside trx so non-encrypted targets proceed.
      }
    }
    try {
      const keySet = await resolveSearchTokenWriteKeySet({ tenantId }, keyDeps)
      prewarmedKeySetsByTenant.set(scopeKey, keySet)
    } catch {
      // Defer write-key errors until inside trx when tokens are actually written for this tenant.
    }
  }

  if (encryption && typeof encryption.getEncryptedFieldNames === 'function') {
    const isCustomerProfile =
      target.entityType === 'customers:customer_person_profile'
      || target.entityType === 'customers:customer_company_profile'
    const isDocumentSection = target.entityType === 'attachments:attachment_document_section'
    const prewarmPolicy = async (entityId: string, tenantId: string | null, organizationId: string | null) => {
      try {
        await encryption.getEncryptedFieldNames(entityId, tenantId, organizationId, {
          em: batchEm,
          ignoreRuntimeHealth: true,
        })
      } catch {
        // Policy lookup errors are handled fail-closed during decryptDoc / policy resolution.
      }
    }
    for (const { tenantId, organizationId } of prewarmScopes.values()) {
      await prewarmPolicy(target.entityType, tenantId, organizationId)
      if (isCustomerProfile) {
        await prewarmPolicy('customers:customer_entity', tenantId, organizationId)
      }
      if (isDocumentSection) {
        await prewarmPolicy('attachments:attachment_document_extraction', tenantId, organizationId)
        await prewarmPolicy('attachments:attachment_partition', tenantId, organizationId)
        if (organizationId !== null) {
          await prewarmPolicy('attachments:attachment_document_extraction', tenantId, null)
          await prewarmPolicy('attachments:attachment_partition', tenantId, null)
        }
      }
    }
  }

  return await db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (trx) => {
      await acquireSearchTokenShadowLocks(trx, target.entityType, sortedIds)

      let baseQuery = trx
        .selectFrom(qualifiedTable as any)
        .selectAll()
        .where('id' as any, 'in', sortedIds)
      if (typeof tenantFilter === 'string' && target.hasTenantColumn) {
        baseQuery = baseQuery.where('tenant_id' as any, '=', tenantFilter)
      } else if (tenantFilter === null && target.hasTenantColumn) {
        baseQuery = baseQuery.where('tenant_id' as any, 'is', null as any)
      }
      if (target.hasDeletedColumn) {
        baseQuery = baseQuery.where('deleted_at' as any, 'is', null as any)
      }
      const freshRows = await baseQuery.execute() as Array<Record<string, unknown>>

      // Bind gateQueryEngine to `batchEm` + `trx` so shouldIndex gates (e.g. attachment document
      // sections) hit the pre-warmed per-batch policy memo and never check out a second pool
      // connection while holding advisory locks.
      const trxGateQueryEngine = createSearchTokenGateQueryEngine(batchEm, trx, encryption)
      const prepared = await loadBackfillDocsForChunk({
        em: batchEm,
        db: trx,
        target,
        rows: freshRows,
        optionalTables,
        inTransaction: true,
        encryptedFieldsByTenant: prewarmedEncryptedFields,
        encryption: batchEncryption,
        decryptDoc,
        ciphertextGuard,
        gateQueryEngine: trxGateQueryEngine,
      })

      const preservedIds = new Set<string>()
      const itemsWithTokens: Array<{
        recordId: string
        tenantId: string | null
        organizationId: string | null
        tokens: ReturnType<typeof collectNormalizedSearchTokens>
      }> = []
      const fieldNames = new Set<string>()
      const lookupAccessExcludedFields = createAccessExcludedFieldsLookup()

      for (const item of prepared) {
        // Never delete or overwrite existing encrypted-field tokens when ciphertext remains un-decrypted.
        if (item.guardCiphertext && docHasEncryptedPayload(item.doc)) {
          preservedIds.add(item.recordId)
          logger.warn('Skipping search-tokens backfill overwrite for record with un-decrypted ciphertext', {
            entityType: target.entityType,
            recordId: item.recordId,
          })
          continue
        }
        assertCompactEncryptedFieldsResolved(item.encryptedFields, target.entityType)
        const tokens = collectNormalizedSearchTokens({
          entityType: target.entityType,
          recordId: item.recordId,
          tenantId: item.tenantId,
          organizationId: item.organizationId,
          doc: item.doc,
          config,
          guardCiphertext: item.guardCiphertext,
          encryptedFields: item.encryptedFields,
          multilineCustomFields: item.multilineCustomFields,
          accessExcludedFields: await lookupAccessExcludedFields(target.entityType, item.tenantId),
        })
        if (tokens.length > 0) {
          for (const entry of tokens) fieldNames.add(entry.field)
          itemsWithTokens.push({
            recordId: item.recordId,
            tenantId: item.tenantId,
            organizationId: item.organizationId,
            tokens,
          })
        }
      }

      // Allocate missing field IDs on `trx` to avoid nested pool checkout while holding locks;
      // `dictionary.ts` skips process-global caching for transactional executors so rollbacks stay cache-safe.
      const fieldIdMap = fieldNames.size > 0
        ? await ensureSearchTokenFieldIds(trx, fieldNames)
        : new Map<string, number>()

      const keySetByTenant = new Map<string, SearchTokenKeySet>(prewarmedKeySetsByTenant)
      for (const item of itemsWithTokens) {
        const scopeKey = item.tenantId ?? '__null__'
        if (!keySetByTenant.has(scopeKey)) {
          let keySet: SearchTokenKeySet
          try {
            keySet = await resolveSearchTokenWriteKeySet({ tenantId: item.tenantId }, keyDeps)
          } catch (error) {
            if (isEncryptionUnavailableError(error)) {
              throw sanitizeWriteKeyUnavailableError(error)
            }
            throw error
          }
          keySetByTenant.set(scopeKey, keySet)
        }
      }

      const rowsToInsert: CompactSearchTokenRow[] = []
      const writtenIds = new Set<string>()
      for (const item of itemsWithTokens) {
        const keySet = keySetByTenant.get(item.tenantId ?? '__null__')!
        const seen = new Set<string>()
        let itemInserted = false
        for (const { field, token, domain } of item.tokens) {
          const fieldId = fieldIdMap.get(field)
          if (fieldId === undefined) continue
          const keyMaterial = domain === 'encrypted' ? keySet.encrypted : keySet.plaintext
          const { hash, keyVersion } = hashSearchToken(token, keyMaterial)
          const dedupeKey = `${fieldId}|${hash}`
          if (seen.has(dedupeKey)) continue
          seen.add(dedupeKey)
          itemInserted = true
          rowsToInsert.push({
            token_hash: hash,
            tenant_id: item.tenantId,
            organization_id: item.organizationId,
            entity_id: item.recordId,
            entity_type: entityTypeId,
            field: fieldId,
            key_version: keyVersion,
          })
        }
        if (itemInserted) writtenIds.add(item.recordId)
      }

      const idsToDelete = sortedIds.filter((id) => !preservedIds.has(id))
      if (idsToDelete.length > 0) {
        if (typeof tenantFilter === 'string') {
          await sql`
            delete from ${sql.table(targetTable)}
            where entity_type = ${entityTypeId}
              and tenant_id = ${tenantFilter}::uuid
              and entity_id = any(${sql.val(idsToDelete)}::uuid[])
          `.execute(trx)
        } else if (tenantFilter === null) {
          await sql`
            delete from ${sql.table(targetTable)}
            where entity_type = ${entityTypeId}
              and tenant_id is null
              and entity_id = any(${sql.val(idsToDelete)}::uuid[])
          `.execute(trx)
        } else {
          await sql`
            delete from ${sql.table(targetTable)}
            where entity_type = ${entityTypeId}
              and entity_id = any(${sql.val(idsToDelete)}::uuid[])
          `.execute(trx)
        }
      }

      for (const batch of chunkArray(rowsToInsert, INSERT_CHUNK_SIZE)) {
        if (!batch.length) continue
        const payloads = batch.map((row) => ({ ...row, created_at: sql`now()` }))
        await trx.insertInto(targetTable as any).values(payloads as any).execute()
      }

      const clearedCount = idsToDelete.filter((id) => !writtenIds.has(id)).length
      return {
        written: writtenIds.size,
        cleared: clearedCount,
      }
    })
}

async function selectDbNow(db: Kysely<any>): Promise<Date> {
  const result = await sql<{ now: Date | string }>`select now() as now`.execute(db)
  return new Date(result.rows[0]?.now ?? Date.now())
}

export async function getSearchTokensStatus(
  em: EntityManager,
  options?: {
    tenantId?: string | null
    kmsService?: KmsService | null
    encryptionService?: WriteKeyService | null
  },
): Promise<SearchTokensStatusReport> {
  const db = getDb(em)
  const storageMode = await detectSearchTokenStorageMode(db, { forceRefresh: true })
  const [hasShadowTable, hasLegacyTable] = await Promise.all([
    tableExistsInCurrentSchema(db, 'search_tokens_v2'),
    tableExistsInCurrentSchema(db, 'search_tokens_legacy'),
  ])

  const [entityTypeCountRes, fieldCountRes, entityTypeSeqLast, fieldSeqLast] = await Promise.all([
    sql<{ count: string | number; high_water: string | number }>`
      select count(*) as count, greatest(count(*), coalesce(max(id), 0)) as high_water
      from "search_token_entity_types"
    `.execute(db).catch((error) => {
      logger.warn('Failed to count search_token_entity_types for status report', { err: error })
      safeReportTelemetryError(error, { module: 'query_index', code: 'query_index.status_dictionary_count_failed' })
      return { rows: [{ count: 0, high_water: 0 }] }
    }),
    sql<{ count: string | number; high_water: string | number }>`
      select count(*) as count, greatest(count(*), coalesce(max(id), 0)) as high_water
      from "search_token_fields"
    `.execute(db).catch((error) => {
      logger.warn('Failed to count search_token_fields for status report', { err: error })
      safeReportTelemetryError(error, { module: 'query_index', code: 'query_index.status_dictionary_count_failed' })
      return { rows: [{ count: 0, high_water: 0 }] }
    }),
    sql<{ last_value: string | number | null }>`
      select case
        when pg_get_serial_sequence('search_token_entity_types', 'id') is not null
        then pg_sequence_last_value(pg_get_serial_sequence('search_token_entity_types', 'id')::regclass)
        else null
      end as last_value
    `.execute(db).then((res) => Number(res.rows[0]?.last_value ?? 0)).catch((error) => {
      logger.debug('Failed to read search_token_entity_types sequence last_value', { err: error })
      return 0
    }),
    sql<{ last_value: string | number | null }>`
      select case
        when pg_get_serial_sequence('search_token_fields', 'id') is not null
        then pg_sequence_last_value(pg_get_serial_sequence('search_token_fields', 'id')::regclass)
        else null
      end as last_value
    `.execute(db).then((res) => Number(res.rows[0]?.last_value ?? 0)).catch((error) => {
      logger.debug('Failed to read search_token_fields sequence last_value', { err: error })
      return 0
    }),
  ])
  const entityTypeCount = Number(entityTypeCountRes.rows[0]?.count ?? 0)
  const entityTypeHighWater = Math.max(
    Number(entityTypeCountRes.rows[0]?.high_water ?? entityTypeCount),
    Number.isFinite(entityTypeSeqLast) ? entityTypeSeqLast : 0,
  )
  const fieldCount = Number(fieldCountRes.rows[0]?.count ?? 0)
  const fieldHighWater = Math.max(
    Number(fieldCountRes.rows[0]?.high_water ?? fieldCount),
    Number.isFinite(fieldSeqLast) ? fieldSeqLast : 0,
  )

  const stateRows = await db
    .selectFrom('search_token_backfill_state' as any)
    .select(['scope_key' as any, 'entity_type' as any, 'partition_index' as any, 'phase' as any, 'records_processed' as any])
    .execute()
    .catch((error) => {
      logger.warn('Failed to read search_token_backfill_state for status report', { err: error })
      safeReportTelemetryError(error, { module: 'query_index', code: 'query_index.status_backfill_state_failed' })
      return []
    }) as Array<{
      scope_key: string
      entity_type: string | null
      partition_index: number
      phase: string
      records_processed: string | number
    }>

  let phase: SearchTokensBackfillPhase = storageMode === 'compact_v2' ? 'completed' : 'unknown'
  let totalPartitions = 0
  let completedPartitions = 0
  let runningPartitions = 0
  let failedPartitions = 0
  let pendingPartitions = 0
  let processedRows = 0

  for (const row of stateRows) {
    if (row.scope_key === SEARCH_TOKENS_MIGRATION_SENTINEL) {
      if (
        row.phase === 'dual_write'
        || row.phase === 'backfilling'
        || row.phase === 'ready_to_swap'
        || row.phase === 'completed'
      ) {
        phase = row.phase
      }
      continue
    }
    if (row.scope_key.startsWith('rekey:')) continue
    totalPartitions += 1
    processedRows += Number(row.records_processed ?? 0)
    if (row.phase === 'completed') completedPartitions += 1
    else if (row.phase === 'running') runningPartitions += 1
    else if (row.phase === 'failed') failedPartitions += 1
    else pendingPartitions += 1
  }

  const shadowIndexMap = hasShadowTable
    ? await inspectIndexStates(db, SHADOW_INDEX_SPECS.map((spec) => spec.shadowName))
    : new Map<string, { exists: boolean; valid: boolean }>()
  const shadowIndexes = SHADOW_INDEX_SPECS.map((spec) => {
    const info = shadowIndexMap.get(spec.shadowName)
    return {
      name: spec.shadowName,
      exists: info?.exists ?? false,
      valid: info?.valid ?? false,
    }
  })

  const keyVersionTable = storageMode === 'compact_v2'
    ? 'search_tokens'
    : hasShadowTable
      ? 'search_tokens_v2'
      : null
  const keyVersions: SearchTokensStatusReport['keyVersions'] = []
  if (keyVersionTable) {
    const tenantFilter = options?.tenantId !== undefined
      ? options.tenantId === null
        ? sql`where tenant_id is null`
        : sql`where tenant_id = ${options.tenantId}`
      : sql``
    const versionResult = await sql<{
      tenant_id: string | null
      key_version: number
      row_count: string | number
    }>`
      select tenant_id::text as tenant_id, key_version, count(*) as row_count
      from ${sql.table(keyVersionTable)}
      ${tenantFilter}
      group by tenant_id, key_version
      order by tenant_id nulls first, key_version asc
    `.execute(db).catch((err) => {
      logger.warn('Failed to read search_tokens key version counts', { err, table: keyVersionTable, tenantId: options?.tenantId })
      safeReportTelemetryError(err, { module: 'query_index', code: 'query_index.status_key_versions_failed' })
      return { rows: [] }
    })

    for (const row of versionResult.rows) {
      keyVersions.push({
        tenantId: row.tenant_id ?? null,
        keyVersion: Number(row.key_version),
        rowCount: Number(row.row_count),
      })
    }
  }

  let keyVersionCollisionWithOldKey = false
  try {
    const kmsService = options?.kmsService ?? createKmsService()
    const encryption = resolveTenantEncryptionService(em as any)
    const effectiveEncryption = options?.encryptionService !== undefined
      ? options.encryptionService
      : (options?.kmsService ? null : encryption)
    const keyDeps: SearchTokenKeyDeps = effectiveEncryption
      ? { encryptionService: effectiveEncryption, kmsService }
      : { kmsService }

    const scopesToCheck: Array<string | null> = options?.tenantId !== undefined
      ? [options.tenantId]
      : Array.from(new Set<string | null>([null, ...keyVersions.map((entry) => entry.tenantId)]))

    for (const scopeTenantId of scopesToCheck) {
      try {
        const readKeys = await resolveSearchTokenReadKeys(
          { tenantId: scopeTenantId },
          keyDeps,
          { domains: ['plaintext'] },
        )
        if (readKeys.length > 1) {
          const activeKey = readKeys[0]!
          if (readKeys.some((candidate) => !candidate.key.equals(activeKey.key) && candidate.keyVersion === activeKey.keyVersion)) {
            keyVersionCollisionWithOldKey = true
            break
          }
        }
      } catch (error) {
        logger.warn('Failed to inspect search_tokens read keys for key-version collision check', {
          tenantId: scopeTenantId,
          err: error,
        })
        safeReportTelemetryError(error, {
          module: 'query_index',
          code: 'query_index.status_key_collision_check_failed',
          attributes: scopeTenantId ? { tenantId: scopeTenantId } : undefined,
        })
      }
    }
  } catch (error) {
    logger.warn('Failed to resolve KMS/encryption services for key-version collision check', { err: error })
    safeReportTelemetryError(error, {
      module: 'query_index',
      code: 'query_index.status_key_collision_setup_failed',
    })
  }

  return {
    storageMode,
    phase,
    tables: {
      hasShadowTable,
      hasLegacyTable,
    },
    dictionary: {
      entityTypes: {
        count: entityTypeCount,
        capacity: SEARCH_TOKEN_DICTIONARY_MAX_ID,
        warning: entityTypeHighWater >= SEARCH_TOKEN_DICTIONARY_WARN_THRESHOLD,
      },
      fields: {
        count: fieldCount,
        capacity: SEARCH_TOKEN_FIELD_DICTIONARY_MAX_ID,
        warning: fieldHighWater >= SEARCH_TOKEN_FIELD_DICTIONARY_WARN_THRESHOLD,
      },
    },
    shadowIndexes,
    backfill: {
      totalPartitions,
      completedPartitions,
      runningPartitions,
      failedPartitions,
      pendingPartitions,
      processedRows,
    },
    keyVersions,
    keyVersionCollisionWithOldKey,
  }
}

export async function backfillSearchTokens(
  em: EntityManager,
  options: BackfillSearchTokensOptions = {},
): Promise<BackfillSearchTokensResult> {
  const partitions = clampPositiveInt(options.partitions, SEARCH_TOKENS_DEFAULT_PARTITIONS, 1, SEARCH_TOKENS_MAX_PARTITIONS)
  const targetPartitionIndex = validatePartitionIndex(options.partitionIndex, partitions)
  const batchSize = clampPositiveInt(options.batchSize, SEARCH_TOKENS_DEFAULT_BACKFILL_BATCH, 1)

  if (!resolveSearchConfig().enabled) {
    logger.info('Skipping search-tokens backfill because search tokens are disabled (OM_SEARCH_ENABLED=false)')
    return {
      storageMode: 'compact_v2',
      targetTable: 'search_tokens',
      entitiesProcessed: 0,
      rowsScanned: 0,
      rowsWritten: 0,
      rowsCleared: 0,
      catchUpRowsScanned: 0,
      indexesBuilt: false,
      skippedReason: 'search-disabled',
    }
  }

  const db = getDb(em)
  const kmsService = options.kmsService ?? createKmsService()
  assertSearchTokenKeyConfigured(kmsService)

  const storageMode = await detectSearchTokenStorageMode(db, { forceRefresh: true })
  const hasShadowTable = await tableExistsInCurrentSchema(db, 'search_tokens_v2')
  let targetTable: 'search_tokens_v2' | 'search_tokens'
  if (storageMode === 'legacy_v1_with_shadow' && hasShadowTable) {
    targetTable = 'search_tokens_v2'
  } else if (storageMode === 'compact_v2') {
    if (!options.force) {
      throw new Error(
        '[internal] search_tokens is already in compact_v2 mode; pass --force to rebuild compact tokens in place or use search-tokens:rekey for key rotation.',
      )
    }
    targetTable = 'search_tokens'
  } else {
    throw new Error(
      '[internal] search_tokens_v2 shadow table does not exist. Run database migrations before running search-tokens:backfill.',
    )
  }

  const encryption = resolveTenantEncryptionService(em as any)
  const effectiveEncryption = options.encryptionService !== undefined
    ? options.encryptionService
    : (options.kmsService ? null : encryption)
  const keyDeps: SearchTokenKeyDeps = effectiveEncryption
    ? { encryptionService: effectiveEncryption, kmsService }
    : { kmsService }

  // Ensure the system search-token key is provisioned on Vault / explicit KMS drivers
  // before scanning platform-wide global entities (`tenant_id IS NULL`), unless an explicit
  // instance key override is configured.
  const hasExplicitInstanceKey = Boolean(process.env.OM_SEARCH_TOKEN_INSTANCE_KEY?.trim())
  const kmsMode = describeKmsMode(kmsService)
  if (!hasExplicitInstanceKey && (kmsMode === 'vault' || kmsMode === 'vault+env-fallback' || kmsMode.startsWith('driver:'))) {
    try {
      await resolveWriteDek(kmsService, SEARCH_TOKEN_SYSTEM_KEY_ID, { createIfMissing: true })
    } catch (error) {
      logger.warn('Could not pre-provision system search-token DEK via KMS; continuing with configured fallback', {
        err: error,
      })
      try {
        reportTelemetryError(error, {
          module: 'query_index',
          code: 'query_index.backfill_system_key_provision_failed',
        })
      } catch {
        // Telemetry faults must never fail backfill startup.
      }
    }
  }

  const targets = await resolveTargetEntities(em, {
    entityType: options.entityType,
    tenantId: options.tenantId,
  })

  const nowDb = await selectDbNow(db)
  let backfillStartedAt = nowDb
  if (targetTable === 'search_tokens_v2') {
    const existingSentinel = await db
      .selectFrom('search_token_backfill_state' as any)
      .select(['phase' as any, 'started_at' as any])
      .where('scope_key' as any, '=', SEARCH_TOKENS_MIGRATION_SENTINEL)
      .executeTakeFirst() as { phase: string; started_at: Date | string | null } | undefined
    const isFreshRun =
      options.force === true
      || options.resume === false
      || !existingSentinel
      || existingSentinel.phase === 'dual_write'
      || existingSentinel.phase === 'completed'
    if (!isFreshRun && existingSentinel?.started_at) {
      const parsed = existingSentinel.started_at instanceof Date
        ? existingSentinel.started_at
        : new Date(String(existingSentinel.started_at))
      if (!Number.isNaN(parsed.getTime())) {
        backfillStartedAt = parsed
      }
    }
    await upsertBackfillStateRow(db, {
      entityType: SEARCH_TOKENS_MIGRATION_SENTINEL,
      partitionIndex: 0,
      phase: 'backfilling',
      status: 'running',
      startedAt: backfillStartedAt,
      updateStartedAt: isFreshRun,
      completedAt: null,
      lastError: null,
    })
  }

  const dekKeyCache = new Map<string | null, string | null>()
  const { decryptDoc, ciphertextGuard } = createTokenDocDecryptor(encryption, dekKeyCache, {
    throwOnEncryptionUnavailable: true,
  })
  // Pre-check optional metadata tables ONCE before entering READ COMMITTED transactions so
  // missing tables (e.g. isolated test schemas without entity_translations) never trigger PG 25P02.
  const optionalTables = await detectOptionalBackfillTables(db)

  let rowsScanned = 0
  let rowsWritten = 0
  let rowsCleared = 0
  let catchUpRowsScanned = 0

  const resettingAnyTargetCursor = options.resume === false || options.force === true

  for (const target of targets) {
    const qualifiedTable = target.schema ? `${target.schema}.${target.tableName}` : target.tableName

    // When resetting cursors (`--force` or `--resume=false`), clear prior partition rows for this
    // scope so changing `--partitions` or recovering from a failed tenant-scoped run cannot strand
    // stale incomplete partition rows.
    if (resettingAnyTargetCursor) {
      let clearPartitionsQuery = db
        .deleteFrom('search_token_backfill_state' as any)
        .where('scope_key' as any, '<>', SEARCH_TOKENS_MIGRATION_SENTINEL)
        .where('scope_key' as any, 'not like', 'rekey:%')
        .where('entity_type' as any, '=', target.entityType)
      if (targetPartitionIndex !== undefined) {
        clearPartitionsQuery = clearPartitionsQuery.where(
          'scope_key' as any,
          '=',
          buildBackfillScopeKey(target.entityType, targetPartitionIndex, partitions, options.tenantId),
        )
      } else if (typeof options.tenantId === 'string') {
        clearPartitionsQuery = clearPartitionsQuery.where('tenant_id' as any, '=', options.tenantId)
      } else if (options.tenantId === null) {
        clearPartitionsQuery = clearPartitionsQuery
          .where('tenant_id' as any, 'is', null as any)
          .where('scope_key' as any, 'like', '%#t:null')
      }
      await clearPartitionsQuery.execute()
    }

    const partitionIndices = targetPartitionIndex !== undefined
      ? [targetPartitionIndex]
      : Array.from({ length: partitions }, (_, idx) => idx)

    for (const partitionIndex of partitionIndices) {
      const scopeKey = buildBackfillScopeKey(target.entityType, partitionIndex, partitions, options.tenantId)
      const existingState = await db
        .selectFrom('search_token_backfill_state' as any)
        .select(['last_entity_id' as any, 'records_processed' as any, 'phase' as any])
        .where('scope_key' as any, '=', scopeKey)
        .executeTakeFirst() as {
          last_entity_id: string | null
          records_processed: string | number
          phase: string
        } | undefined

      if (existingState?.phase === 'completed' && !options.force) {
        continue
      }

      const resettingCursor = options.resume === false || options.force === true
      let scanCursor: string | null =
        !resettingCursor && existingState?.last_entity_id
          ? String(existingState.last_entity_id)
          : null
      let lastUuidCursor: string | null = scanCursor && isSearchTokenUuid(scanCursor) ? scanCursor : null
      let partitionProcessed =
        !resettingCursor && existingState?.records_processed
          ? Number(existingState.records_processed)
          : 0

      await upsertBackfillStateRow(db, {
        scopeKey,
        entityType: target.entityType,
        partitionIndex,
        partitionCount: partitions,
        tenantId: options.tenantId,
        phase: targetTable === 'search_tokens_v2' ? 'backfilling' : 'completed',
        lastEntityId: lastUuidCursor,
        resetCursor: resettingCursor,
        processedRows: partitionProcessed,
        status: 'running',
        startedAt: 'now',
        completedAt: null,
        lastError: null,
      })

      try {
        while (true) {
          let query = db
            .selectFrom(qualifiedTable as any)
            .select(['id' as any])
            .orderBy(target.idIsUuid ? ('id' as any) : sql`"id"::text`, 'asc')
            .limit(batchSize)

          if (scanCursor !== null) {
            query = target.idIsUuid
              ? query.where('id' as any, '>', scanCursor)
              : query.where(sql<boolean>`"id"::text > ${scanCursor}`)
          }
          if (typeof options.tenantId === 'string' && target.hasTenantColumn) {
            query = query.where('tenant_id' as any, '=', options.tenantId)
          } else if (options.tenantId === null && target.hasTenantColumn) {
            query = query.where('tenant_id' as any, 'is', null as any)
          }
          if (target.hasDeletedColumn) {
            query = query.where('deleted_at' as any, 'is', null as any)
          }
          if (partitions > 1) {
            query = query.where(sql<boolean>`mod(abs(hashtext("id"::text)::bigint), ${partitions}) = ${partitionIndex}`)
          }

          const idRows = await query.execute() as Array<{ id: unknown }>
          if (!idRows.length) break

          const candidateIds = idRows.map((row) => String(row.id))
          const lastId = candidateIds[candidateIds.length - 1]!

          await options.onCandidatesEnumerated?.({
            entityType: target.entityType,
            phase: 'partition',
            partitionIndex,
            candidateIds,
          })

          const writeResult = await backfillLockedCandidateBatch({
            em,
            db,
            targetTable,
            target,
            candidateIds,
            tenantFilter: options.tenantId,
            optionalTables,
            encryption,
            decryptDoc,
            ciphertextGuard,
            keyDeps,
          })

          rowsScanned += candidateIds.length
          rowsWritten += writeResult.written
          rowsCleared += writeResult.cleared
          partitionProcessed += candidateIds.length
          scanCursor = lastId
          if (isSearchTokenUuid(lastId)) lastUuidCursor = lastId

          // Checkpoint only after the lock-before-read batch transaction has committed.
          await upsertBackfillStateRow(db, {
            scopeKey,
            entityType: target.entityType,
            partitionIndex,
            partitionCount: partitions,
            tenantId: options.tenantId,
            phase: targetTable === 'search_tokens_v2' ? 'backfilling' : 'completed',
            lastEntityId: lastUuidCursor,
            processedRows: partitionProcessed,
            status: 'running',
            completedAt: null,
            lastError: null,
          })

          options.onProgress?.({
            entityType: target.entityType,
            partitionIndex,
            processed: partitionProcessed,
          })

          if (idRows.length < batchSize) break
        }

        await upsertBackfillStateRow(db, {
          scopeKey,
          entityType: target.entityType,
          partitionIndex,
          partitionCount: partitions,
          tenantId: options.tenantId,
          phase: targetTable === 'search_tokens_v2' ? 'backfilling' : 'completed',
          lastEntityId: lastUuidCursor,
          processedRows: partitionProcessed,
          status: 'completed',
          completedAt: 'now',
          lastError: null,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await upsertBackfillStateRow(db, {
          scopeKey,
          entityType: target.entityType,
          partitionIndex,
          partitionCount: partitions,
          tenantId: options.tenantId,
          phase: targetTable === 'search_tokens_v2' ? 'backfilling' : 'completed',
          lastEntityId: lastUuidCursor,
          processedRows: partitionProcessed,
          status: 'failed',
          completedAt: null,
          lastError: message.slice(0, 1000),
        }).catch(() => undefined)
        throw error
      }
    }
  }

  // Bounded keyset-paginated final catch-up sweep for entities modified or soft-deleted
  // since backfillStartedAt, using the same lock-before-read protocol.
  if (targetTable === 'search_tokens_v2') {
    for (const target of targets) {
      if (!target.hasUpdatedAtColumn && !target.hasDeletedColumn) continue
      const qualifiedTable = target.schema ? `${target.schema}.${target.tableName}` : target.tableName
      let catchUpCursor: string | null = null
      while (true) {
        let query = db
          .selectFrom(qualifiedTable as any)
          .select(['id' as any])
          .orderBy(target.idIsUuid ? ('id' as any) : sql`"id"::text`, 'asc')
          .limit(batchSize)

        if (target.hasUpdatedAtColumn && target.hasDeletedColumn) {
          query = query.where((eb: any) => eb.or([
            eb('updated_at', '>=', backfillStartedAt),
            eb('deleted_at', '>=', backfillStartedAt),
          ]))
        } else if (target.hasUpdatedAtColumn) {
          query = query.where('updated_at' as any, '>=', backfillStartedAt)
        } else {
          query = query.where('deleted_at' as any, '>=', backfillStartedAt)
        }

        if (catchUpCursor !== null) {
          query = target.idIsUuid
            ? query.where('id' as any, '>', catchUpCursor)
            : query.where(sql<boolean>`"id"::text > ${catchUpCursor}`)
        }
        if (typeof options.tenantId === 'string' && target.hasTenantColumn) {
          query = query.where('tenant_id' as any, '=', options.tenantId)
        } else if (options.tenantId === null && target.hasTenantColumn) {
          query = query.where('tenant_id' as any, 'is', null as any)
        }
        if (partitions > 1 && targetPartitionIndex !== undefined) {
          query = query.where(sql<boolean>`mod(abs(hashtext("id"::text)::bigint), ${partitions}) = ${targetPartitionIndex}`)
        }

        const idRows = await query.execute() as Array<{ id: unknown }>
        if (!idRows.length) break
        const candidateIds = idRows.map((row) => String(row.id))
        catchUpCursor = candidateIds[candidateIds.length - 1]!
        catchUpRowsScanned += candidateIds.length

        await options.onCandidatesEnumerated?.({
          entityType: target.entityType,
          phase: 'catch_up',
          partitionIndex: targetPartitionIndex ?? null,
          candidateIds,
        })

        const writeResult = await backfillLockedCandidateBatch({
          em,
          db,
          targetTable,
          target,
          candidateIds,
          tenantFilter: options.tenantId,
          optionalTables,
          encryption,
          decryptDoc,
          ciphertextGuard,
          keyDeps,
        })
        rowsWritten += writeResult.written
        rowsCleared += writeResult.cleared
        if (idRows.length < batchSize) break
      }
    }
  }

  const isScopedBackfill =
    Boolean(options.entityType)
    || options.tenantId !== undefined
    || (targetPartitionIndex !== undefined && partitions > 1)
  let indexesBuilt = false
  if (targetTable === 'search_tokens_v2' && options.skipIndexes !== true && !isScopedBackfill) {
    await buildSearchTokenIndexes(em, { concurrently: true })
    indexesBuilt = true
  }

  return {
    storageMode,
    targetTable,
    entitiesProcessed: targets.length,
    rowsScanned,
    rowsWritten,
    rowsCleared,
    catchUpRowsScanned,
    indexesBuilt,
  }
}

async function assertBackfillCompleteForCutover(
  em: EntityManager,
  db: Kysely<any>,
  actionLabel: string,
): Promise<void> {
  const sentinel = await db
    .selectFrom('search_token_backfill_state' as any)
    .select(['phase' as any])
    .where('scope_key' as any, '=', SEARCH_TOKENS_MIGRATION_SENTINEL)
    .executeTakeFirst() as { phase: string } | undefined
  if (!sentinel || (sentinel.phase !== 'backfilling' && sentinel.phase !== 'ready_to_swap')) {
    throw new Error(
      `[internal] Cannot ${actionLabel}: migration phase is "${sentinel?.phase ?? 'missing'}". Run search-tokens:backfill first.`,
    )
  }

  const partitionRows = await db
    .selectFrom('search_token_backfill_state' as any)
    .select(['scope_key' as any, 'entity_type' as any, 'tenant_id' as any, 'partition_index' as any, 'partition_count' as any, 'phase' as any])
    .where('scope_key' as any, '<>', SEARCH_TOKENS_MIGRATION_SENTINEL)
    .where('scope_key' as any, 'not like', 'rekey:%')
    .execute() as Array<{
      scope_key: string
      entity_type: string | null
      tenant_id: string | null
      partition_index: number
      partition_count: number
      phase: string
    }>

  const incompletePartitions = partitionRows.filter((row) => row.phase === 'running' || row.phase === 'failed')
  if (incompletePartitions.length > 0) {
    const summary = incompletePartitions.slice(0, 5).map((p) => `${p.scope_key}:${p.phase}`).join(', ')
    throw new Error(
      `[internal] Cannot ${actionLabel} while backfill partitions are incomplete (${summary}). Complete or resume search-tokens:backfill first.`,
    )
  }

  const requiredTargets = await resolveTargetEntities(em, {})
  if (requiredTargets.length === 0) return

  const completedByEntity = new Map<string, Set<string>>()
  const expectedCountByEntity = new Map<string, number>()
  for (const row of partitionRows) {
    if (
      row.phase !== 'completed'
      || !row.entity_type
      || row.tenant_id !== null
      || row.scope_key.includes('#t:')
    ) continue
    let set = completedByEntity.get(row.entity_type)
    if (!set) {
      set = new Set<string>()
      completedByEntity.set(row.entity_type, set)
    }
    const pCount = Number(row.partition_count ?? 1)
    const pIdx = Number(row.partition_index ?? 0)
    set.add(`${pIdx}/${pCount}`)
    expectedCountByEntity.set(row.entity_type, Math.max(expectedCountByEntity.get(row.entity_type) ?? 0, pCount))
  }

  const missingEntities: string[] = []
  for (const target of requiredTargets) {
    const completed = completedByEntity.get(target.entityType)
    const expectedCount = expectedCountByEntity.get(target.entityType) ?? 0
    if (!completed || expectedCount < 1) {
      missingEntities.push(target.entityType)
      continue
    }
    let allPartitionsPresent = true
    for (let idx = 0; idx < expectedCount; idx += 1) {
      if (!completed.has(`${idx}/${expectedCount}`)) {
        allPartitionsPresent = false
        break
      }
    }
    if (!allPartitionsPresent) {
      missingEntities.push(target.entityType)
    }
  }

  if (missingEntities.length > 0) {
    const summary = missingEntities.slice(0, 5).join(', ')
    const extra = missingEntities.length > 5 ? ` (+${missingEntities.length - 5} more)` : ''
    throw new Error(
      `[internal] Cannot ${actionLabel}: unscoped backfill has not completed for all target entities (missing: ${summary}${extra}). Run a full search-tokens:backfill first.`,
    )
  }
}

export async function buildSearchTokenIndexes(
  em: EntityManager,
  options: BuildSearchTokenIndexesOptions = {},
): Promise<BuildSearchTokenIndexesResult> {
  const db = getDb(em)
  const concurrently = options.concurrently !== false

  const hasShadow = await tableExistsInCurrentSchema(db, 'search_tokens_v2')
  if (!hasShadow) {
    throw new Error('[internal] Cannot build shadow indexes: table search_tokens_v2 does not exist.')
  }

  await assertBackfillCompleteForCutover(em, db, 'build shadow indexes')

  const indexStates = await inspectIndexStates(db, SHADOW_INDEX_SPECS.map((spec) => spec.shadowName))
  const invalidStubsDropped: string[] = []
  const indexesBuilt: string[] = []

  for (const spec of SHADOW_INDEX_SPECS) {
    const state = indexStates.get(spec.shadowName)
    if (state?.exists && state.valid) {
      continue
    }
    const concurrentlySql = concurrently ? ' CONCURRENTLY' : ''
    if (state?.exists && !state.valid) {
      // Drop invalid build stub using the configured concurrency mode.
      await sql.raw(`DROP INDEX${concurrentlySql} IF EXISTS "${spec.shadowName}"`).execute(db)
      invalidStubsDropped.push(spec.shadowName)
    }
    await sql.raw(
      `CREATE INDEX${concurrentlySql} IF NOT EXISTS "${spec.shadowName}" ON "search_tokens_v2" ${spec.definition}`,
    ).execute(db)
    indexesBuilt.push(spec.shadowName)
  }

  const verifiedStates = await inspectIndexStates(db, SHADOW_INDEX_SPECS.map((spec) => spec.shadowName))
  for (const spec of SHADOW_INDEX_SPECS) {
    const verified = verifiedStates.get(spec.shadowName)
    if (!verified?.exists || !verified.valid) {
      throw new Error(
        `[internal] Shadow index "${spec.shadowName}" is missing or invalid after build; re-run search-tokens:build-indexes.`,
      )
    }
  }

  await sql.raw('ANALYZE "search_tokens_v2"').execute(db)

  await upsertBackfillStateRow(db, {
    entityType: SEARCH_TOKENS_MIGRATION_SENTINEL,
    partitionIndex: 0,
    phase: 'ready_to_swap',
    status: 'completed',
    completedAt: 'now',
    lastError: null,
  })

  return {
    indexesBuilt,
    invalidStubsDropped,
    phase: 'ready_to_swap',
  }
}

export async function swapSearchTokensTables(
  em: EntityManager,
  options: SwapSearchTokensOptions = {},
): Promise<SwapSearchTokensResult> {
  const db = getDb(em)
  const lockTimeoutMs = clampPositiveInt(options.lockTimeoutMs, SEARCH_TOKENS_DEFAULT_LOCK_TIMEOUT_MS, 100)
  const retries = clampPositiveInt(options.retries, SEARCH_TOKENS_DEFAULT_SWAP_RETRIES, 1)

  const storageMode = await detectSearchTokenStorageMode(db, { forceRefresh: true })
  if (storageMode !== 'legacy_v1_with_shadow') {
    throw new Error(
      `[internal] Cannot swap search_tokens tables: expected storageMode "legacy_v1_with_shadow" but found "${storageMode}".`,
    )
  }

  await assertBackfillCompleteForCutover(em, db, 'swap search_tokens tables')

  const sentinel = await db
    .selectFrom('search_token_backfill_state' as any)
    .select(['phase' as any])
    .where('scope_key' as any, '=', SEARCH_TOKENS_MIGRATION_SENTINEL)
    .executeTakeFirst() as { phase: string } | undefined
  if (sentinel?.phase !== 'ready_to_swap') {
    throw new Error(
      `[internal] Cannot swap search_tokens tables: migration phase is "${sentinel?.phase ?? 'missing'}", expected "ready_to_swap". Run search-tokens:build-indexes first.`,
    )
  }

  const hasLegacy = await tableExistsInCurrentSchema(db, 'search_tokens_legacy')
  if (hasLegacy) {
    throw new Error(
      '[internal] Cannot swap search_tokens tables: "search_tokens_legacy" already exists. Drop or archive it before swapping.',
    )
  }

  const indexStates = await inspectIndexStates(db, SHADOW_INDEX_SPECS.map((spec) => spec.shadowName))
  for (const spec of SHADOW_INDEX_SPECS) {
    const state = indexStates.get(spec.shadowName)
    if (!state?.exists || !state.valid) {
      throw new Error(
        `[internal] Cannot swap search_tokens tables: required index "${spec.shadowName}" is missing or invalid.`,
      )
    }
  }

  let attempts = 0
  let lastError: unknown = null
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    attempts = attempt
    try {
      await db.transaction().execute(async (trx) => {
        await sql.raw(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`).execute(trx)
        await sql.raw('LOCK TABLE "search_tokens", "search_tokens_v2" IN ACCESS EXCLUSIVE MODE').execute(trx)

        // Verify RLS and custom user-trigger parity before renaming (fail closed on mismatch),
        // and copy any missing non-owner DML GRANTs from search_tokens onto search_tokens_v2.
        const relMetaRes = await sql<{
          relname: string
          relrowsecurity: boolean
          relforcerowsecurity: boolean
          has_acl: boolean
        }>`
          select
            c.relname,
            c.relrowsecurity,
            c.relforcerowsecurity,
            (c.relacl is not null) as has_acl
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where n.nspname = current_schema()
            and c.relname in ('search_tokens', 'search_tokens_v2')
            and c.relkind = 'r'
        `.execute(trx)
        const oldMeta = relMetaRes.rows.find((row) => row.relname === 'search_tokens')
        const newMeta = relMetaRes.rows.find((row) => row.relname === 'search_tokens_v2')
        if (!oldMeta || !newMeta) {
          throw new Error(
            '[internal] Cannot swap search_tokens tables: expected both "search_tokens" and "search_tokens_v2" in current schema.',
          )
        }
        if (
          Boolean(oldMeta.relrowsecurity) !== Boolean(newMeta.relrowsecurity)
          || Boolean(oldMeta.relforcerowsecurity) !== Boolean(newMeta.relforcerowsecurity)
        ) {
          throw new Error(
            `[internal] Cannot swap search_tokens tables: row-level security settings differ between "search_tokens" ` +
            `(rls=${Boolean(oldMeta.relrowsecurity)}, force=${Boolean(oldMeta.relforcerowsecurity)}) and "search_tokens_v2" ` +
            `(rls=${Boolean(newMeta.relrowsecurity)}, force=${Boolean(newMeta.relforcerowsecurity)}). ` +
            `Replicate RLS configuration onto "search_tokens_v2" before swapping.`,
          )
        }

        const policyRes = await sql<{
          relname: string
          polname: string
          polcmd: string
          polpermissive: boolean
          polroles: string
          qual: string | null
          with_check: string | null
        }>`
          select
            c.relname,
            p.polname,
            p.polcmd::text as polcmd,
            p.polpermissive,
            coalesce(
              (
                select string_agg(
                  case when role_oid = 0 then 'PUBLIC' else coalesce(r.rolname, role_oid::text) end,
                  ',' order by case when role_oid = 0 then 'PUBLIC' else coalesce(r.rolname, role_oid::text) end
                )
                from unnest(p.polroles) as role_oid
                left join pg_catalog.pg_roles r on r.oid = role_oid
              ),
              ''
            ) as polroles,
            pg_catalog.pg_get_expr(p.polqual, p.polrelid) as qual,
            pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) as with_check
          from pg_catalog.pg_policy p
          join pg_catalog.pg_class c on c.oid = p.polrelid
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where n.nspname = current_schema()
            and c.relname in ('search_tokens', 'search_tokens_v2')
          order by c.relname, p.polname
        `.execute(trx)
        const serializePolicies = (relname: string) =>
          policyRes.rows
            .filter((row) => row.relname === relname)
            .map((row) => JSON.stringify([
              row.polname,
              row.polcmd,
              Boolean(row.polpermissive),
              row.polroles,
              row.qual ?? null,
              row.with_check ?? null,
            ]))
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        const oldPolicies = serializePolicies('search_tokens')
        const newPolicies = serializePolicies('search_tokens_v2')
        if (
          oldPolicies.length !== newPolicies.length
          || oldPolicies.some((entry, idx) => entry !== newPolicies[idx])
        ) {
          throw new Error(
            `[internal] Cannot swap search_tokens tables: RLS policies differ between "search_tokens" ` +
            `(${oldPolicies.length} policy/policies) and "search_tokens_v2" (${newPolicies.length} policy/policies). ` +
            `Replicate identical RLS policies onto "search_tokens_v2" before swapping.`,
          )
        }

        const triggerRes = await sql<{ relname: string; tgname: string }>`
          select c.relname, t.tgname
          from pg_catalog.pg_trigger t
          join pg_catalog.pg_class c on c.oid = t.tgrelid
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where n.nspname = current_schema()
            and c.relname in ('search_tokens', 'search_tokens_v2')
            and c.relkind = 'r'
            and not t.tgisinternal
          order by c.relname, t.tgname
        `.execute(trx)
        const oldTriggers = triggerRes.rows.filter((r) => r.relname === 'search_tokens').map((r) => r.tgname)
        const newTriggers = triggerRes.rows.filter((r) => r.relname === 'search_tokens_v2').map((r) => r.tgname)
        if (
          oldTriggers.length !== newTriggers.length
          || oldTriggers.some((name, idx) => name !== newTriggers[idx])
        ) {
          throw new Error(
            `[internal] Cannot swap search_tokens tables: custom trigger mismatch between "search_tokens" ` +
            `([${oldTriggers.join(', ')}]) and "search_tokens_v2" ([${newTriggers.join(', ')}]). ` +
            `Replicate custom triggers onto "search_tokens_v2" before swapping.`,
          )
        }

        if (oldMeta.has_acl) {
          await sql.raw(`
            do $$
            declare
              v_old_owner oid;
              v_old_acl aclitem[];
              v_new_owner oid;
              v_new_acl aclitem[];
              v_rec record;
              v_grantee_sql text;
              v_grant_opt text;
            begin
              select c.relowner, c.relacl
                into v_old_owner, v_old_acl
              from pg_catalog.pg_class c
              join pg_catalog.pg_namespace n on n.oid = c.relnamespace
              where n.nspname = current_schema()
                and c.relname = 'search_tokens'
                and c.relkind = 'r';

              select c.relowner, c.relacl
                into v_new_owner, v_new_acl
              from pg_catalog.pg_class c
              join pg_catalog.pg_namespace n on n.oid = c.relnamespace
              where n.nspname = current_schema()
                and c.relname = 'search_tokens_v2'
                and c.relkind = 'r';

              if v_old_acl is null or coalesce(array_length(v_old_acl, 1), 0) = 0 then
                return;
              end if;

              for v_rec in
                select
                  old_acl.grantee,
                  r.rolname,
                  old_acl.privilege_type,
                  bool_or(old_acl.is_grantable) as is_grantable
                from aclexplode(v_old_acl) as old_acl
                left join pg_catalog.pg_roles r on r.oid = old_acl.grantee
                where old_acl.grantee <> v_old_owner
                  and old_acl.grantee <> v_new_owner
                  and old_acl.privilege_type in ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
                  and (old_acl.grantee = 0 or r.rolname is not null)
                  and (
                    v_new_acl is null
                    or coalesce(array_length(v_new_acl, 1), 0) = 0
                    or not exists (
                      select 1
                      from aclexplode(v_new_acl) as new_acl
                      where new_acl.grantee = old_acl.grantee
                        and new_acl.privilege_type = old_acl.privilege_type
                        and (not old_acl.is_grantable or new_acl.is_grantable)
                    )
                  )
                group by old_acl.grantee, r.rolname, old_acl.privilege_type
              loop
                if v_rec.grantee = 0 then
                  v_grantee_sql := 'PUBLIC';
                else
                  v_grantee_sql := format('%I', v_rec.rolname);
                end if;
                v_grant_opt := case when v_rec.is_grantable then ' WITH GRANT OPTION' else '' end;
                execute format(
                  'GRANT %s ON TABLE %I.%I TO %s%s',
                  v_rec.privilege_type,
                  current_schema(),
                  'search_tokens_v2',
                  v_grantee_sql,
                  v_grant_opt
                );
              end loop;
            end $$;
          `).execute(trx)
        }

        await sql.raw('ALTER TABLE "search_tokens" RENAME TO "search_tokens_legacy"').execute(trx)

        const pkCheck = await sql<{ exists: boolean }>`
          select exists (
            select 1
            from pg_catalog.pg_constraint con
            join pg_catalog.pg_class rel on rel.oid = con.conrelid
            join pg_catalog.pg_namespace nsp on nsp.oid = rel.relnamespace
            where nsp.nspname = current_schema()
              and rel.relname = 'search_tokens_legacy'
              and con.conname = 'search_tokens_pkey'
          ) as exists
        `.execute(trx)
        if (pkCheck.rows[0]?.exists) {
          await sql.raw(
            'ALTER TABLE "search_tokens_legacy" RENAME CONSTRAINT "search_tokens_pkey" TO "search_tokens_legacy_pkey"',
          ).execute(trx)
        }

        for (const rename of LEGACY_NON_PK_INDEX_RENAMES) {
          await sql.raw(
            `ALTER INDEX IF EXISTS "${rename.oldName}" RENAME TO "${rename.legacyName}"`,
          ).execute(trx)
        }

        await sql.raw('ALTER TABLE "search_tokens_v2" RENAME TO "search_tokens"').execute(trx)
        for (const spec of SHADOW_INDEX_SPECS) {
          await sql.raw(
            `ALTER INDEX "${spec.shadowName}" RENAME TO "${spec.canonicalName}"`,
          ).execute(trx)
        }

        await upsertBackfillStateRow(trx, {
          entityType: SEARCH_TOKENS_MIGRATION_SENTINEL,
          partitionIndex: 0,
          phase: 'completed',
          status: 'completed',
          completedAt: 'now',
          lastError: null,
        })
      })
      lastError = null
      break
    } catch (error) {
      lastError = error
      const pgCode = readPgErrorCode(error)
      if (pgCode === '55P03' && attempt < retries) {
        logger.warn('search_tokens swap hit lock_timeout; retrying', { attempt, retries, lockTimeoutMs })
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
        continue
      }
      throw error
    }
  }

  if (lastError) throw lastError

  invalidateAllSearchTokenSchemaCaches()

  let legacyDropped = false
  if (options.dropLegacy) {
    await sql.raw('DROP TABLE IF EXISTS "search_tokens_legacy"').execute(db)
    legacyDropped = true
  }

  if (options.eventBus) {
    try {
      await options.eventBus.emitEvent('query_index.search_token.swapped', {
        legacyDropped,
        attempts,
        swappedAt: new Date().toISOString(),
      })
    } catch (error) {
      logger.warn('Failed to emit query_index.search_token.swapped event', { err: error })
      try {
        reportTelemetryError(error, {
          module: 'query_index',
          code: 'query_index.search_token_event_emit_failed',
          attributes: { event: 'query_index.search_token.swapped' },
        })
      } catch {
        // Telemetry faults must never fail completed swap.
      }
    }
  }

  return {
    swapped: true,
    legacyDropped,
    attempts,
    phase: 'completed',
  }
}

export async function dropLegacySearchTokensTable(
  em: EntityManager,
): Promise<DropLegacySearchTokensResult> {
  const db = getDb(em)
  const storageMode = await detectSearchTokenStorageMode(db, { forceRefresh: true })
  if (storageMode !== 'compact_v2') {
    throw new Error(
      `[internal] Refusing to drop search_tokens_legacy while storageMode is "${storageMode}" (must be "compact_v2").`,
    )
  }

  const sentinel = await db
    .selectFrom('search_token_backfill_state' as any)
    .select(['phase' as any])
    .where('scope_key' as any, '=', SEARCH_TOKENS_MIGRATION_SENTINEL)
    .executeTakeFirst() as { phase: string } | undefined
  if (sentinel && sentinel.phase !== 'completed') {
    throw new Error(
      `[internal] Refusing to drop search_tokens_legacy while migration phase is "${sentinel.phase}" (must be "completed").`,
    )
  }

  const existed = await tableExistsInCurrentSchema(db, 'search_tokens_legacy')
  if (!existed) return { dropped: false }

  await sql.raw('DROP TABLE IF EXISTS "search_tokens_legacy"').execute(db)
  return { dropped: true }
}

export async function rekeySearchTokens(
  em: EntityManager,
  options: RekeySearchTokensOptions,
): Promise<RekeySearchTokensResult> {
  const batchSize = clampPositiveInt(options.batchSize, SEARCH_TOKENS_DEFAULT_BACKFILL_BATCH, 1)
  const partitions = clampPositiveInt(options.partitions, SEARCH_TOKENS_DEFAULT_PARTITIONS, 1, SEARCH_TOKENS_MAX_PARTITIONS)
  const targetPartitionIndex = validatePartitionIndex(options.partitionIndex, partitions)

  if (!resolveSearchConfig().enabled) {
    logger.info('Skipping search-tokens rekey because search tokens are disabled (OM_SEARCH_ENABLED=false)', {
      tenantId: options.tenantId,
    })
    return {
      tenantId: options.tenantId,
      targetKeyVersion: 0,
      entitiesScanned: 0,
      recordsScanned: 0,
      recordsRekeyed: 0,
      remainingStaleRows: 0,
      remainingStaleEntityTypes: [],
      skippedReason: 'search-disabled',
    }
  }

  const db = getDb(em)
  const kmsService = options.kmsService ?? createKmsService()
  assertSearchTokenKeyConfigured(kmsService)

  const storageMode = await detectSearchTokenStorageMode(db, { forceRefresh: true })
  if (storageMode !== 'compact_v2') {
    throw new Error(
      `[internal] search-tokens:rekey requires compact_v2 storage mode (current mode: "${storageMode}").`,
    )
  }

  const encryption = resolveTenantEncryptionService(em as any)
  const effectiveEncryption = options.encryptionService !== undefined
    ? options.encryptionService
    : (options.kmsService ? null : encryption)
  const keyDeps: SearchTokenKeyDeps = effectiveEncryption
    ? { encryptionService: effectiveEncryption, kmsService }
    : { kmsService }
  let writeKeySet: SearchTokenKeySet
  try {
    writeKeySet = await resolveSearchTokenWriteKeySet({ tenantId: options.tenantId }, keyDeps)
  } catch (error) {
    if (isEncryptionUnavailableError(error)) {
      throw sanitizeWriteKeyUnavailableError(error)
    }
    throw error
  }
  const writeKey = writeKeySet.plaintext
  const targetKeyVersion = writeKeySet.keyVersion

  let effectiveForce = Boolean(options.force)
  try {
    const readKeys = await resolveSearchTokenReadKeys(
      { tenantId: options.tenantId },
      keyDeps,
      { domains: ['plaintext'] },
    )
    if (readKeys.some((candidate) => !candidate.key.equals(writeKey.key) && candidate.keyVersion === targetKeyVersion)) {
      logger.warn(
        'Detected 15-bit key_version collision between active write key and an older read key; forcing full rekey pass',
        {
          tenantId: options.tenantId,
          targetKeyVersion,
        },
      )
      effectiveForce = true
    }
  } catch (error) {
    logger.warn('Failed to inspect previous read keys for 15-bit key_version collision check; proceeding', {
      tenantId: options.tenantId,
      err: error,
    })
    try {
      reportTelemetryError(error, {
        module: 'query_index',
        code: 'query_index.rekey_collision_check_failed',
      })
    } catch {
      // Telemetry failures must not abort rekey execution.
    }
  }

  const resume = options.resume !== false
  const targets = await resolveTargetEntities(em, {
    entityType: options.entityType,
    tenantId: options.tenantId,
  })

  if (!resume && targets.length > 0) {
    let resetQuery = db
      .deleteFrom('search_token_backfill_state' as any)
      .where('scope_key' as any, 'like', 'rekey:%')
      .where('entity_type' as any, 'in', targets.map((t) => t.entityType))
    if (typeof options.tenantId === 'string') {
      resetQuery = resetQuery.where('tenant_id' as any, '=', options.tenantId)
    } else {
      resetQuery = resetQuery.where('tenant_id' as any, 'is', null as any)
    }
    if (targetPartitionIndex !== undefined) {
      resetQuery = resetQuery
        .where('partition_index' as any, '=', targetPartitionIndex)
        .where('partition_count' as any, '=', partitions)
    }
    await resetQuery.execute()
  }

  const dekKeyCache = new Map<string | null, string | null>()
  const { decryptDoc, ciphertextGuard } = createTokenDocDecryptor(encryption, dekKeyCache, {
    throwOnEncryptionUnavailable: true,
  })
  const optionalTables = await detectOptionalBackfillTables(db)

  let recordsScanned = 0
  let recordsRekeyed = 0

  for (const target of targets) {
    const entityTypeId = await lookupSearchTokenEntityTypeId(db, target.entityType, { bypassNegativeCache: true })
    if (!effectiveForce && entityTypeId === null) continue

    const qualifiedTable = target.schema ? `${target.schema}.${target.tableName}` : target.tableName

    const partitionIndices = targetPartitionIndex !== undefined
      ? [targetPartitionIndex]
      : Array.from({ length: partitions }, (_, idx) => idx)

    for (const partitionIndex of partitionIndices) {
      const scopeKey = `rekey:${effectiveForce ? 'force:' : ''}${buildBackfillScopeKey(target.entityType, partitionIndex, partitions, options.tenantId)}`
      let cursorId: string | null = null
      let partitionProcessed = 0
      let isFirstCheckpointWrite = true
      if (resume && target.idIsUuid) {
        const checkpoint = await db
          .selectFrom('search_token_backfill_state' as any)
          .select(['last_entity_id' as any, 'records_processed' as any, 'phase' as any])
          .where('scope_key' as any, '=', scopeKey)
          .where('target_key_version' as any, '=', targetKeyVersion)
          .executeTakeFirst() as {
            last_entity_id: string | null
            records_processed: number | string | null
            phase: string | null
          } | undefined
        if (checkpoint) {
          if (checkpoint.phase === 'completed') {
            if (effectiveForce) {
              // Re-running --force (or after a 15-bit key_version collision) must re-scan
              // completed partitions from the start instead of scanning 0 rows, while still
              // resuming 'running'/'failed' partitions after crash/OOM.
              cursorId = null
              partitionProcessed = 0
              isFirstCheckpointWrite = true
            } else {
              continue
            }
          } else {
            cursorId = checkpoint.last_entity_id ?? null
            partitionProcessed = Number(checkpoint.records_processed ?? 0)
            isFirstCheckpointWrite = false
          }
        }
      }
      try {
        while (true) {
          let query = db
            .selectFrom(qualifiedTable as any)
            .select('id')
            .orderBy(target.idIsUuid ? ('id' as any) : sql`"id"::text`, 'asc')
            .limit(batchSize)

          if (cursorId !== null) {
            query = target.idIsUuid
              ? query.where('id' as any, '>', cursorId)
              : query.where(sql<boolean>`"id"::text > ${cursorId}`)
          }
          if (typeof options.tenantId === 'string' && target.hasTenantColumn) {
            query = query.where('tenant_id' as any, '=', options.tenantId)
          } else if (options.tenantId === null && target.hasTenantColumn) {
            query = query.where('tenant_id' as any, 'is', null as any)
          }
          if (target.hasDeletedColumn) {
            query = query.where('deleted_at' as any, 'is', null as any)
          }
          if (partitions > 1) {
            query = query.where(sql<boolean>`mod(abs(hashtext("id"::text)::bigint), ${partitions}) = ${partitionIndex}`)
          }

          const rows = await query.execute() as Array<{ id: unknown }>
          if (!rows.length) break
          const batchLastId = String(rows[rows.length - 1]!.id)
          recordsScanned += rows.length

          let rowsToRewrite = rows
          if (!effectiveForce && entityTypeId !== null) {
            const uuidIds = rows
              .map((row) => normalizeSearchTokenUuid(String(row.id)))
              .filter((id) => isSearchTokenUuid(id))
            if (uuidIds.length === 0) {
              rowsToRewrite = []
            } else {
              const tenantPredicate = options.tenantId === null
                ? sql<boolean>`tenant_id is null`
                : sql<boolean>`tenant_id = ${options.tenantId}`
              const staleResult = await sql<{ entity_id: string }>`
                select distinct entity_id::text as entity_id
                from "search_tokens"
                where entity_type = ${entityTypeId}
                  and ${tenantPredicate}
                  and entity_id = any(${sql.val(uuidIds)}::uuid[])
                  and key_version <> ${targetKeyVersion}
              `.execute(db)
              const staleSet = new Set(staleResult.rows.map((row) => normalizeSearchTokenUuid(row.entity_id)))
              rowsToRewrite = rows.filter((row) => staleSet.has(normalizeSearchTokenUuid(String(row.id))))
            }
          }

          const candidateIds = rowsToRewrite.map((row) => normalizeSearchTokenUuid(String(row.id)))
          if (options.onCandidatesEnumerated) {
            await options.onCandidatesEnumerated({
              entityType: target.entityType,
              partitionIndex,
              candidateIds,
            })
          }

          if (candidateIds.length > 0) {
            const result = await backfillLockedCandidateBatch({
              em,
              db,
              targetTable: 'search_tokens',
              target,
              candidateIds,
              tenantFilter: options.tenantId,
              optionalTables,
              encryption,
              decryptDoc,
              ciphertextGuard,
              keyDeps,
            })
            recordsRekeyed += result.written + result.cleared
          }

          cursorId = batchLastId
          partitionProcessed += rows.length

          if (target.idIsUuid) {
            await upsertBackfillStateRow(db, {
              scopeKey,
              entityType: target.entityType,
              tenantId: options.tenantId,
              partitionIndex,
              partitionCount: partitions,
              targetKeyVersion,
              lastEntityId: cursorId,
              processedRows: partitionProcessed,
              status: 'running',
              completedAt: null,
              lastError: null,
              resetCursor: isFirstCheckpointWrite,
              updateStartedAt: isFirstCheckpointWrite,
            })
            isFirstCheckpointWrite = false
          }

          if (rows.length < batchSize) break
        }

        if (target.idIsUuid) {
          await upsertBackfillStateRow(db, {
            scopeKey,
            entityType: target.entityType,
            tenantId: options.tenantId,
            partitionIndex,
            partitionCount: partitions,
            targetKeyVersion,
            lastEntityId: cursorId,
            processedRows: partitionProcessed,
            status: 'completed',
            completedAt: 'now',
            lastError: null,
            resetCursor: isFirstCheckpointWrite,
            updateStartedAt: isFirstCheckpointWrite,
          })
        }
      } catch (error) {
        if (target.idIsUuid) {
          const message = error instanceof Error ? error.message : String(error)
          await upsertBackfillStateRow(db, {
            scopeKey,
            entityType: target.entityType,
            tenantId: options.tenantId,
            partitionIndex,
            partitionCount: partitions,
            targetKeyVersion,
            lastEntityId: cursorId,
            processedRows: partitionProcessed,
            status: 'failed',
            completedAt: null,
            lastError: message.slice(0, 1000),
            resetCursor: isFirstCheckpointWrite,
            updateStartedAt: isFirstCheckpointWrite,
          }).catch(() => undefined)
        }
        throw error
      }
    }
  }

  // Post-pass convergence catch-up: scan search_tokens for any remaining rows in scope with
  // key_version <> targetKeyVersion (e.g. concurrent writes behind the cursor or soft/hard-deleted
  // orphan rows) and process them via lock-before-read backfillLockedCandidateBatch.
  const MAX_REKEY_CATCHUP_PASSES = 2
  const tenantScopePredicate = options.tenantId === null
    ? sql<boolean>`tenant_id is null`
    : sql<boolean>`tenant_id = ${options.tenantId}::uuid`
  const partitionPredicate = targetPartitionIndex !== undefined && partitions > 1
    ? sql<boolean>`and mod(abs(hashtext(entity_id::text)::bigint), ${partitions}) = ${targetPartitionIndex}`
    : sql<boolean>``
  const partitionPredicateQualified = targetPartitionIndex !== undefined && partitions > 1
    ? sql<boolean>`and mod(abs(hashtext(st.entity_id::text)::bigint), ${partitions}) = ${targetPartitionIndex}`
    : sql<boolean>``
  const resolvedEntityTypeIds: number[] = []

  for (const target of targets) {
    const entityTypeId = await lookupSearchTokenEntityTypeId(db, target.entityType, { bypassNegativeCache: true })
    if (entityTypeId === null) continue
    resolvedEntityTypeIds.push(entityTypeId)

    for (let pass = 0; pass < MAX_REKEY_CATCHUP_PASSES; pass += 1) {
      let catchUpCursor: string | null = null
      let passFoundAny = false
      let passChangedAny = false

      while (true) {
        const cursorPredicate = catchUpCursor !== null
          ? sql<boolean>`and entity_id > ${catchUpCursor}::uuid`
          : sql<boolean>``
        const staleRows: { rows: Array<{ entity_id: string }> } = await sql<{ entity_id: string }>`
          select entity_id::text as entity_id
          from (
            select distinct entity_id
            from "search_tokens"
            where entity_type = ${entityTypeId}
              and ${tenantScopePredicate}
              and key_version <> ${targetKeyVersion}
              ${partitionPredicate}
              ${cursorPredicate}
            order by entity_id asc
            limit ${batchSize}
          ) as stale_entities
        `.execute(db)

        if (!staleRows.rows.length) break
        passFoundAny = true
        const staleIds: string[] = staleRows.rows.map((row) => normalizeSearchTokenUuid(row.entity_id))
        catchUpCursor = staleIds[staleIds.length - 1]!

        const catchUpResult = await backfillLockedCandidateBatch({
          em,
          db,
          targetTable: 'search_tokens',
          target,
          candidateIds: staleIds,
          tenantFilter: options.tenantId,
          optionalTables,
          encryption,
          decryptDoc,
          ciphertextGuard,
          keyDeps,
        })
        const changed = catchUpResult.written + catchUpResult.cleared
        recordsRekeyed += changed
        if (changed > 0) passChangedAny = true

        if (staleRows.rows.length < batchSize) break
      }

      if (!passFoundAny || !passChangedAny) break
    }
  }

  const tenantScopePredicateQualified = options.tenantId === null
    ? sql<boolean>`st.tenant_id is null`
    : sql<boolean>`st.tenant_id = ${options.tenantId}::uuid`

  let remainingStaleRows = 0
  let remainingStaleEntityTypes: string[] = []
  if (!options.entityType) {
    const remainingRes = await sql<{ count: string | number }>`
      select count(*)::bigint as count
      from "search_tokens"
      where ${tenantScopePredicate}
        and key_version <> ${targetKeyVersion}
        ${partitionPredicate}
    `.execute(db)
    remainingStaleRows = Number(remainingRes.rows[0]?.count ?? 0)
    if (remainingStaleRows > 0) {
      const staleTypesRes = await sql<{ name: string }>`
        select distinct et.name
        from "search_tokens" st
        join "search_token_entity_types" et on et.id = st.entity_type
        where ${tenantScopePredicateQualified}
          and st.key_version <> ${targetKeyVersion}
          ${partitionPredicateQualified}
        order by et.name asc
      `.execute(db)
      remainingStaleEntityTypes = staleTypesRes.rows.map((row) => row.name)
    }
  } else if (resolvedEntityTypeIds.length > 0) {
    const remainingRes = await sql<{ count: string | number }>`
      select count(*)::bigint as count
      from "search_tokens"
      where entity_type = any(${sql.val(resolvedEntityTypeIds)}::smallint[])
        and ${tenantScopePredicate}
        and key_version <> ${targetKeyVersion}
        ${partitionPredicate}
    `.execute(db)
    remainingStaleRows = Number(remainingRes.rows[0]?.count ?? 0)
    if (remainingStaleRows > 0) {
      const staleTypesRes = await sql<{ name: string }>`
        select distinct et.name
        from "search_tokens" st
        join "search_token_entity_types" et on et.id = st.entity_type
        where st.entity_type = any(${sql.val(resolvedEntityTypeIds)}::smallint[])
          and ${tenantScopePredicateQualified}
          and st.key_version <> ${targetKeyVersion}
          ${partitionPredicateQualified}
        order by et.name asc
      `.execute(db)
      remainingStaleEntityTypes = staleTypesRes.rows.map((row) => row.name)
    }
  }

  if (remainingStaleRows > 0) {
    logger.warn(
      'search-tokens:rekey finished with remaining stale key_version rows; preserving rekey checkpoints until converged',
      {
        tenantId: options.tenantId,
        entityType: options.entityType ?? null,
        targetKeyVersion,
        remainingStaleRows,
        remainingStaleEntityTypes,
      },
    )
  } else if (targets.length > 0) {
    let cleanupQuery = db
      .deleteFrom('search_token_backfill_state' as any)
      .where('scope_key' as any, 'like', 'rekey:%')
      .where('entity_type' as any, 'in', targets.map((t) => t.entityType))
    if (typeof options.tenantId === 'string') {
      cleanupQuery = cleanupQuery.where('tenant_id' as any, '=', options.tenantId)
    } else {
      cleanupQuery = cleanupQuery.where('tenant_id' as any, 'is', null as any)
    }
    if (targetPartitionIndex !== undefined) {
      cleanupQuery = cleanupQuery
        .where('partition_index' as any, '=', targetPartitionIndex)
        .where('partition_count' as any, '=', partitions)
    }
    await cleanupQuery.execute()
  }

  if (options.eventBus) {
    try {
      await options.eventBus.emitEvent('query_index.search_token.rekeyed', {
        tenantId: options.tenantId,
        targetKeyVersion,
        recordsRekeyed,
        remainingStaleRows,
        rekeyedAt: new Date().toISOString(),
      })
    } catch (error) {
      logger.warn('Failed to emit query_index.search_token.rekeyed event', { err: error })
      try {
        reportTelemetryError(error, {
          module: 'query_index',
          code: 'query_index.search_token_event_emit_failed',
          attributes: { event: 'query_index.search_token.rekeyed' },
        })
      } catch {
        // Telemetry faults must never fail completed rekey.
      }
    }
  }

  return {
    tenantId: options.tenantId,
    targetKeyVersion,
    entitiesScanned: targets.length,
    recordsScanned,
    recordsRekeyed,
    remainingStaleRows,
    remainingStaleEntityTypes,
  }
}

export type PurgeSearchTokensOptions = {
  entityTypes: readonly string[]
  tenantId?: string | null
  allTenants?: boolean
  organizationId?: string | null
  includeIndex?: boolean
  batchSize?: number
  dryRun?: boolean
  onBatch?: (info: {
    entityType: string
    table: 'search_tokens' | 'search_tokens_v2' | 'entity_indexes'
    deleted: number
    totalDeleted: number
  }) => void
}

export type PurgeSearchTokensEntityResult = {
  entityType: string
  storageMode: SearchTokenStorageMode
  dictionaryEntityTypeId: number | null
  tokensMatched: number
  tokensDeleted: number
  shadowTokensMatched: number
  shadowTokensDeleted: number
  indexRowsMatched: number
  indexRowsDeleted: number
  coverageRowsMatched: number
  coverageRowsDeleted: number
  batches: number
}

export type PurgeSearchTokensResult = {
  storageMode: SearchTokenStorageMode
  dryRun: boolean
  includeIndex: boolean
  batchSize: number
  entities: PurgeSearchTokensEntityResult[]
  totalTokensMatched: number
  totalTokensDeleted: number
  totalShadowTokensMatched: number
  totalShadowTokensDeleted: number
  totalIndexRowsMatched: number
  totalIndexRowsDeleted: number
  totalCoverageRowsMatched: number
  totalCoverageRowsDeleted: number
}

type PurgeScopedTableRow = {
  entity_type: string | number
  tenant_id: string | null
  organization_id: string | null
}

type PurgeSearchTokensDatabase = {
  search_tokens: PurgeScopedTableRow
  search_tokens_v2: PurgeScopedTableRow
  entity_indexes: PurgeScopedTableRow
  entity_index_coverage: PurgeScopedTableRow
}

async function countScopedTableRows(
  db: Kysely<PurgeSearchTokensDatabase>,
  tableName: keyof PurgeSearchTokensDatabase,
  entityTypeValue: string | number,
  scope: { tenantId?: string | null; organizationId?: string | null },
): Promise<number> {
  let query = db
    .selectFrom(tableName)
    .select(sql<string>`count(*)`.as('count'))
    .where('entity_type', '=', entityTypeValue)
  if (scope.tenantId !== undefined) {
    query = scope.tenantId === null
      ? query.where('tenant_id', 'is', null)
      : query.where('tenant_id', '=', scope.tenantId)
  }
  if (scope.organizationId !== undefined) {
    if (scope.organizationId === null) {
      query = tableName === 'entity_index_coverage'
        ? query.where((eb) => eb.or([
            eb('organization_id', 'is', null),
            eb('organization_id', '=', COVERAGE_ORG_PLACEHOLDER),
          ]))
        : query.where('organization_id', 'is', null)
    } else {
      query = query.where('organization_id', '=', scope.organizationId)
    }
  }
  const row = await query.executeTakeFirst()
  const parsed = Number(row?.count ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

async function deleteScopedTableInBatches(
  db: Kysely<PurgeSearchTokensDatabase>,
  tableName: 'search_tokens' | 'search_tokens_v2' | 'entity_indexes',
  entityType: string,
  entityTypeValue: string | number,
  scope: { tenantId?: string | null; organizationId?: string | null },
  batchSize: number,
  onBatch?: PurgeSearchTokensOptions['onBatch'],
): Promise<{ deleted: number; batches: number }> {
  const conditions = [sql<boolean>`entity_type = ${entityTypeValue}`]
  if (scope.tenantId !== undefined) {
    conditions.push(
      scope.tenantId === null
        ? sql<boolean>`tenant_id is null`
        : sql<boolean>`tenant_id = ${scope.tenantId}`,
    )
  }
  if (scope.organizationId !== undefined) {
    conditions.push(
      scope.organizationId === null
        ? sql<boolean>`organization_id is null`
        : sql<boolean>`organization_id = ${scope.organizationId}`,
    )
  }
  const whereClause = sql.join(conditions, sql` and `)
  let totalDeleted = 0
  let batches = 0
  while (true) {
    const result = await db
      .deleteFrom(tableName)
      .where(sql<boolean>`ctid in (select ctid from ${sql.table(tableName)} where ${whereClause} limit ${batchSize})`)
      .executeTakeFirst()
    const deleted = Number(result?.numDeletedRows ?? 0)
    if (!Number.isFinite(deleted) || deleted <= 0) break
    batches += 1
    totalDeleted += deleted
    onBatch?.({ entityType, table: tableName, deleted, totalDeleted })
  }
  return { deleted: totalDeleted, batches }
}

async function deleteScopedCoverageRows(
  db: Kysely<PurgeSearchTokensDatabase>,
  entityType: string,
  scope: { tenantId?: string | null; organizationId?: string | null },
): Promise<number> {
  let query = db
    .deleteFrom('entity_index_coverage')
    .where('entity_type', '=', entityType)
  if (scope.tenantId !== undefined) {
    query = scope.tenantId === null
      ? query.where('tenant_id', 'is', null)
      : query.where('tenant_id', '=', scope.tenantId)
  }
  if (scope.organizationId !== undefined) {
    if (scope.organizationId === null) {
      query = query.where((eb) => eb.or([
        eb('organization_id', 'is', null),
        eb('organization_id', '=', COVERAGE_ORG_PLACEHOLDER),
      ]))
    } else {
      query = query.where('organization_id', '=', scope.organizationId)
    }
  }
  const result = await query.executeTakeFirst()
  const deleted = Number(result?.numDeletedRows ?? 0)
  return Number.isFinite(deleted) && deleted > 0 ? deleted : 0
}

export async function purgeSearchTokens(
  em: EntityManager,
  options: PurgeSearchTokensOptions,
): Promise<PurgeSearchTokensResult> {
  const allTenants = options.allTenants === true
  if (allTenants && options.tenantId !== undefined) {
    throw new Error('purgeSearchTokens cannot combine allTenants with tenantId')
  }
  if (!allTenants && options.tenantId === undefined) {
    throw new Error('purgeSearchTokens requires an explicit tenantId (UUID or null) or allTenants: true')
  }
  if (isDatabaseRuntimeEnabled() && (allTenants || options.tenantId === null)) {
    if (currentDatabaseExecutionContext()?.kind !== 'maintenance') {
      throw new Error('[internal] Global search-tokens purge requires a classified maintenance context')
    }
  }
  const db = em.getKysely<PurgeSearchTokensDatabase>()
  const storageMode = await detectSearchTokenStorageMode(db)
  const batchSize = clampPositiveInt(options.batchSize, SEARCH_TOKENS_DEFAULT_PURGE_BATCH, 1, 2_147_483_647)
  const includeIndex = options.includeIndex === true
  const dryRun = options.dryRun === true
  const scope = {
    tenantId: allTenants ? undefined : options.tenantId,
    organizationId: options.organizationId,
  }
  const uniqueEntityTypes = Array.from(
    new Set(
      (options.entityTypes ?? [])
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter((value) => value.length > 0),
    ),
  )

  const entities: PurgeSearchTokensEntityResult[] = []
  let totalTokensMatched = 0
  let totalTokensDeleted = 0
  let totalShadowTokensMatched = 0
  let totalShadowTokensDeleted = 0
  let totalIndexRowsMatched = 0
  let totalIndexRowsDeleted = 0
  let totalCoverageRowsMatched = 0
  let totalCoverageRowsDeleted = 0

  for (const entityType of uniqueEntityTypes) {
    let dictionaryEntityTypeId: number | null = null
    let tokensMatched = 0
    let tokensDeleted = 0
    let shadowTokensMatched = 0
    let shadowTokensDeleted = 0
    let indexRowsMatched = 0
    let indexRowsDeleted = 0
    let coverageRowsMatched = 0
    let coverageRowsDeleted = 0
    let batches = 0

    if (storageMode === 'compact_v2') {
      dictionaryEntityTypeId = await lookupSearchTokenEntityTypeId(db, entityType, { bypassNegativeCache: true })
      if (dictionaryEntityTypeId !== null) {
        if (dryRun) {
          tokensMatched = await countScopedTableRows(db, 'search_tokens', dictionaryEntityTypeId, scope)
        } else {
          const batchResult = await deleteScopedTableInBatches(
            db,
            'search_tokens',
            entityType,
            dictionaryEntityTypeId,
            scope,
            batchSize,
            options.onBatch,
          )
          tokensDeleted = batchResult.deleted
          tokensMatched = batchResult.deleted
          batches += batchResult.batches
        }
      }
    } else {
      if (dryRun) {
        tokensMatched = await countScopedTableRows(db, 'search_tokens', entityType, scope)
      } else {
        const batchResult = await deleteScopedTableInBatches(
          db,
          'search_tokens',
          entityType,
          entityType,
          scope,
          batchSize,
          options.onBatch,
        )
        tokensDeleted = batchResult.deleted
        tokensMatched = batchResult.deleted
        batches += batchResult.batches
      }

      if (storageMode === 'legacy_v1_with_shadow') {
        dictionaryEntityTypeId = await lookupSearchTokenEntityTypeId(db, entityType, { bypassNegativeCache: true })
        if (dictionaryEntityTypeId !== null) {
          if (dryRun) {
            shadowTokensMatched = await countScopedTableRows(db, 'search_tokens_v2', dictionaryEntityTypeId, scope)
          } else {
            const shadowResult = await deleteScopedTableInBatches(
              db,
              'search_tokens_v2',
              entityType,
              dictionaryEntityTypeId,
              scope,
              batchSize,
              options.onBatch,
            )
            shadowTokensDeleted = shadowResult.deleted
            shadowTokensMatched = shadowResult.deleted
            batches += shadowResult.batches
          }
        }
      }
    }

    if (includeIndex) {
      if (dryRun) {
        indexRowsMatched = await countScopedTableRows(db, 'entity_indexes', entityType, scope)
        coverageRowsMatched = await countScopedTableRows(db, 'entity_index_coverage', entityType, scope)
      } else {
        const indexBatchResult = await deleteScopedTableInBatches(
          db,
          'entity_indexes',
          entityType,
          entityType,
          scope,
          batchSize,
          options.onBatch,
        )
        indexRowsDeleted = indexBatchResult.deleted
        indexRowsMatched = indexBatchResult.deleted
        batches += indexBatchResult.batches
        coverageRowsDeleted = await deleteScopedCoverageRows(db, entityType, scope)
        coverageRowsMatched = coverageRowsDeleted
      }
    }

    entities.push({
      entityType,
      storageMode,
      dictionaryEntityTypeId,
      tokensMatched,
      tokensDeleted,
      shadowTokensMatched,
      shadowTokensDeleted,
      indexRowsMatched,
      indexRowsDeleted,
      coverageRowsMatched,
      coverageRowsDeleted,
      batches,
    })

    totalTokensMatched += tokensMatched
    totalTokensDeleted += tokensDeleted
    totalShadowTokensMatched += shadowTokensMatched
    totalShadowTokensDeleted += shadowTokensDeleted
    totalIndexRowsMatched += indexRowsMatched
    totalIndexRowsDeleted += indexRowsDeleted
    totalCoverageRowsMatched += coverageRowsMatched
    totalCoverageRowsDeleted += coverageRowsDeleted
  }

  if (!dryRun && (totalTokensDeleted > 0 || totalShadowTokensDeleted > 0)) {
    invalidateAllSearchTokenSchemaCaches()
  }

  return {
    storageMode,
    dryRun,
    includeIndex,
    batchSize,
    entities,
    totalTokensMatched,
    totalTokensDeleted,
    totalShadowTokensMatched,
    totalShadowTokensDeleted,
    totalIndexRowsMatched,
    totalIndexRowsDeleted,
    totalCoverageRowsMatched,
    totalCoverageRowsDeleted,
  }
}
