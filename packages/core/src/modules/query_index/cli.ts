import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { currentDatabaseExecutionContext, isDatabaseRuntimeEnabled } from '@open-mercato/shared/lib/db/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, type SelectQueryBuilder, sql } from 'kysely'
import { createProgressBar } from '@open-mercato/shared/lib/cli/progress'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { encryptIndexDocForStorage } from '@open-mercato/shared/lib/encryption/indexDoc'
import { createTokenDocDecryptor } from './lib/decrypt-for-tokens'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { withoutQueryIndexExcludedEntityTypes } from './lib/excluded-entity-types'
import { getExcludedQueryIndexEntities, skipExcludedQueryIndexEntity } from './lib/entity-exclusions'

type ProgressBarHandle = {
  update(completed: number): void
  complete(): void
}
import { resolveEntityTableName, resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import {
  upsertIndexBatch,
  assertIndexBatchWritesLanded,
  createEmptyUpsertIndexBatchResult,
  mergeUpsertIndexBatchResults,
  type AnyRow,
} from './lib/batch'
import { createSearchTokenGateQueryEngine } from './lib/search-entity-policy'
import { reindexEntity, isTenantlessReindexTarget, DEFAULT_REINDEX_PARTITIONS } from './lib/reindexer'
import { upsertIndexRow } from './lib/indexer'
import type { ReindexJobResult } from './lib/reindexer'

/**
 * A refused sweep returns processed 0 / total 0, which the progress reporting below prints
 * as `0 / 0 (0.00%)` - indistinguishable from a run that found nothing. Say why instead.
 */
function warnIfReindexRefused(entityType: string, result: ReindexJobResult): void {
  if (!result.refused) return
  if (result.refused === 'configured-entity-exclusion') return
  const detail = result.refused === 'no-tenant-column'
    ? 'the source table has no tenant_id column and the entity type is not declared tenant-global'
    : result.refused === 'declared-global-but-org-scoped'
      ? 'the entity type is declared tenant-global but its table carries an organization_id column'
      : result.refused === 'excluded-entity-type'
        ? 'the entity type is excluded from the query index'
        : "the source table's columns could not be read, so no scope could be proven (usually transient)"
  console.warn(`  -> ${entityType}: reindex REFUSED, nothing was indexed - ${detail}`)
}
import { purgeIndexScope } from './lib/purge'
import { customerProfileParentActive, isCustomerProfileEntityType } from './lib/document'
import { refreshCoverageSnapshot } from './lib/coverage'
import {
  flattenSystemEntityIds,
  getReservedSystemEntityTypes,
  isReservedSystemEntityType,
} from '@open-mercato/shared/lib/entities/system-entities'
import type { VectorIndexService } from '@open-mercato/search/vector'
import type { EventBus } from '@open-mercato/events'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { SearchTokenKeyConfigurationError } from '@open-mercato/shared/lib/search/tokenKey'
import { isSearchTokenUuid } from './lib/search-tokens'
import type { WriteKeyService } from '@open-mercato/shared/lib/encryption/serviceKeys'
import {
  backfillSearchTokens,
  buildSearchTokenIndexes,
  dropLegacySearchTokensTable,
  getSearchTokensStatus,
  purgeSearchTokens,
  rekeySearchTokens,
  swapSearchTokensTables,
  SEARCH_TOKENS_DEFAULT_BACKFILL_BATCH,
  SEARCH_TOKENS_DEFAULT_LOCK_TIMEOUT_MS,
  SEARCH_TOKENS_DEFAULT_PARTITIONS,
  SEARCH_TOKENS_DEFAULT_PURGE_BATCH,
  SEARCH_TOKENS_DEFAULT_SWAP_RETRIES,
  SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE,
} from './lib/search-tokens-backfill'

type ParsedArgs = Record<string, string | boolean>

type PartitionProgressInfo = { processed: number; total: number }

function isIndexerVerbose(): boolean {
  const parsed = parseBooleanToken(process.env.OM_INDEXER_VERBOSE ?? '')
  return parsed === true
}

function createGroupedProgress(label: string, partitionTargets: number[]) {
  const totals = new Map<number, number>()
  const processed = new Map<number, number>()
  let bar: ProgressBarHandle | null = null

  const getTotals = () => {
    let total = 0
    let done = 0
    for (const value of totals.values()) total += value
    for (const value of processed.values()) done += value
    return { total, done }
  }

  const tryInitBar = () => {
    if (bar) return
    if (totals.size < partitionTargets.length) return
    const { total } = getTotals()
    if (total <= 0) return
    bar = createProgressBar(label, total) as ProgressBarHandle
  }

  return {
    onProgress(partition: number, info: PartitionProgressInfo) {
      processed.set(partition, info.processed)
      if (!totals.has(partition)) totals.set(partition, info.total)
      tryInitBar()
      if (!bar) return
      const { done } = getTotals()
      bar.update(done)
    },
    complete() {
      if (bar) bar.complete()
    },
    getTotals,
  }
}

function parseArgs(rest: string[]): ParsedArgs {
  return parseModuleCliOptions(rest, { skipEmptyKeys: true, consumeEmptyValues: true })
}

function stringOption(args: ParsedArgs, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const raw = args[key]
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

function numberOption(args: ParsedArgs, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = args[key]
    if (typeof raw === 'number') return raw
    if (typeof raw === 'string') {
      const parsed = Number(raw)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

function flagEnabled(args: ParsedArgs, ...keys: string[]): boolean {
  for (const key of keys) {
    const raw = args[key]
    if (raw === undefined) continue
    if (raw === true) return true
    if (raw === false) continue
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (!trimmed) return true
      const parsed = parseBooleanToken(trimmed)
      return parsed === null ? true : parsed
    }
  }
  return false
}

function toPositiveInt(value: number | undefined): number | undefined {
  if (value === undefined) return undefined
  const n = Math.floor(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n
}

function toNonNegativeInt(value: number | undefined, fallback = 0): number {
  if (value === undefined) return fallback
  const n = Math.floor(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return n
}

const PG_INT2_MAX = 32_767
const PG_INT4_MAX = 2_147_483_647

function parseExplicitPositiveIntOption(
  args: ParsedArgs,
  flagLabel: string,
  maxValue: number,
  ...keys: string[]
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue
    const raw = args[key]
    if (raw === undefined) continue
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      return { ok: false, error: `Invalid ${flagLabel}: expected a positive integer (1..${maxValue}).` }
    }
    const trimmed = raw.trim()
    const parsed = Number(trimmed)
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maxValue) {
      return { ok: false, error: `Invalid ${flagLabel} "${trimmed}": expected a positive integer (1..${maxValue}).` }
    }
    return { ok: true, value: parsed }
  }
  return { ok: true, value: undefined }
}

function parseExplicitNonNegativeIntOption(
  args: ParsedArgs,
  flagLabel: string,
  maxValue: number,
  ...keys: string[]
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue
    const raw = args[key]
    if (raw === undefined) continue
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      return { ok: false, error: `Invalid ${flagLabel}: expected an integer (0..${maxValue}).` }
    }
    const trimmed = raw.trim()
    const parsed = Number(trimmed)
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxValue) {
      return { ok: false, error: `Invalid ${flagLabel} "${trimmed}": expected an integer (0..${maxValue}).` }
    }
    return { ok: true, value: parsed }
  }
  return { ok: true, value: undefined }
}

function strictConfirmFlag(args: ParsedArgs, ...keys: string[]): { ok: true; confirmed: boolean } | { ok: false; error: string } {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue
    const raw = args[key]
    if (raw === undefined) continue
    if (raw === true) return { ok: true, confirmed: true }
    if (raw === false) return { ok: true, confirmed: false }
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      const parsed = parseBooleanToken(trimmed)
      if (parsed === null) {
        return { ok: false, error: `Invalid --yes value "${trimmed}": pass --yes or --yes=true to confirm.` }
      }
      return { ok: true, confirmed: parsed }
    }
    return { ok: false, error: 'Invalid --yes value: pass --yes or --yes=true to confirm.' }
  }
  return { ok: true, confirmed: false }
}

const DEFAULT_BATCH_SIZE = 200

type RebuildExecutionOptions = {
  em: EntityManager
  db: Kysely<any>
  entityType: string
  tableName: string
  orgOverride?: string
  tenantOverride?: string
  global: boolean
  includeDeleted: boolean
  limit?: number
  offset: number
  recordId?: string
  batchSize: number
  progressLabel?: string
  supportsOrgFilter: boolean
  supportsTenantFilter: boolean
  supportsDeletedFilter: boolean
}

type ProfileScopeRow = { id: string; organization_id: string | null; tenant_id: string | null }
type ProfileScopeTables = Record<string, ProfileScopeRow>

type RebuildResult = {
  processed: number
  matched: number
  removedRecord?: { tenantId: string | null; organizationId: string | null }
  keyUnavailable: number
}

function describeKeyUnavailable(count: number): string {
  return count > 0 ? `; ${count} record(s) indexed without search tokens because the encryption key was unavailable (rerun after the KMS recovers)` : ''
}
async function rebuildEntityIndexes(options: RebuildExecutionOptions): Promise<RebuildResult> {
  const {
    em,
    db,
    entityType,
    tableName,
    orgOverride,
    tenantOverride,
    global,
    includeDeleted,
    limit,
    offset,
    recordId,
    batchSize,
    progressLabel,
    supportsOrgFilter,
    supportsTenantFilter,
    supportsDeletedFilter,
  } = options

  const encryption = resolveTenantEncryptionService(em as any)
  const dekKeyCache = new Map<string | null, string | null>()
  const searchTokenGateQueryEngine = createSearchTokenGateQueryEngine(em)

  // Neither helper swallows failures: upsertIndexBatch treats a failed encrypt as a
  // failed row (writing the plaintext document instead would break encryption at rest)
  // and records a failed decrypt against fulltext.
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

  const { decryptDoc, ciphertextGuard, keyUnavailableCount } = createTokenDocDecryptor(encryption, dekKeyCache)

  const filtersOutDeletedParents = !includeDeleted && isCustomerProfileEntityType(entityType)

  const applyScopeFilters = <QB extends { where: (...args: any[]) => QB }>(q: QB): QB => {
    let chain = q
    if (!global) {
      if (orgOverride !== undefined && supportsOrgFilter) {
        chain = chain.where('organization_id' as any, '=', orgOverride)
      }
      if (tenantOverride !== undefined && supportsTenantFilter) {
        chain = chain.where('tenant_id' as any, '=', tenantOverride)
      }
    }
    if (!includeDeleted && supportsDeletedFilter) {
      chain = chain.where('deleted_at' as any, 'is', null as any)
    }
    return chain
  }

  const applyFilters = <O>(
    q: SelectQueryBuilder<ProfileScopeTables, string, O>,
  ): SelectQueryBuilder<ProfileScopeTables, string, O> => {
    const chain = applyScopeFilters(q)
    return filtersOutDeletedParents ? chain.where(customerProfileParentActive(tableName)) : chain
  }

  if (recordId) {
    const row = await applyFilters(
      db.selectFrom(tableName as any).selectAll() as any,
    )
      .where('id' as any, '=', recordId)
      .executeTakeFirst() as AnyRow | undefined
    if (!row && filtersOutDeletedParents) {
      const scopeDb = db as Kysely<ProfileScopeTables>
      const orphanedProfile: ProfileScopeRow | undefined = await applyScopeFilters(
        scopeDb.selectFrom(tableName).select(['id', 'organization_id', 'tenant_id']),
      )
        .where('id', '=', recordId)
        .executeTakeFirst()
      if (orphanedProfile) {
        const removedScope = {
          organizationId: orgOverride ?? orphanedProfile.organization_id ?? null,
          tenantId: tenantOverride ?? orphanedProfile.tenant_id ?? null,
        }
        await upsertIndexRow(em, { entityType, recordId, ...removedScope })
        return { processed: 0, matched: 0, keyUnavailable: 0, removedRecord: removedScope }
      }
    }
    if (!row) return { processed: 0, matched: 0, keyUnavailable: 0 }
    const bar = createProgressBar(progressLabel ?? `Rebuilding ${entityType}`, 1)
    const singleResult = await upsertIndexBatch(
      db,
      entityType,
      [row],
      { orgId: orgOverride, tenantId: tenantOverride },
      {
        encryptDoc,
        decryptDoc,
        encryptionService: encryption,
        keyDeps: encryption ? { encryptionService: encryption } : undefined,
        searchTokenGateQueryEngine,
        ciphertextGuard,
      },
    )
    bar.update(singleResult.written)
    bar.complete()
    assertIndexBatchWritesLanded(entityType, singleResult)
    return { processed: singleResult.written, matched: 1, keyUnavailable: keyUnavailableCount() }
  }

  const countRow = await applyFilters(
    db.selectFrom(tableName as any).select(sql<string>`count(*)`.as('count')) as any,
  ).executeTakeFirst() as { count: string | number } | undefined
  const totalRaw = countRow?.count
  const total = totalRaw != null ? Number(totalRaw) : 0
  const effectiveOffset = Math.max(0, offset)
  const matchedWithoutLimit = Math.max(0, total - effectiveOffset)
  const limitValue = toPositiveInt(limit)
  const intended = limitValue !== undefined ? Math.min(matchedWithoutLimit, limitValue) : matchedWithoutLimit
  if (!Number.isFinite(intended) || intended <= 0) {
    return { processed: 0, matched: 0, keyUnavailable: 0 }
  }

  const bar = createProgressBar(progressLabel ?? `Rebuilding ${entityType}`, intended)
  let processed = 0
  let fetched = 0
  let cursorOffset = effectiveOffset
  let remaining = limitValue
  const writeTotals = createEmptyUpsertIndexBatchResult()

  while (fetched < intended) {
    const chunkLimit = remaining !== undefined ? Math.min(batchSize, remaining) : batchSize
    const chunk = await applyFilters(
      db
        .selectFrom(tableName as any)
        .selectAll()
        .orderBy('id' as any)
        .limit(chunkLimit)
        .offset(cursorOffset) as any,
    ).execute() as AnyRow[]
    if (!chunk.length) break

    const chunkResult = await upsertIndexBatch(db, entityType, chunk as AnyRow[], {
      orgId: orgOverride,
      tenantId: tenantOverride,
    }, {
      encryptDoc,
      decryptDoc,
      encryptionService: encryption,
      keyDeps: encryption ? { encryptionService: encryption } : undefined,
      searchTokenGateQueryEngine,
      ciphertextGuard,
    })
    mergeUpsertIndexBatchResults(writeTotals, chunkResult)

    processed += chunkResult.written
    fetched += chunk.length
    cursorOffset += chunk.length
    if (remaining !== undefined) remaining -= chunk.length
    bar.update(processed)
    if (remaining !== undefined && remaining <= 0) break
  }

  if (processed < intended) {
    bar.update(processed)
  }
  bar.complete()
  // After bar.complete() so the terminal is left in a sane state before we throw.
  assertIndexBatchWritesLanded(entityType, writeTotals)
  return { processed, matched: intended, keyUnavailable: keyUnavailableCount() }
}

async function getColumnSet(db: Kysely<any>, tableName: string): Promise<Set<string>> {
  try {
    const rows = await db
      .selectFrom('information_schema.columns' as any)
      .select(['column_name' as any])
      .where(sql<boolean>`table_schema = current_schema()`)
      .where('table_name' as any, '=', tableName)
      .execute() as Array<{ column_name: string }>
    return new Set(rows.map((row) => String(row.column_name).toLowerCase()))
  } catch {
    return new Set<string>()
  }
}

type ScopeDescriptor = {
  global: boolean
  orgId?: string
  tenantId?: string
  includeDeleted: boolean
  supportsOrg: boolean
  supportsTenant: boolean
  supportsDeleted: boolean
}

function describeScope(scope: ScopeDescriptor): string {
  const parts: string[] = []
  if (scope.global) parts.push('global')
  if (!scope.global && scope.orgId && scope.supportsOrg) parts.push(`org=${scope.orgId}`)
  if (!scope.global && scope.tenantId && scope.supportsTenant) parts.push(`tenant=${scope.tenantId}`)
  if (!scope.includeDeleted && scope.supportsDeleted) parts.push('active-only')
  return parts.length ? ` (${parts.join(' ')})` : ''
}

/**
 * Above this many missing records the anti-join stops being the cheaper option and the
 * repair falls back to a full single-partition rebuild of the entity.
 */
const MAX_TARGETED_REPAIR_RECORDS = 5000

/**
 * List the base records in scope that have no live index row, so a repair rebuilds only
 * what is actually missing instead of re-upserting the whole entity for a one-row gap.
 */
export async function findUnindexedRecordIds(
  db: Kysely<any>,
  options: {
    entityType: string
    tableName: string
    tenantId?: string | null
    organizationId?: string | null
    limit: number
  },
): Promise<string[]> {
  const columns = await getColumnSet(db, options.tableName)
  let query = db
    .selectFrom(`${options.tableName} as b` as any)
    .select('b.id' as any)
    .where(({ not, exists, selectFrom }: any) =>
      not(exists(
        selectFrom('entity_indexes as ei' as any)
          .select(sql`1`.as('one'))
          .whereRef('ei.entity_id' as any, '=', sql`b.id::text`)
          .where('ei.entity_type' as any, '=', options.entityType)
          .where('ei.deleted_at' as any, 'is', null as any),
      )),
    )
    .limit(options.limit)
  if (columns.has('deleted_at')) query = query.where('b.deleted_at' as any, 'is', null as any)
  if (isCustomerProfileEntityType(options.entityType)) query = query.where(customerProfileParentActive('b'))
  if (options.tenantId != null && columns.has('tenant_id')) {
    query = query.where('b.tenant_id' as any, '=', options.tenantId)
  }
  if (options.organizationId != null && columns.has('organization_id')) {
    query = query.where('b.organization_id' as any, '=', options.organizationId)
  }
  const rows = await query.execute() as Array<{ id: unknown }>
  return rows.map((row) => String(row.id))
}

/**
 * Recount the scope from the database after a reindex and rebuild whatever is still
 * missing. Runs unconditionally so `mercato init` (and any scripted reindex) cannot finish
 * leaving a gap that a human has to notice and repair by hand from the Query Indexes
 * screen. When counts already agree this is two COUNT queries; when they do not, the
 * repair is scoped to the records the anti-join says are actually missing.
 */
async function verifyAndRepairIndexCoverage(
  em: EntityManager,
  options: {
    entityType: string
    tenantId?: string | null
    organizationId?: string | null
    batchSize?: number
  },
): Promise<void> {
  const scope = {
    entityType: options.entityType,
    tenantId: options.tenantId ?? null,
    organizationId: options.organizationId ?? null,
    withDeleted: false,
  }

  let counts: { baseCount: number; indexedCount: number } | null = null
  try {
    counts = await refreshCoverageSnapshot(em, scope)
  } catch (error) {
    console.warn(
      `  -> ${options.entityType}: coverage verification skipped (${error instanceof Error ? error.message : String(error)})`,
    )
    return
  }
  if (!counts) return
  if (counts.indexedCount > counts.baseCount) {
    // Legitimate for entities whose base table cannot express the scope, since a per-tenant
    // reindex stamps its own scope onto every row. Surfaced rather than repaired: a rebuild
    // cannot remove the surplus, and the over-count would otherwise mask a real shortfall.
    console.warn(
      `  -> ${options.entityType}: ${counts.indexedCount} index rows for ${counts.baseCount} records — not repairable by reindexing`,
    )
    return
  }
  if (counts.indexedCount === counts.baseCount) return

  const db = (em as any).getKysely() as Kysely<any>
  let tableName: string | null = null
  try {
    tableName = resolveRegisteredEntityTableName(em as any, options.entityType)
  } catch {
    tableName = null
  }

  const missingIds = tableName
    ? await findUnindexedRecordIds(db, {
      entityType: options.entityType,
      tableName,
      tenantId: options.tenantId ?? null,
      organizationId: options.organizationId ?? null,
      limit: MAX_TARGETED_REPAIR_RECORDS + 1,
    }).catch(() => null)
    : null

  const targeted = missingIds && missingIds.length > 0 && missingIds.length <= MAX_TARGETED_REPAIR_RECORDS
  console.log(
    `  -> ${options.entityType}: ${counts.indexedCount}/${counts.baseCount} indexed after reindex — repairing`
    + `${targeted ? ` ${missingIds!.length} missing record(s)` : ' the whole entity'}...`,
  )

  try {
    if (targeted) {
      const columns = await getColumnSet(db, tableName!)
      for (const recordId of missingIds!) {
        await rebuildEntityIndexes({
          em,
          db,
          entityType: options.entityType,
          tableName: tableName!,
          orgOverride: options.organizationId ?? undefined,
          tenantOverride: options.tenantId ?? undefined,
          global: false,
          includeDeleted: false,
          offset: 0,
          recordId,
          batchSize: 1,
          supportsOrgFilter: columns.has('organization_id'),
          supportsTenantFilter: columns.has('tenant_id'),
          supportsDeletedFilter: columns.has('deleted_at'),
        })
      }
    } else {
      const repairResult = await reindexEntity(em, {
        entityType: options.entityType,
        tenantId: options.tenantId,
        organizationId: options.organizationId,
        force: false,
        batchSize: options.batchSize,
        emitVectorizeEvents: false,
        resetCoverage: false,
      })
      warnIfReindexRefused(options.entityType, repairResult)
    }
  } catch (error) {
    console.warn(
      `  -> ${options.entityType}: repair pass failed (${error instanceof Error ? error.message : String(error)})`,
    )
    return
  }

  const after = await refreshCoverageSnapshot(em, scope).catch(() => null)
  if (after && after.indexedCount < after.baseCount) {
    console.warn(
      `  -> ${options.entityType}: still ${after.indexedCount}/${after.baseCount} indexed after repair`,
    )
  } else {
    console.log(`  -> ${options.entityType}: coverage repaired`)
  }
}

const rebuild: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'rebuild',
  async run(rest) {
    const args = parseArgs(rest)
    const entity = stringOption(args, 'entity', 'e')
    if (!entity) {
      console.error(
        'Usage: mercato query_index rebuild --entity <module:entity> [--record <id>] [--org <id>] [--tenant <id>] [--global] [--withDeleted] [--limit <n>] [--offset <n>]',
      )
      return
    }

    if (isReservedSystemEntityType(entity)) {
      console.log(`Skipping reserved system entity ${entity}`)
      return
    }
    if (skipExcludedQueryIndexEntity(entity)) return

    const globalFlag = flagEnabled(args, 'global')
    const includeDeleted = flagEnabled(args, 'withDeleted')
    const orgId = stringOption(args, 'org', 'organizationId')
    const tenantId = stringOption(args, 'tenant', 'tenantId')
    const recordId = stringOption(args, 'record', 'recordId', 'id')
    const limit = toPositiveInt(numberOption(args, 'limit'))
    const offset = toNonNegativeInt(numberOption(args, 'offset'))
    const batchSize = toPositiveInt(numberOption(args, 'batch', 'chunk', 'size')) ?? DEFAULT_BATCH_SIZE

    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager)
    try {
      const db = em.getKysely<any>()
      const tableName = resolveEntityTableName(em, entity)
      const columns = await getColumnSet(db, tableName)
      const supportsOrg = columns.has('organization_id')
      const supportsTenant = columns.has('tenant_id')
      const supportsDeleted = columns.has('deleted_at')
      const skipsDeletedRows = supportsDeleted || isCustomerProfileEntityType(entity)

      if (!globalFlag && orgId && !supportsOrg) {
        console.warn(`[query_index] ${entity} does not expose organization_id, ignoring --org filter`)
      }
      if (!globalFlag && tenantId && !supportsTenant) {
        console.warn(`[query_index] ${entity} does not expose tenant_id, ignoring --tenant filter`)
      }
      if (!includeDeleted && !skipsDeletedRows) {
        console.warn(`[query_index] ${entity} does not expose deleted_at, cannot skip deleted rows`)
      }

      const result = await rebuildEntityIndexes({
        em,
        db,
        entityType: entity,
        tableName,
        orgOverride: orgId,
        tenantOverride: tenantId,
        global: globalFlag,
        includeDeleted,
        limit,
        offset,
        recordId,
        batchSize,
        progressLabel: recordId ? `Rebuilding ${entity} record ${recordId}` : `Rebuilding ${entity}`,
        supportsOrgFilter: supportsOrg,
        supportsTenantFilter: supportsTenant,
        supportsDeletedFilter: supportsDeleted,
      })

      if (recordId) {
        if (result.removedRecord) {
          const bus = container.resolve('eventBus') as {
            emitEvent(event: string, payload: Record<string, unknown>, options?: Record<string, unknown>): Promise<void>
          }
          await bus.emitEvent('search.delete_record', {
            entityId: entity,
            recordId,
            organizationId: result.removedRecord.organizationId,
            tenantId: result.removedRecord.tenantId,
          }, { rethrowHandlerErrors: true })
          console.log(`Removed index entry for ${entity} record ${recordId}: its parent customer entity is deleted`)
        } else if (result.processed === 0) {
          console.log(`No matching row found for ${entity} with id ${recordId}`)
        } else {
          console.log(`Rebuilt index for ${entity} record ${recordId}${describeKeyUnavailable(result.keyUnavailable)}`)
        }
        return
      }

      const scopeLabel = describeScope({
        global: globalFlag,
        orgId,
        tenantId,
        includeDeleted,
        supportsOrg,
        supportsTenant,
        supportsDeleted: skipsDeletedRows,
      })

      if (result.matched === 0) {
        console.log(`No rows matched filters for ${entity}${scopeLabel}`)
        return
      }

      console.log(`Rebuilt ${result.processed} row(s) for ${entity}${scopeLabel}${describeKeyUnavailable(result.keyUnavailable)}`)
    } catch (error) {
      await recordIndexerError(
        { em },
        {
          source: 'query_index',
          handler: 'cli:query_index.rebuild',
          error,
          entityType: entity,
          recordId,
          tenantId,
          organizationId: orgId,
          payload: { args },
        },
      )
      throw error
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const rebuildAll: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'rebuild-all',
  async run(rest) {
    const args = parseArgs(rest)
    const globalFlag = flagEnabled(args, 'global')
    const includeDeleted = flagEnabled(args, 'withDeleted')
    const orgId = stringOption(args, 'org', 'organizationId')
    const tenantId = stringOption(args, 'tenant', 'tenantId')
    const limit = toPositiveInt(numberOption(args, 'limit'))
    const offset = toNonNegativeInt(numberOption(args, 'offset'))
    const batchSize = toPositiveInt(numberOption(args, 'batch', 'chunk', 'size')) ?? DEFAULT_BATCH_SIZE
    const recordId = stringOption(args, 'record', 'recordId', 'id')
    if (recordId) {
      console.error('`rebuild-all` does not support --record. Use `mercato query_index rebuild --record <id>` instead.')
      return
    }

    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager)
    try {
      const db = em.getKysely<any>()

      const { getEntityIds } = await import('@open-mercato/shared/lib/encryption/entityIds')
      const entityIds = withoutQueryIndexExcludedEntityTypes(flattenSystemEntityIds(getEntityIds() as Record<string, Record<string, string>>))
      if (!entityIds.length) {
        console.log('No entity definitions registered for query indexing.')
        return
      }

      let totalProcessed = 0
      let totalKeyUnavailable = 0
      for (let idx = 0; idx < entityIds.length; idx += 1) {
        const entity = entityIds[idx]!
        if (skipExcludedQueryIndexEntity(entity)) continue
        const tableName = resolveEntityTableName(em, entity)
        const columns = await getColumnSet(db, tableName)
        const supportsOrg = columns.has('organization_id')
        const supportsTenant = columns.has('tenant_id')
        const supportsDeleted = columns.has('deleted_at')
        const skipsDeletedRows = supportsDeleted || isCustomerProfileEntityType(entity)

        if (!globalFlag && orgId && !supportsOrg) {
          console.warn(`[query_index] ${entity} does not expose organization_id, ignoring --org filter`)
        }
        if (!globalFlag && tenantId && !supportsTenant) {
          console.warn(`[query_index] ${entity} does not expose tenant_id, ignoring --tenant filter`)
        }
        if (!includeDeleted && !skipsDeletedRows) {
          console.warn(`[query_index] ${entity} does not expose deleted_at, cannot skip deleted rows`)
        }

        const scopeLabel = describeScope({
          global: globalFlag,
          orgId,
          tenantId,
          includeDeleted,
          supportsOrg,
          supportsTenant,
          supportsDeleted: skipsDeletedRows,
        })

        console.log(`[${idx + 1}/${entityIds.length}] Rebuilding ${entity}${scopeLabel}`)
        const result = await rebuildEntityIndexes({
          em,
          db,
          entityType: entity,
          tableName,
          orgOverride: orgId,
          tenantOverride: tenantId,
          global: globalFlag,
          includeDeleted,
          limit,
          offset,
          batchSize,
          supportsOrgFilter: supportsOrg,
          supportsTenantFilter: supportsTenant,
          supportsDeletedFilter: supportsDeleted,
        })
        totalProcessed += result.processed
        totalKeyUnavailable += result.keyUnavailable
        if (result.matched === 0) {
          console.log('  -> no rows matched filters')
        } else {
          console.log(`  -> processed ${result.processed} row(s)${describeKeyUnavailable(result.keyUnavailable)}`)
        }
      }

      console.log(`Finished rebuilding all query indexes (processed ${totalProcessed} row(s))${describeKeyUnavailable(totalKeyUnavailable)}`)
    } catch (error) {
      await recordIndexerError(
        { em },
        {
          source: 'query_index',
          handler: 'cli:query_index.rebuild-all',
          error,
          tenantId,
          organizationId: orgId,
          payload: { args },
        },
      )
      throw error
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const reindex: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'reindex',
  async run(rest) {
    const args = parseArgs(rest)
    const entity = stringOption(args, 'entity', 'e')
    const orgId = stringOption(args, 'org', 'organizationId')
    const tenantId = stringOption(args, 'tenant', 'tenantId')
    const force = flagEnabled(args, 'force', 'full')
    const batchSize = toPositiveInt(numberOption(args, 'batch', 'chunk', 'size'))
    const partitionsOption = toPositiveInt(numberOption(args, 'partitions', 'partitionCount', 'parallel'))
    const partitionIndexOptionRaw = numberOption(args, 'partition', 'partitionIndex')
    const resetCoverageFlag = flagEnabled(args, 'resetCoverage')
    const skipResetCoverageFlag = flagEnabled(args, 'skipResetCoverage', 'noResetCoverage')
    const skipPurge = flagEnabled(args, 'skipPurge', 'noPurge')
    if (entity && isReservedSystemEntityType(entity)) {
      console.log(`Skipping reserved system entity ${entity}`)
      return
    }
    if (entity && skipExcludedQueryIndexEntity(entity)) return

    const container = await createRequestContainer()
    const baseEm = (container.resolve('em') as EntityManager)
    const partitionIndexOption =
      partitionIndexOptionRaw === undefined ? undefined : toNonNegativeInt(partitionIndexOptionRaw, 0)
    const partitionCount = Math.max(
      1,
      partitionsOption ?? DEFAULT_REINDEX_PARTITIONS,
    )

    if (partitionIndexOption !== undefined && partitionIndexOption >= partitionCount) {
      console.error(`partitionIndex (${partitionIndexOption}) must be < partitionCount (${partitionCount})`)
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
      return
    }

    const partitionTargets =
      partitionIndexOption !== undefined
        ? [partitionIndexOption]
        : Array.from({ length: partitionCount }, (_, idx) => idx)

    const shouldResetCoverage = (partition: number): boolean => {
      if (resetCoverageFlag) return true
      if (skipResetCoverageFlag) return false
      if (partitionIndexOption !== undefined) return partitionIndexOption === 0
      return partition === partitionTargets[0]
    }

    try {
      if (entity) {
        await recordIndexerLog(
          { em: baseEm },
          {
            source: 'query_index',
            handler: 'cli:query_index.reindex',
            message: `Reindex started for ${entity}`,
            entityType: entity,
            tenantId: tenantId ?? null,
            organizationId: orgId ?? null,
            details: {
              force,
              partitions: partitionTargets.length,
              partitionCount,
              partitionIndex: partitionIndexOption ?? null,
              skipPurge,
            },
          },
        ).catch(() => undefined)
        // Stale rows are swept by `reindexEntity` after the rewrite, sparing every record it
        // failed to rewrite. Deleting the scope up front would lose those for good: under the
        // `reject` policy a record whose tenant key is unavailable is never rewritten (D37).
        // Only a scope the sweep refuses has nothing to rebuild, so it is still purged here.
        if (!skipPurge && tenantId != null && await isTenantlessReindexTarget(baseEm, entity)) {
          console.log(`Purging existing index rows for ${entity}...`)
          await purgeIndexScope(baseEm, { entityType: entity, organizationId: orgId, tenantId })
        }
        console.log(`Reindexing ${entity}${force ? ' (forced)' : ''} in ${partitionTargets.length} partition(s)...`)
        const verbose = isIndexerVerbose()
        const progressState = verbose ? new Map<number, { last: number }>() : null
        const groupedProgress =
          !verbose && partitionTargets.length > 1
            ? createGroupedProgress(`Reindexing ${entity}`, partitionTargets)
            : null
        const renderProgress = (part: number, entityId: string, info: PartitionProgressInfo) => {
          if (!progressState) return
          const state = progressState.get(part) ?? { last: 0 }
          const now = Date.now()
          if (now - state.last < 1000 && info.processed < info.total) return
          state.last = now
          progressState.set(part, state)
          const percent = info.total > 0 ? ((info.processed / info.total) * 100).toFixed(2) : '0.00'
          console.log(
            `     [${entityId}] partition ${part + 1}/${partitionCount}: ${info.processed.toLocaleString()} / ${info.total.toLocaleString()} (${percent}%)`,
          )
        }

        const stats = await Promise.all(
          partitionTargets.map(async (part, idx) => {
            const label = partitionTargets.length > 1 ? ` [partition ${part + 1}/${partitionCount}]` : ''
            if (partitionTargets.length === 1) {
              console.log(`  -> processing${label}`)
            } else if (verbose && idx === 0) {
              console.log(`  -> processing partitions in parallel (count=${partitionTargets.length})`)
            }
            const partitionContainer = await createRequestContainer()
            const partitionEm = partitionContainer.resolve<EntityManager>('em')
            let partitionVectorService: VectorIndexService | null = null
            try {
              partitionVectorService = partitionContainer.resolve<VectorIndexService>('vectorIndexService')
            } catch {
              partitionVectorService = null
            }
            try {
              let progressBar: ProgressBarHandle | null = null
              const useBar = partitionTargets.length === 1
              const partitionStats = await reindexEntity(partitionEm, {
                entityType: entity,
                tenantId,
                organizationId: orgId,
                force,
                batchSize,
                emitVectorizeEvents: false,
                partitionCount,
                partitionIndex: part,
                resetCoverage: shouldResetCoverage(part),
                vectorService: partitionVectorService,
                onProgress(info) {
                  if (useBar) {
                    if (info.total > 0 && !progressBar) {
                      progressBar = createProgressBar(
                        `Reindexing ${entity}${label}`,
                        info.total,
                      ) as ProgressBarHandle
                    }
                    progressBar?.update(info.processed)
                  } else if (groupedProgress) {
                    groupedProgress.onProgress(part, info)
                  } else {
                    renderProgress(part, entity, info)
                  }
                },
              })
              if (progressBar) {
                (progressBar as ProgressBarHandle).complete()
              }
              warnIfReindexRefused(entity, partitionStats)
              if (!useBar && groupedProgress) {
                groupedProgress.onProgress(part, { processed: partitionStats.processed, total: partitionStats.total })
              } else if (!useBar) {
                renderProgress(part, entity, { processed: partitionStats.processed, total: partitionStats.total })
              } else {
                console.log(
                  `     processed ${partitionStats.processed} row(s)${partitionStats.total ? ` (base ${partitionStats.total})` : ''}`,
                )
              }
              return partitionStats.processed
            } finally {
              if (typeof (partitionContainer as any)?.dispose === 'function') {
                await (partitionContainer as any).dispose()
              }
            }
          }),
        )
        groupedProgress?.complete()
        const totalProcessed = stats.reduce((acc, value) => acc + value, 0)
        console.log(`Finished ${entity}: processed ${totalProcessed} row(s) across ${partitionTargets.length} partition(s)`)
        if (partitionIndexOption === undefined) {
          await verifyAndRepairIndexCoverage(baseEm, {
            entityType: entity,
            tenantId,
            organizationId: orgId,
            batchSize,
          })
        }
        await recordIndexerLog(
          { em: baseEm },
          {
            source: 'query_index',
            handler: 'cli:query_index.reindex',
            message: `Reindex completed for ${entity}`,
            entityType: entity,
            tenantId: tenantId ?? null,
            organizationId: orgId ?? null,
            details: {
              processed: totalProcessed,
              partitions: partitionTargets.length,
              partitionCount,
              partitionIndex: partitionIndexOption ?? null,
            },
          },
        ).catch(() => undefined)
        return
      }

      const { getEntityIds } = await import('@open-mercato/shared/lib/encryption/entityIds')
      const entityIds = withoutQueryIndexExcludedEntityTypes(flattenSystemEntityIds(getEntityIds() as Record<string, Record<string, string>>))
      if (!entityIds.length) {
        console.log('No entity definitions registered for query indexing.')
        return
      }
      for (let idx = 0; idx < entityIds.length; idx += 1) {
        const id = entityIds[idx]!
        if (skipExcludedQueryIndexEntity(id)) continue
        await recordIndexerLog(
          { em: baseEm },
          {
            source: 'query_index',
            handler: 'cli:query_index.reindex',
            message: `Reindex started for ${id}`,
            entityType: id,
            tenantId: tenantId ?? null,
            organizationId: orgId ?? null,
            details: {
              force,
              partitions: partitionTargets.length,
              partitionCount,
              partitionIndex: partitionIndexOption ?? null,
              skipPurge,
            },
          },
        ).catch(() => undefined)
        if (tenantId != null && await isTenantlessReindexTarget(baseEm, id)) {
          if (!skipPurge) {
            console.log(`[${idx + 1}/${entityIds.length}] Purging existing index rows for ${id}...`)
            await purgeIndexScope(baseEm, { entityType: id, organizationId: orgId, tenantId })
          }
          console.log(`[${idx + 1}/${entityIds.length}] Skipping ${id}: its table has no tenant_id column, so it is not tenant-scoped`)
          await recordIndexerLog(
            { em: baseEm },
            {
              source: 'query_index',
              handler: 'cli:query_index.reindex',
              message: `Reindex skipped for ${id}: not tenant-scoped`,
              entityType: id,
              tenantId,
              organizationId: orgId ?? null,
              details: { skipped: 'no-tenant-column' },
            },
          ).catch(() => undefined)
          continue
        }
        console.log(
          `[${idx + 1}/${entityIds.length}] Reindexing ${id}${force ? ' (forced)' : ''} in ${partitionTargets.length} partition(s)...`,
        )
        const verbose = isIndexerVerbose()
        const progressState = verbose ? new Map<number, { last: number }>() : null
        const groupedProgress =
          !verbose && partitionTargets.length > 1
            ? createGroupedProgress(`Reindexing ${id}`, partitionTargets)
            : null
        const renderProgress = (part: number, entityId: string, info: PartitionProgressInfo) => {
          if (!progressState) return
          const state = progressState.get(part) ?? { last: 0 }
          const now = Date.now()
          if (now - state.last < 1000 && info.processed < info.total) return
          state.last = now
          progressState.set(part, state)
          const percent = info.total > 0 ? ((info.processed / info.total) * 100).toFixed(2) : '0.00'
          console.log(
            `     [${entityId}] partition ${part + 1}/${partitionCount}: ${info.processed.toLocaleString()} / ${info.total.toLocaleString()} (${percent}%)`,
          )
        }

        const partitionResults = await Promise.all(
          partitionTargets.map(async (part, partitionIdx) => {
            const label = partitionTargets.length > 1 ? ` [partition ${part + 1}/${partitionCount}]` : ''
            if (partitionTargets.length === 1) {
              console.log(`  -> processing${label}`)
            } else if (verbose && partitionIdx === 0) {
              console.log(`  -> processing partitions in parallel (count=${partitionTargets.length})`)
            }
            const partitionContainer = await createRequestContainer()
            const partitionEm = partitionContainer.resolve<EntityManager>('em')
            let partitionVectorService: VectorIndexService | null = null
            try {
              partitionVectorService = partitionContainer.resolve<VectorIndexService>('vectorIndexService')
            } catch {
              partitionVectorService = null
            }
            try {
              let progressBar: ProgressBarHandle | null = null
              const useBar = partitionTargets.length === 1
              const result = await reindexEntity(partitionEm, {
                entityType: id,
                tenantId,
                organizationId: orgId,
                force,
                batchSize,
                emitVectorizeEvents: false,
                partitionCount,
                partitionIndex: part,
                resetCoverage: shouldResetCoverage(part),
                vectorService: partitionVectorService,
                onProgress(info) {
                  if (useBar) {
                    if (info.total > 0 && !progressBar) {
                      progressBar = createProgressBar(`Reindexing ${id}${label}`, info.total) as ProgressBarHandle
                    }
                    progressBar?.update(info.processed)
                  } else if (groupedProgress) {
                    groupedProgress.onProgress(part, info)
                  } else {
                    renderProgress(part, id, info)
                  }
                },
              })
              if (progressBar) {
                (progressBar as ProgressBarHandle).complete()
              }
              warnIfReindexRefused(id, result)
              if (!useBar && groupedProgress) {
                groupedProgress.onProgress(part, { processed: result.processed, total: result.total })
              } else if (!useBar) {
                renderProgress(part, id, { processed: result.processed, total: result.total })
              } else {
                console.log(
                  `     processed ${result.processed} row(s)${result.total ? ` (base ${result.total})` : ''}`,
                )
              }
              return result.processed
            } finally {
              if (typeof (partitionContainer as any)?.dispose === 'function') {
                await (partitionContainer as any).dispose()
              }
            }
          }),
        )
        groupedProgress?.complete()
        const totalProcessed = partitionResults.reduce((acc, value) => acc + value, 0)
        console.log(`  -> ${id} complete: processed ${totalProcessed} row(s) across ${partitionTargets.length} partition(s)`)
        if (partitionIndexOption === undefined) {
          await verifyAndRepairIndexCoverage(baseEm, {
            entityType: id,
            tenantId,
            organizationId: orgId,
            batchSize,
          })
        }
        await recordIndexerLog(
          { em: baseEm },
          {
            source: 'query_index',
            handler: 'cli:query_index.reindex',
            message: `Reindex completed for ${id}`,
            entityType: id,
            tenantId: tenantId ?? null,
            organizationId: orgId ?? null,
            details: {
              processed: totalProcessed,
              partitions: partitionTargets.length,
              partitionCount,
              partitionIndex: partitionIndexOption ?? null,
            },
          },
        ).catch(() => undefined)
      }
      console.log(`Finished reindexing ${entityIds.length} entities`)
    } catch (error) {
      const targetLabel = entity ?? 'multiple entities'
      await recordIndexerLog(
        { em: baseEm },
        {
          source: 'query_index',
          handler: 'cli:query_index.reindex',
          level: 'warn',
          message: `Reindex failed for ${targetLabel}`,
          entityType: entity ?? null,
          tenantId: tenantId ?? null,
          organizationId: orgId ?? null,
          details: {
            error: error instanceof Error ? error.message : String(error),
          },
        },
      ).catch(() => undefined)
      await recordIndexerError(
        { em: baseEm },
        {
          source: 'query_index',
          handler: 'cli:query_index.reindex',
          error,
          entityType: entity ?? null,
          tenantId,
          organizationId: orgId ?? null,
          payload: {
            args,
            partitionTargets,
            partitionCount,
            partitionIndex: partitionIndexOption,
            force,
            skipPurge,
          },
        },
      )
      throw error
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const purge: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'purge',
  async run(rest) {
    const args = parseArgs(rest)
    const entity = stringOption(args, 'entity', 'e')
    const orgId = stringOption(args, 'org', 'organizationId')
    const tenantId = stringOption(args, 'tenant', 'tenantId')

    const container = await createRequestContainer()
    let em: EntityManager | null = null
    try {
      em = (container.resolve('em') as EntityManager)
    } catch {
      em = null
    }

    try {
      const bus = container.resolve('eventBus') as {
        emitEvent(event: string, payload: any, options?: any): Promise<void>
      }
      if (entity) {
        await bus.emitEvent(
          'query_index.purge',
          { entityType: entity, organizationId: orgId, tenantId },
          { persistent: true, tenantId: tenantId ?? null, organizationId: orgId ?? null },
        )
        await recordIndexerLog(
          { em: em ?? undefined },
          {
            source: 'query_index',
            handler: 'cli:query_index.purge',
            message: `Purge requested for ${entity}`,
            entityType: entity,
            tenantId: tenantId ?? null,
            organizationId: orgId ?? null,
          },
        ).catch(() => undefined)
        console.log(`Scheduled purge for ${entity}`)
        return
      }

      const { getEntityIds } = await import('@open-mercato/shared/lib/encryption/entityIds')
      const entityIds = withoutQueryIndexExcludedEntityTypes(flattenSystemEntityIds(getEntityIds() as Record<string, Record<string, string>>))
      for (const id of entityIds) {
        await bus.emitEvent(
          'query_index.purge',
          { entityType: id, organizationId: orgId, tenantId },
          { persistent: true, tenantId: tenantId ?? null, organizationId: orgId ?? null },
        )
        await recordIndexerLog(
          { em: em ?? undefined },
          {
            source: 'query_index',
            handler: 'cli:query_index.purge',
            message: `Purge requested for ${id}`,
            entityType: id,
            tenantId: tenantId ?? null,
            organizationId: orgId ?? null,
            details: { mode: 'bulk' },
          },
        ).catch(() => undefined)
      }
      console.log(`Scheduled purge for ${entityIds.length} entities`)
    } catch (error) {
      await recordIndexerLog(
        { em: em ?? undefined },
        {
          source: 'query_index',
          handler: 'cli:query_index.purge',
          level: 'warn',
          message: `Purge scheduling failed${entity ? ` for ${entity}` : ''}`,
          entityType: entity ?? null,
          tenantId: tenantId ?? null,
          organizationId: orgId ?? null,
          details: { error: error instanceof Error ? error.message : String(error) },
        },
      ).catch(() => undefined)
      await recordIndexerError(
        { em: em ?? undefined },
        {
          source: 'query_index',
          handler: 'cli:query_index.purge',
          error,
          entityType: entity ?? null,
          tenantId,
          organizationId: orgId,
          payload: { args },
        },
      )
      throw error
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const searchTokensStatus: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance',
  command: 'search-tokens:status',
  async run(rest) {
    const args = parseArgs(rest)
    const hasTenantOption = Object.prototype.hasOwnProperty.call(args, 'tenant')
      || Object.prototype.hasOwnProperty.call(args, 'tenantId')
    const tenantArg = stringOption(args, 'tenant', 'tenantId')
    const jsonOutput = flagEnabled(args, 'json')
    if (hasTenantOption && !tenantArg) {
      console.error('Invalid --tenant: expected a valid UUID or "null".')
      process.exitCode = 1
      return
    }
    if (tenantArg && tenantArg !== 'null' && !isSearchTokenUuid(tenantArg)) {
      console.error(`Invalid --tenant UUID: ${tenantArg}`)
      process.exitCode = 1
      return
    }
    const tenantId = tenantArg === 'null' ? null : tenantArg

    const container = await createRequestContainer()
    try {
      const em = container.resolve('em') as EntityManager
      let kmsService: KmsService | null = null
      try {
        kmsService = container.resolve('kmsService') as KmsService
      } catch {
        kmsService = null
      }
      let encryptionService: WriteKeyService | null = null
      try {
        encryptionService = container.resolve('tenantEncryptionService') as WriteKeyService
      } catch {
        encryptionService = null
      }
      const report = await getSearchTokensStatus(em, {
        tenantId,
        kmsService,
        encryptionService: encryptionService ?? undefined,
      })
      if (jsonOutput) {
        console.log(JSON.stringify(report, null, 2))
        return
      }
      console.log(`Storage mode: ${report.storageMode}`)
      console.log(`Migration phase: ${report.phase}`)
      console.log(
        `Tables: search_tokens_v2=${report.tables.hasShadowTable ? 'present' : 'absent'}, ` +
        `search_tokens_legacy=${report.tables.hasLegacyTable ? 'present' : 'absent'}`,
      )
      const entityWarn = report.dictionary.entityTypes.warning ? ' [WARNING: nearing smallint capacity]' : ''
      const fieldWarn = report.dictionary.fields.warning ? ' [WARNING: nearing integer capacity]' : ''
      console.log(
        `Dictionaries: entity_types=${report.dictionary.entityTypes.count}/${report.dictionary.entityTypes.capacity}${entityWarn}, ` +
        `fields=${report.dictionary.fields.count}/${report.dictionary.fields.capacity}${fieldWarn}`,
      )
      console.log(
        `Backfill partitions: completed=${report.backfill.completedPartitions}/${report.backfill.totalPartitions}, ` +
        `running=${report.backfill.runningPartitions}, failed=${report.backfill.failedPartitions}, ` +
        `processedRows=${report.backfill.processedRows}`,
      )
      if (report.tables.hasShadowTable) {
        const indexSummary = report.shadowIndexes
          .map((idx) => `${idx.name}:${idx.exists ? (idx.valid ? 'valid' : 'INVALID') : 'missing'}`)
          .join(', ')
        console.log(`Shadow indexes: ${indexSummary}`)
      }
      if (report.keyVersions.length > 0) {
        console.log('Key versions:')
        for (const entry of report.keyVersions) {
          console.log(`  tenant=${entry.tenantId ?? '<global>'} key_version=${entry.keyVersion} rows=${entry.rowCount}`)
        }
      } else {
        console.log('Key versions: (no compact token rows)')
      }
      if (report.keyVersionCollisionWithOldKey) {
        console.log(
          'WARNING: 15-bit key_version collision detected between the active write key and an older read key. ' +
          'Run search-tokens:rekey --tenant <uuid> --force (or --global --force) before retiring the previous key.',
        )
      }
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const searchTokensBackfill: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance',
  command: 'search-tokens:backfill',
  async run(rest) {
    const args = parseArgs(rest)
    const hasTenantOption = Object.prototype.hasOwnProperty.call(args, 'tenant')
      || Object.prototype.hasOwnProperty.call(args, 'tenantId')
    const tenantArg = stringOption(args, 'tenant', 'tenantId')
    if (hasTenantOption && !tenantArg) {
      console.error('Invalid --tenant: expected a valid UUID or "null".')
      process.exitCode = 1
      return
    }
    if (tenantArg && tenantArg !== 'null' && !isSearchTokenUuid(tenantArg)) {
      console.error(`Invalid --tenant UUID: "${tenantArg}". Pass a valid UUID or "null".`)
      process.exitCode = 1
      return
    }
    const tenantId = tenantArg === 'null' ? null : tenantArg
    const hasEntityOption = Object.prototype.hasOwnProperty.call(args, 'entity')
      || Object.prototype.hasOwnProperty.call(args, 'entityType')
    const entityType = stringOption(args, 'entity', 'entityType')
    if (hasEntityOption && !entityType) {
      console.error('Invalid --entity: expected a non-empty entity type.')
      process.exitCode = 1
      return
    }
    const parsedPartitions = parseExplicitPositiveIntOption(args, '--partitions', PG_INT2_MAX, 'partitions', 'p')
    if (!parsedPartitions.ok) {
      console.error(parsedPartitions.error)
      process.exitCode = 1
      return
    }
    const partitions = parsedPartitions.value ?? SEARCH_TOKENS_DEFAULT_PARTITIONS
    const parsedPartitionIndex = parseExplicitNonNegativeIntOption(
      args,
      '--partition-index',
      partitions - 1,
      'partition-index',
      'partitionIndex',
    )
    if (!parsedPartitionIndex.ok) {
      console.error(parsedPartitionIndex.error)
      process.exitCode = 1
      return
    }
    const parsedBatch = parseExplicitPositiveIntOption(args, '--batch', PG_INT4_MAX, 'batch', 'batchSize', 'batch-size')
    if (!parsedBatch.ok) {
      console.error(parsedBatch.error)
      process.exitCode = 1
      return
    }
    const partitionIndex = parsedPartitionIndex.value
    const batchSize = parsedBatch.value ?? SEARCH_TOKENS_DEFAULT_BACKFILL_BATCH
    const skipIndexes = flagEnabled(args, 'skip-indexes', 'skipIndexes')
    const resume = args.resume !== undefined ? flagEnabled(args, 'resume') : true
    const force = flagEnabled(args, 'force')

    const container = await createRequestContainer()
    try {
      const em = container.resolve('em') as EntityManager
      let kmsService: KmsService | null = null
      try {
        kmsService = container.resolve('kmsService') as KmsService
      } catch {
        kmsService = null
      }
      let encryptionService: WriteKeyService | null = null
      try {
        encryptionService = container.resolve('tenantEncryptionService') as WriteKeyService
      } catch {
        encryptionService = null
      }
      let eventBus: Pick<EventBus, 'emitEvent'> | null = null
      try {
        eventBus = container.resolve('eventBus') as Pick<EventBus, 'emitEvent'>
      } catch {
        eventBus = null
      }

      const result = await backfillSearchTokens(em, {
        tenantId,
        entityType,
        partitions,
        partitionIndex,
        batchSize,
        skipIndexes,
        resume,
        force,
        kmsService,
        encryptionService: encryptionService ?? undefined,
        eventBus,
      })
      if (result.skippedReason === 'search-disabled') {
        console.log('Search tokens backfill skipped: search tokens are disabled (OM_SEARCH_ENABLED=false).')
        return
      }
      if (entityType && result.entitiesProcessed === 0) {
        console.error(`No search-token backfill targets matched --entity "${entityType}".`)
        process.exitCode = 1
        return
      }
      const partitionInfo = partitionIndex !== undefined ? `, partition=${partitionIndex}/${partitions}` : ''
      console.log(
        `Search tokens backfill complete (target=${result.targetTable}, entities=${result.entitiesProcessed}${partitionInfo}, ` +
        `scanned=${result.rowsScanned}, written=${result.rowsWritten}, ` +
        `cleared=${result.rowsCleared}, catchUpScanned=${result.catchUpRowsScanned}, ` +
        `indexesBuilt=${result.indexesBuilt})`,
      )
    } catch (error) {
      if (error instanceof SearchTokenKeyConfigurationError) {
        console.error(error.message)
        process.exitCode = 78
        return
      }
      throw error
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const searchTokensBuildIndexes: ModuleCli = {
  databaseAccess: 'maintenance',
  command: 'search-tokens:build-indexes',
  async run(rest) {
    const args = parseArgs(rest)
    const noConcurrently = flagEnabled(args, 'no-concurrently', 'noConcurrently')
    const container = await createRequestContainer()
    try {
      const em = container.resolve('em') as EntityManager
      const result = await buildSearchTokenIndexes(em, { concurrently: !noConcurrently })
      console.log(
        `Shadow indexes ready (built=${result.indexesBuilt.join(', ') || 'none'}, ` +
        `invalidStubsDropped=${result.invalidStubsDropped.join(', ') || 'none'}, phase=${result.phase})`,
      )
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const searchTokensSwap: ModuleCli = {
  databaseAccess: 'maintenance',
  command: 'search-tokens:swap',
  async run(rest) {
    const args = parseArgs(rest)
    const dropLegacy = flagEnabled(args, 'drop-legacy', 'dropLegacy')
    const parsedLockTimeoutMs = parseExplicitPositiveIntOption(args, '--lock-timeout-ms', PG_INT4_MAX, 'lock-timeout-ms', 'lockTimeoutMs')
    if (!parsedLockTimeoutMs.ok) {
      console.error(parsedLockTimeoutMs.error)
      process.exitCode = 1
      return
    }
    const parsedRetries = parseExplicitPositiveIntOption(args, '--retries', PG_INT4_MAX, 'retries')
    if (!parsedRetries.ok) {
      console.error(parsedRetries.error)
      process.exitCode = 1
      return
    }
    const lockTimeoutMs = parsedLockTimeoutMs.value ?? SEARCH_TOKENS_DEFAULT_LOCK_TIMEOUT_MS
    const retries = parsedRetries.value ?? SEARCH_TOKENS_DEFAULT_SWAP_RETRIES

    const container = await createRequestContainer()
    try {
      const em = container.resolve('em') as EntityManager
      let eventBus: Pick<EventBus, 'emitEvent'> | null = null
      try {
        eventBus = container.resolve('eventBus') as Pick<EventBus, 'emitEvent'>
      } catch {
        eventBus = null
      }
      const result = await swapSearchTokensTables(em, {
        dropLegacy,
        lockTimeoutMs,
        retries,
        eventBus,
      })
      console.log(
        `Search tokens table swap completed (attempts=${result.attempts}, legacyDropped=${result.legacyDropped}, phase=${result.phase})`,
      )
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const searchTokensDropLegacy: ModuleCli = {
  databaseAccess: 'maintenance',
  command: 'search-tokens:drop-legacy',
  async run(rest) {
    const args = parseArgs(rest)
    const confirm = strictConfirmFlag(args, 'yes', 'y')
    if (!confirm.ok) {
      console.error(confirm.error)
      process.exitCode = 1
      return
    }
    if (!confirm.confirmed) {
      console.error('Refusing to drop search_tokens_legacy without --yes confirmation flag.')
      process.exitCode = 1
      return
    }
    const container = await createRequestContainer()
    try {
      const em = container.resolve('em') as EntityManager
      const result = await dropLegacySearchTokensTable(em)
      console.log(result.dropped ? 'Dropped search_tokens_legacy.' : 'search_tokens_legacy does not exist (nothing to drop).')
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const searchTokensRekey: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance',
  command: 'search-tokens:rekey',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantArg = stringOption(args, 'tenant', 'tenantId')
    const hasTenantOption = Object.prototype.hasOwnProperty.call(args, 'tenant')
      || Object.prototype.hasOwnProperty.call(args, 'tenantId')
    const globalScope = flagEnabled(args, 'global')
    if (globalScope && (tenantArg !== undefined || hasTenantOption)) {
      console.error('Cannot combine --global with --tenant. Pass either --global or --tenant <uuid>.')
      process.exitCode = 1
      return
    }
    if (!globalScope && !tenantArg) {
      console.error('Missing required --tenant <uuid> (or --global for null-tenant global catalogue rows).')
      process.exitCode = 1
      return
    }
    if (!globalScope && tenantArg && tenantArg !== 'null' && !isSearchTokenUuid(tenantArg)) {
      console.error(`Invalid --tenant UUID: "${tenantArg}". Pass a valid UUID or use --global.`)
      process.exitCode = 1
      return
    }
    const tenantId = globalScope || tenantArg === 'null' ? null : tenantArg!
    const hasEntityOption = Object.prototype.hasOwnProperty.call(args, 'entity')
      || Object.prototype.hasOwnProperty.call(args, 'entityType')
    const entityType = stringOption(args, 'entity', 'entityType')
    if (hasEntityOption && !entityType) {
      console.error('Invalid --entity: expected a non-empty entity type.')
      process.exitCode = 1
      return
    }
    const parsedBatch = parseExplicitPositiveIntOption(args, '--batch', PG_INT4_MAX, 'batch', 'batchSize', 'batch-size')
    if (!parsedBatch.ok) {
      console.error(parsedBatch.error)
      process.exitCode = 1
      return
    }
    const parsedPartitions = parseExplicitPositiveIntOption(args, '--partitions', PG_INT2_MAX, 'partitions', 'p')
    if (!parsedPartitions.ok) {
      console.error(parsedPartitions.error)
      process.exitCode = 1
      return
    }
    const batchSize = parsedBatch.value ?? SEARCH_TOKENS_DEFAULT_BACKFILL_BATCH
    const partitions = parsedPartitions.value ?? SEARCH_TOKENS_DEFAULT_PARTITIONS
    const parsedPartitionIndex = parseExplicitNonNegativeIntOption(
      args,
      '--partition-index',
      partitions - 1,
      'partition-index',
      'partitionIndex',
    )
    if (!parsedPartitionIndex.ok) {
      console.error(parsedPartitionIndex.error)
      process.exitCode = 1
      return
    }
    const partitionIndex = parsedPartitionIndex.value
    const resume = args.resume !== undefined ? flagEnabled(args, 'resume') : true
    const force = flagEnabled(args, 'force')

    const container = await createRequestContainer()
    try {
      const em = container.resolve('em') as EntityManager
      let kmsService: KmsService | null = null
      try {
        kmsService = container.resolve('kmsService') as KmsService
      } catch {
        kmsService = null
      }
      let encryptionService: WriteKeyService | null = null
      try {
        encryptionService = container.resolve('tenantEncryptionService') as WriteKeyService
      } catch {
        encryptionService = null
      }
      let eventBus: Pick<EventBus, 'emitEvent'> | null = null
      try {
        eventBus = container.resolve('eventBus') as Pick<EventBus, 'emitEvent'>
      } catch {
        eventBus = null
      }
      const result = await rekeySearchTokens(em, {
        tenantId,
        entityType,
        batchSize,
        partitions,
        partitionIndex,
        resume,
        force,
        kmsService,
        encryptionService: encryptionService ?? undefined,
        eventBus,
      })
      if (result.skippedReason === 'search-disabled') {
        console.log('Search tokens rekey skipped: search tokens are disabled (OM_SEARCH_ENABLED=false).')
        return
      }
      if (entityType && result.entitiesScanned === 0) {
        console.error(`No search-token rekey targets matched --entity "${entityType}".`)
        process.exitCode = 1
        return
      }
      const partitionInfo = partitionIndex !== undefined ? `, partition=${partitionIndex}/${partitions}` : ''
      if (result.remainingStaleRows > 0) {
        const staleTypesInfo = result.remainingStaleEntityTypes.length > 0
          ? `, staleEntityTypes=[${result.remainingStaleEntityTypes.join(', ')}]`
          : ''
        console.error(
          `Search tokens rekey incomplete: ${result.remainingStaleRows} stale row(s) still on old key_version ` +
          `(tenant=${result.tenantId ?? '<global>'}${partitionInfo}, targetKeyVersion=${result.targetKeyVersion}, ` +
          `entities=${result.entitiesScanned}, scanned=${result.recordsScanned}, rekeyed=${result.recordsRekeyed}${staleTypesInfo}). ` +
          `Re-run search-tokens:rekey before retiring the previous key.`,
        )
        process.exitCode = 1
        return
      }
      console.log(
        `Search tokens rekey complete (tenant=${result.tenantId ?? '<global>'}${partitionInfo}, ` +
        `targetKeyVersion=${result.targetKeyVersion}, entities=${result.entitiesScanned}, ` +
        `scanned=${result.recordsScanned}, rekeyed=${result.recordsRekeyed}, remainingStaleRows=${result.remainingStaleRows})`,
      )
    } catch (error) {
      if (error instanceof SearchTokenKeyConfigurationError) {
        console.error(error.message)
        process.exitCode = 78
        return
      }
      throw error
    } finally {
      if (typeof (container as any)?.dispose === 'function') {
        await (container as any).dispose()
      }
    }
  },
}

const searchTokensPurge: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance',
  command: 'search-tokens:purge',
  async run(rest) {
    const args = parseArgs(rest)
    const hasEntityOption = Object.prototype.hasOwnProperty.call(args, 'entity')
      || Object.prototype.hasOwnProperty.call(args, 'e')
      || Object.prototype.hasOwnProperty.call(args, 'entityType')
    const entity = stringOption(args, 'entity', 'e', 'entityType')
    const excluded = flagEnabled(args, 'excluded')

    if (hasEntityOption && !entity) {
      console.error('Invalid --entity: expected a non-empty entity type.')
      process.exitCode = 1
      return
    }
    if (entity && excluded) {
      console.error('Cannot combine --entity with --excluded. Pass either --entity <module:entity> or --excluded.')
      process.exitCode = 1
      return
    }
    if (!entity && !excluded) {
      console.error(
        'Usage: mercato query_index search-tokens:purge (--entity <module:entity> | --excluded) ' +
        '(--tenant <uuid|null> | --all-tenants) [--org <uuid|null>] [--include-index] [--batch <n>] [--dry-run]',
      )
      process.exitCode = 1
      return
    }

    const hasTenantOption = Object.prototype.hasOwnProperty.call(args, 'tenant')
      || Object.prototype.hasOwnProperty.call(args, 'tenantId')
    const tenantArg = stringOption(args, 'tenant', 'tenantId')
    const allTenants = flagEnabled(args, 'all-tenants', 'allTenants', 'global')
    if (allTenants && (hasTenantOption || tenantArg !== undefined)) {
      console.error('Cannot combine --all-tenants/--global with --tenant. Pass either --tenant <uuid|null> or --all-tenants.')
      process.exitCode = 1
      return
    }
    if (!allTenants && !hasTenantOption && tenantArg === undefined) {
      console.error(
        'Missing required --tenant <uuid|null> (or pass --all-tenants for a deliberate maintenance-only global purge).',
      )
      process.exitCode = 1
      return
    }
    if (hasTenantOption && !tenantArg) {
      console.error('Invalid --tenant: expected a valid UUID or "null".')
      process.exitCode = 1
      return
    }
    if (tenantArg && tenantArg !== 'null' && !isSearchTokenUuid(tenantArg)) {
      console.error(`Invalid --tenant UUID: "${tenantArg}". Pass a valid UUID or "null".`)
      process.exitCode = 1
      return
    }
    const tenantId = allTenants ? undefined : (tenantArg === 'null' ? null : tenantArg!)
    if (isDatabaseRuntimeEnabled() && (allTenants || tenantId === null)) {
      if (currentDatabaseExecutionContext()?.kind !== 'maintenance') {
        console.error('Refusing unscoped/global search-tokens:purge outside a classified maintenance database context.')
        process.exitCode = 1
        return
      }
    }

    const hasOrgOption = Object.prototype.hasOwnProperty.call(args, 'org')
      || Object.prototype.hasOwnProperty.call(args, 'organizationId')
    const orgArg = stringOption(args, 'org', 'organizationId')
    if (hasOrgOption && !orgArg) {
      console.error('Invalid --org: expected a valid UUID or "null".')
      process.exitCode = 1
      return
    }
    if (orgArg && orgArg !== 'null' && !isSearchTokenUuid(orgArg)) {
      console.error(`Invalid --org UUID: "${orgArg}". Pass a valid UUID or "null".`)
      process.exitCode = 1
      return
    }
    const organizationId = orgArg === undefined ? undefined : (orgArg === 'null' ? null : orgArg)

    const parsedBatch = parseExplicitPositiveIntOption(args, '--batch', PG_INT4_MAX, 'batch', 'batchSize', 'batch-size')
    if (!parsedBatch.ok) {
      console.error(parsedBatch.error)
      process.exitCode = 1
      return
    }
    const batchSize = parsedBatch.value ?? SEARCH_TOKENS_DEFAULT_PURGE_BATCH
    const includeIndex = flagEnabled(args, 'include-index', 'includeIndex')
    const dryRun = flagEnabled(args, 'dry-run', 'dryRun')

    const targetEntityTypes = excluded
      ? Array.from(
        new Set([
          ...getExcludedQueryIndexEntities(),
          ...getReservedSystemEntityTypes().filter((id) => id.startsWith('query_index:')),
        ]),
      )
      : [entity!]

    const container = await createRequestContainer()
    try {
      const em = container.resolve('em') as EntityManager
      const result = await purgeSearchTokens(em, {
        entityTypes: targetEntityTypes,
        tenantId,
        ...(allTenants ? { allTenants: true } : {}),
        organizationId,
        includeIndex,
        batchSize,
        dryRun,
      })
      const modeLabel = dryRun ? 'Dry-run' : 'Purge'
      for (const entry of result.entities) {
        const tokenCount = dryRun ? entry.tokensMatched : entry.tokensDeleted
        const shadowSuffix = entry.shadowTokensMatched > 0 || entry.shadowTokensDeleted > 0
          ? `, shadowTokens=${dryRun ? entry.shadowTokensMatched : entry.shadowTokensDeleted}`
          : ''
        const indexSuffix = includeIndex
          ? `, entity_indexes=${dryRun ? entry.indexRowsMatched : entry.indexRowsDeleted}, entity_index_coverage=${dryRun ? entry.coverageRowsMatched : entry.coverageRowsDeleted}`
          : ''
        console.log(
          `  -> ${entry.entityType}: search_tokens=${tokenCount}${shadowSuffix}${indexSuffix}`,
        )
      }
      const totalTokens = dryRun ? result.totalTokensMatched : result.totalTokensDeleted
      const totalShadowSuffix = result.totalShadowTokensMatched > 0 || result.totalShadowTokensDeleted > 0
        ? `, shadowTokens=${dryRun ? result.totalShadowTokensMatched : result.totalShadowTokensDeleted}`
        : ''
      const totalIndexSuffix = includeIndex
        ? `, entity_indexes=${dryRun ? result.totalIndexRowsMatched : result.totalIndexRowsDeleted}, entity_index_coverage=${dryRun ? result.totalCoverageRowsMatched : result.totalCoverageRowsDeleted}`
        : ''
      console.log(
        `${modeLabel} complete (storageMode=${result.storageMode}, entities=${result.entities.length}, ` +
        `batchSize=${result.batchSize}, search_tokens=${totalTokens}${totalShadowSuffix}${totalIndexSuffix})`,
      )
      console.log(SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE)
    } finally {
      const disposable = container as { dispose?: () => Promise<void> } | null | undefined
      if (typeof disposable?.dispose === 'function') {
        await disposable.dispose()
      }
    }
  },
}

export default [
  rebuild,
  rebuildAll,
  reindex,
  purge,
  searchTokensStatus,
  searchTokensBackfill,
  searchTokensBuildIndexes,
  searchTokensSwap,
  searchTokensDropLegacy,
  searchTokensRekey,
  searchTokensPurge,
]
