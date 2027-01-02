import { bindNotIlikeValueSource, buildNotIlikeJsonPredicate, buildNotIlikePredicate, prepareNotIlikeFilters } from '@open-mercato/shared/lib/query/not-ilike'
import {
  assertAccentSearchColumnsExist,
  assertSearchRelevanceColumnsExist,
  buildAccentSearchPredicate,
  buildSearchRelevanceOrderExpressions,
  validateAccentSearchPredicate,
} from '@open-mercato/shared/lib/query/accent-search'
import { isReadReplicaEligible, replicaFallbackReason, runReadWithFallback } from '@open-mercato/shared/lib/db/read-routing'
import { resolveQueryIndexSourceTableMetadata } from './subscriber-scope'
import type { AccentSearchPredicate, QueryEngine, QueryOptions, QueryResult, QueryResultMeta, EncryptedSortRowCapWarning, ListCountCapWarning, FilterOp, Filter, QueryCustomFieldSource, PartialIndexWarning, QueryExtensionsConfig, SearchRelevanceOrder, Sort } from '@open-mercato/shared/lib/query/types'
import { SortDir } from '@open-mercato/shared/lib/query/types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { BasicQueryEngine, resolveEntityTableName as resolveFallbackEntityTableName, resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import { isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import {
  prepareOverlapFilters,
  buildArrayColumnNoOverlapPredicate,
  buildArrayColumnOverlapPredicate,
  buildJsonbNoOverlapPredicate,
  buildJsonbOverlapPredicate,
  normalizeOverlapValues,
} from '@open-mercato/shared/lib/query/overlap'
import { type Kysely, sql, type RawBuilder, type ExpressionBuilder } from 'kysely'
import type { EventBus } from '@open-mercato/events'
import { beginCoverageRead, readCoverageSnapshot, refreshCoverageSnapshotForRead } from './coverage'
import { markCoverageReadHint } from './coverage-refresh-hint'
import { isQueryIndexEntityExcluded } from './entity-exclusions'
import { createProfiler, shouldEnableProfiler, type Profiler } from '@open-mercato/shared/lib/profiler'
import type { VectorIndexService } from '@open-mercato/search/vector'
import { decryptIndexDocCustomFields } from '@open-mercato/shared/lib/encryption/indexDoc'
import { canResolveServiceReadDeks, type TenantKeyService } from '@open-mercato/shared/lib/encryption/serviceKeys'
import { decryptCustomEntityDocument, isCustomEntityDocumentCiphertext, type CustomEntityDocumentField } from '@open-mercato/shared/lib/encryption/customEntityDoc'
import type { TenantDataEncryptionService, TenantFieldDecryptor } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  DECLINED_ENCRYPTED_SORT_LOG_MESSAGE,
  DECRYPT_REFUSAL_LOG_MESSAGE,
  DecryptRefusalTally,
  resolveDecryptEnabled,
  resolveDecryptScope,
  resolveRowDecryptScope,
} from '@open-mercato/shared/lib/encryption/decryptScope'
import {
  buildCustomFieldKindIndex,
  createCustomFieldKindMapResolver,
  emptyCustomFieldKindIndex,
  mergeCustomFieldKindIndexes,
  type CustomFieldKindIndex,
  type CustomFieldKindMapResolver,
} from '@open-mercato/shared/lib/custom-fields/kinds'
import { parseBooleanToken, parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  applyJoinFilters,
  normalizeFilters,
  buildGroupedJoinFilterPredicates,
  partitionFilters,
  resolveJoins,
  type BaseFilter,
  type NormalizedFilter,
  type ResolvedJoin,
} from '@open-mercato/shared/lib/query/join-utils'
import { resolveSearchConfig, type SearchConfig } from '@open-mercato/shared/lib/search/config'
import { isEncryptedLikeField, resolveEncryptedLikeFieldSet } from '@open-mercato/shared/lib/query/engine'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { buildArrayBoundListPredicate, normalizeMembership } from '@open-mercato/shared/lib/query/array-bound-list'
import {
  buildMultiFieldSearchTokensSubquery,
  buildSearchTokensSubquery,
  prepareCompactSearchTokenReadContext,
  supportsMultiFieldSearchTokenSubquery,
  type CompactSearchTokenReadContext,
} from '@open-mercato/shared/lib/search/tokenLookup'
import {
  detectSearchTokenStorageMode,
  invalidateAllSearchTokenSchemaCaches,
  isSearchTokenSchemaMismatchError,
  type SearchTokenStorageMode,
} from '@open-mercato/shared/lib/search/storageMode'
import { clearSearchTokenDictionaryCache } from '@open-mercato/shared/lib/search/dictionary'
import type { WriteKeyService } from '@open-mercato/shared/lib/encryption/serviceKeys'
import {
  clearSearchTokenPresenceCache,
  createSearchTokenAvailability,
  isSearchFilterOp,
  hasSearchFilter,
  type SearchTokenAvailability,
  type SearchTokenProbeDb,
  type SearchTokenProbeQueryBuilder,
} from '@open-mercato/shared/lib/search/availability'
import { tokenizeQueryForField } from '@open-mercato/shared/lib/search/tokenize'
import {
  isLongTextSearchField,
  isPlaintextBypassField,
  resolveEntitySearchFieldPolicy,
  resolveEntityTokenParentSource,
  type ResolvedEntitySearchFieldPolicy,
} from '@open-mercato/shared/lib/search/fieldPolicy'
import { buildContainmentPatterns } from '@open-mercato/shared/lib/search/containment'
import { buildTokenContainmentPatterns, buildTokenContainmentPredicate } from '@open-mercato/shared/lib/search/tokenContainment'
import { runBeforeQueryPipeline, runAfterQueryPipeline, type QueryExtensionContext } from '@open-mercato/shared/lib/query/query-extension-runner'
import { warnOnCiphertextLikeFallback, warnOnQueryCiphertextEqualityFilters, type CiphertextSearchWarning } from '@open-mercato/shared/lib/query/ciphertext-search-warning'
import {
  fieldNameCandidates,
  matchEncryptedSortFields,
  resolveEncryptedFieldNames,
  resolveEncryptedSortFields,
  resolveEncryptedSortMaxRows,
  selectSortedPage,
} from '@open-mercato/shared/lib/query/encrypted-sort'
import { LIST_COUNT_ALIAS, resolveListCountCap, takeListCount } from '@open-mercato/shared/lib/query/count-cap'
import { queryExportContinuation, registerExportContinuation, type ExportPage } from '@open-mercato/shared/lib/query/export-continuation'
import type { ScopedIdRead } from '@open-mercato/shared/lib/query/scoped-id-read-batch'
import { getSortFields, resolveBaseSortExpression } from '@open-mercato/shared/lib/query/sort-fields'
import {
  buildCustomFieldDefinitionIndexFromRows,
  isCustomFieldDefinitionInOrganizationScope,
  resolveCfDefIndexOrgCandidates,
  resolveCustomFieldQueryOrganizationScope,
  resolveCustomFieldSearchMetaFromDefinitions,
  stripInvisibleCustomFieldKeysFromRecords,
  type CustomFieldDefinitionRow,
} from '@open-mercato/shared/lib/crud/custom-field-definition-index'
import { decryptSortCandidatesLean, mapWithConcurrency, mapWithConcurrencyYielding } from '@open-mercato/shared/lib/query/bounded-decrypt'
import { emptyQueryResult, prepareQueryRowAccess, resolveAccessScopeQueryHook, type AccessScopeQueryHookResolver } from '@open-mercato/shared/lib/query/row-access'
import { resolveAccessScopeFieldHook, validateQueryFieldAccess, type AccessScopeFieldHookResolver } from '@open-mercato/shared/lib/query/field-access'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CacheStrategy } from '@open-mercato/cache'
import { createDefinitionsCacheTags } from '@open-mercato/core/modules/entities/api/definitions.cache'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { createBoundedTtlMemo, type BoundedTtlMemo } from '@open-mercato/shared/lib/query/bounded-ttl-memo'

function resolveEntityTableName(em: EntityManager, entity: string): string {
  return resolveQueryIndexSourceTableMetadata(em, entity)?.table ?? resolveFallbackEntityTableName(em, entity)
}

const logger = createLogger('query_index').child({ component: 'engine' })

function customDocumentValue(row: Record<string, unknown>, field: string, prefixedOnly = false): unknown {
  if (prefixedOnly && !/^cf[:_]/.test(field)) return row[field]
  const bare = field.replace(/^cf[:_]/, '')
  const prefixed = row[field] ?? row[`cf_${bare.replace(/[^a-zA-Z0-9_]/g, '_')}`] ?? row[`cf:${bare}`]
  return prefixedOnly ? prefixed : prefixed ?? row[bare]
}

const SEALED_DOCUMENT_SERVICE_ERROR_CODE = 'query_index.custom_entity_document_service_incompatible'

/**
 * A custom-entity document is opened with the tenant's read keys (`getReadDeks`, or the single
 * `getDek` key of an older replacement), so an encryption
 * service that offers neither leaves every protected value sealed. Returning those values would
 * hand ciphertext to the caller as if it were the field's content, so the query fails instead. A
 * service that reports encryption as switched off is exempt: sealed values are that state's
 * expected reading.
 */
function createSealedDocumentServiceError(entity: string): Error {
  const error = new Error('[internal] QueryEngine: tenantEncryptionService cannot open custom entity documents because it does not implement isEnabled() and either getReadDeks() or getDek()')
  logger.error('Custom entity documents stay sealed: the registered tenantEncryptionService does not implement isEnabled() and either getReadDeks() or getDek()', { entity })
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'query_index', code: SEALED_DOCUMENT_SERVICE_ERROR_CODE, attributes: { entity } })
  } catch (telemetryError) {
    logger.warn('Failed to report an incompatible tenantEncryptionService', { entity, err: telemetryError })
  }
  return error
}

function assertCustomDocumentPlaintext(actual: unknown): void {
  if (isCustomEntityDocumentCiphertext(actual) || (Array.isArray(actual) && actual.some(isCustomEntityDocumentCiphertext))) {
    throw new Error('[internal] Cannot compare custom entity ciphertext without its tenant key')
  }
}

function matchesCustomDocumentPattern(value: string, pattern: string, ignoreCase: boolean): boolean {
  const source = Array.from(value)
  const authored = Array.from(pattern)
  const normalize = (character: string) => ignoreCase ? character.toLowerCase() : character
  const tokens: Array<{ kind: 'literal' | 'one' | 'many'; value: string }> = []
  for (let index = 0; index < authored.length; index += 1) {
    const character = authored[index]!
    if (character === '\\') {
      const literal = authored[++index]
      if (literal === undefined) throw new Error('[internal] Invalid custom entity LIKE escape')
      tokens.push({ kind: 'literal', value: normalize(literal) })
    } else {
      tokens.push({ kind: character === '%' ? 'many' : character === '_' ? 'one' : 'literal', value: normalize(character) })
    }
  }
  let sourceIndex = 0
  let tokenIndex = 0
  let wildcardIndex = -1
  let retryIndex = 0
  while (sourceIndex < source.length) {
    const token = tokens[tokenIndex]
    if (token?.kind === 'one' || (token?.kind === 'literal' && token.value === normalize(source[sourceIndex]!))) {
      sourceIndex += 1
      tokenIndex += 1
    } else if (token?.kind === 'many') {
      wildcardIndex = tokenIndex++
      retryIndex = sourceIndex
    } else if (wildcardIndex >= 0) {
      tokenIndex = wildcardIndex + 1
      sourceIndex = ++retryIndex
    } else {
      return false
    }
  }
  while (tokens[tokenIndex]?.kind === 'many') tokenIndex += 1
  return tokenIndex === tokens.length
}

function matchesCustomDocumentFilter(row: Record<string, unknown>, filter: Filter, actual = customDocumentValue(row, filter.field)): boolean {
  const expected: unknown = filter.value
  assertCustomDocumentPlaintext(actual)
  const equal = (left: unknown, right: unknown) => left == null || right == null
    ? left == null && right == null
    : String(left) === String(right)
  const values = filter.field.startsWith('cf:') && Array.isArray(actual) ? actual : [actual]
  const included = (candidates: unknown[]) => values.some((value) => candidates.some((candidate) => equal(value, candidate)))
  switch (filter.op) {
    case 'exists': return Boolean(expected) === (actual != null)
    case 'eq': return values.some((value) => equal(value, expected))
    case 'ne': return actual != null && !values.some((value) => equal(value, expected))
    case 'in': return included(Array.isArray(expected) ? expected : [])
    case 'nin': return actual != null && !included(Array.isArray(expected) ? expected : [])
    case 'overlap': return Array.isArray(actual) && normalizeOverlapValues(expected).some((value) => actual.map(String).includes(value))
    case 'noverlap': return Array.isArray(actual) && !normalizeOverlapValues(expected).some((value) => actual.map(String).includes(value))
    case 'gt': case 'gte': case 'lt': case 'lte': {
      if (actual == null || expected == null) return false
      const left = typeof actual === 'number' ? actual : String(actual)
      const right = typeof actual === 'number' ? Number(expected) : String(expected)
      const order = typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right))
      return filter.op === 'gt' ? order > 0 : filter.op === 'gte' ? order >= 0 : filter.op === 'lt' ? order < 0 : order <= 0
    }
    case 'like': case 'ilike': {
      return values.some((value) => value != null && matchesCustomDocumentPattern(String(value), String(expected ?? ''), filter.op === 'ilike'))
    }
    case 'not_ilike': {
      if (expected === null || typeof expected !== 'object' || !('pattern' in expected) || typeof expected.pattern !== 'string') {
        throw new TypeError('[internal] QueryEngine: text negation requires a prepared pattern')
      }
      const pattern = expected.pattern
      const candidates: unknown[] = Array.isArray(actual) ? actual : [actual]
      const isTextValue = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value)
      return candidates.some(isTextValue) && candidates.every((value) => value == null
        || (isTextValue(value) && !matchesCustomDocumentPattern(String(value), pattern, true)))
    }
    default: throw new Error('[internal] Unsupported custom entity filter operator')
  }
}

/**
 * Plain-row shape of the `custom_field_defs` columns the key and kind lookups read. The
 * scope columns are load-bearing: a key can carry an organization-specific definition that
 * overrides the tenant-wide or global one with a different `kind`, so the winner can only be
 * picked once the row being decrypted is known.
 */
type CustomFieldDefRow = {
  entityId: string
  key: string
  kind: unknown
  organizationId: string | null
  tenantId: string | null
  configJson: unknown
  updatedAt: Date | string | number | null
}

function normalizeCustomFieldUpdatedAt(value: unknown): Date | string | number | null {
  if (value instanceof Date) return value
  if (typeof value === 'string' || typeof value === 'number') return value
  return null
}

function isCustomFieldUpdatedAt(value: unknown): value is Date | string | number | null {
  return value === null || value instanceof Date || typeof value === 'string' || typeof value === 'number'
}

function isCustomFieldDefRows(value: unknown): value is CustomFieldDefRow[] {
  return Array.isArray(value) && value.every((row) => {
    if (row === null || typeof row !== 'object') return false
    const candidate = row as {
      entityId?: unknown
      key?: unknown
      organizationId?: unknown
      tenantId?: unknown
      updatedAt?: unknown
    }
    return typeof candidate.entityId === 'string'
      && typeof candidate.key === 'string'
      && (candidate.organizationId === null || typeof candidate.organizationId === 'string')
      && (candidate.tenantId === null || typeof candidate.tenantId === 'string')
      && isCustomFieldUpdatedAt(candidate.updatedAt)
  })
}

function isStringPairs(value: unknown): value is Array<[string, string]> {
  return Array.isArray(value) && value.every((pair) =>
    Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string')
}

/** Operators `buildCfFilterExpression` compiles; anything else yields no predicate. */
const CF_FILTER_SUPPORTED_OPS = new Set<FilterOp>([
  'eq', 'ne', 'in', 'nin', 'like', 'ilike', 'not_ilike', 'exists', 'gt', 'gte', 'lt', 'lte', 'overlap', 'noverlap',
])

/** Custom field kinds stored numerically (`custom_field_values.value_int`/`value_float`) — sort numerically, not as text (#5674). */
const NUMERIC_CF_SORT_KINDS = new Set(['integer', 'float'])

const DECRYPT_CONCURRENCY = 8
const AUTO_REINDEX_DEBOUNCE_DEFAULT_MS = 30_000
const AUTO_REINDEX_DEBOUNCE_MAX_SCOPES = 10_000
const AUTO_REINDEX_SCHEDULED_AT_KEY = Symbol.for('@open-mercato/query-index/auto-reindex-scheduled-at')

type GlobalWithAutoReindexSchedule = typeof globalThis & {
  [AUTO_REINDEX_SCHEDULED_AT_KEY]?: Map<string, number>
}

function getAutoReindexScheduledAt(): Map<string, number> {
  const globalScope = globalThis as GlobalWithAutoReindexSchedule
  if (!globalScope[AUTO_REINDEX_SCHEDULED_AT_KEY]) {
    globalScope[AUTO_REINDEX_SCHEDULED_AT_KEY] = new Map<string, number>()
  }
  return globalScope[AUTO_REINDEX_SCHEDULED_AT_KEY]
}

function markAutoReindexScheduled(key: string, debounceMs: number, now: number): boolean {
  const autoReindexScheduledAt = getAutoReindexScheduledAt()
  const previous = autoReindexScheduledAt.get(key)
  if (previous !== undefined && now - previous < debounceMs) return false

  if (autoReindexScheduledAt.size >= AUTO_REINDEX_DEBOUNCE_MAX_SCOPES) {
    for (const [scopeKey, scheduledAt] of autoReindexScheduledAt) {
      if (now - scheduledAt >= debounceMs) autoReindexScheduledAt.delete(scopeKey)
    }
    if (autoReindexScheduledAt.size >= AUTO_REINDEX_DEBOUNCE_MAX_SCOPES) {
      const oldestKey = autoReindexScheduledAt.keys().next().value
      if (oldestKey !== undefined) autoReindexScheduledAt.delete(oldestKey)
    }
  }

  autoReindexScheduledAt.delete(key)
  autoReindexScheduledAt.set(key, now)
  return true
}

/** Only `true` is cached: a cached `false` would keep routing to the fallback engine after a migration creates the table. */
const baseTableExistsCache = createBoundedTtlMemo<true>({
  ttlEnv: 'OM_QUERY_INDEX_BASE_TABLE_EXISTS_CACHE_MS',
  maxEntriesEnv: 'OM_QUERY_INDEX_BASE_TABLE_EXISTS_CACHE_MAX_ENTRIES',
  defaultTtlMs: 3_600_000,
  defaultMaxEntries: 1_000,
})

const joinedColumnTypeCaches = new WeakMap<object, BoundedTtlMemo<{ dataType: string | null }>>()

/** Test-only: the module-scoped memo would otherwise leak state across specs. */
export function clearBaseTableExistsCache(): void {
  baseTableExistsCache.clear()
}

/** Test-only: entry count of the table-existence memo, for the cap regression test. */
export function baseTableExistsCacheSize(): number {
  return baseTableExistsCache.size()
}

/**
 * Process-wide `information_schema.columns` map per table. Present columns are served from it
 * for the TTL; an absent answer is always re-checked against the database (see `columnExists`).
 */
const baseColumnsCache = createBoundedTtlMemo<ReadonlyMap<string, string>>({
  ttlEnv: 'OM_QUERY_INDEX_COLUMN_CACHE_MS',
  maxEntriesEnv: 'OM_QUERY_INDEX_COLUMN_CACHE_MAX_ENTRIES',
  defaultTtlMs: 300_000,
  defaultMaxEntries: 1_000,
})

/** Test-only: the module-scoped column memo would otherwise leak state across specs. */
export function clearBaseColumnsCache(): void {
  baseColumnsCache.clear()
}

function buildFilterableCustomFieldJoins(
  sources: QueryCustomFieldSource[] | undefined,
): Array<{
  alias: string
  table?: string
  entityId: EntityId
  from: { field: string }
  to: { field: string }
  type: 'left' | 'inner'
}> {
  if (!sources || sources.length === 0) return []
  return sources.flatMap((source, index) => {
    if (!source.join) return []
    const alias = typeof source.alias === 'string' && source.alias.trim().length > 0
      ? source.alias.trim()
      : `cfs_${index}`
    return [{
      alias,
      table: source.table,
      entityId: source.entityId,
      from: { field: source.join.fromField },
      to: { field: source.join.toField },
      type: source.join.type === 'inner' ? 'inner' : 'left',
    }]
  })
}

function resolveBooleanEnv(names: readonly string[], defaultValue: boolean): boolean {
  for (const name of names) {
    const raw = process.env[name]
    if (raw !== undefined) return parseBooleanWithDefault(raw, defaultValue)
  }
  return defaultValue
}

export function coerceSortDirection(dir: unknown): SortDir {
  return String(dir ?? SortDir.Asc).toLowerCase() === SortDir.Desc ? SortDir.Desc : SortDir.Asc
}

function resolveDebugVerbosity(): boolean {
  const queryIndexDebug = process.env.OM_QUERY_INDEX_DEBUG
  if (queryIndexDebug !== undefined) {
    return parseBooleanToken(queryIndexDebug) ?? false
  }
  const level = (process.env.LOG_VERBOSITY ?? process.env.LOG_LEVEL ?? '').toLowerCase()
  if (['debug', 'trace', 'silly'].includes(level)) return true
  return false
}

type AnyDb = Kysely<any>
const DEFERRED_PAGE_ALIAS = '__om_page'
const DEFERRED_PAGE_ORDER_ALIAS = '__om_page_ord'
type CoverageReadObservation = { sequence: number; executor?: AnyDb }
type AnyBuilder = any
type IndexDocSource = {
  alias: string
  entityId: EntityId
  recordIdColumn: string
  authorizedCustomFields?: readonly string[]
  nativeFields?: ReadonlyMap<string, string>
}
type PreparedCustomFieldSource = {
  join: NonNullable<QueryCustomFieldSource['join']>
  alias: string
  indexAlias: string
  entityId: EntityId
  recordIdColumn: string
  organizationField?: string
  tenantField?: string
  table: string
}
type SearchRuntime = {
  enabled: boolean
  config: SearchConfig
  organizationScope?: { ids: string[]; includeNull: boolean } | null
  tenantId?: string | null
  searchSources?: SearchTokenSource[]
  /**
   * Base-column fields whose stored value is ciphertext, so a like/ilike on them can only be
   * answered via search tokens. A plaintext column keeps exact SQL ILIKE instead: the token
   * rewrite is approximate -- it splits on non-alphanumerics and drops tokens shorter than
   * minTokenLength, so a document-number search like "ZK 1/2026" degrades to the tokens
   * {202, 2026} and matches every record from that year, and an all-short term like "ZK"
   * produces no tokens and silently drops the predicate. `null`/absent = the encryption
   * service could not answer (or a caller predates this field); keep the old rewrite then,
   * because guessing "plaintext" would turn encrypted-column search into an
   * ILIKE-on-ciphertext that matches nothing.
   */
  encryptedFields?: Set<string> | null
  /**
   * The same encrypted-field map, resolved whether or not OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
   * is on. With the switch off every column stays on the token path, but a column this map reports
   * as plaintext gets the token match ANDed with a folded containment predicate
   * (lib/search/tokenContainment) so the lossy token rewrite cannot return the wrong record (#5803).
   * `null`/absent = unknown map: no narrowing, the legacy token-only behavior.
   */
  knownEncryptedFields?: Set<string> | null
  /**
   * Bare keys of the custom fields whose definition stores them encrypted (`configJson.encrypted`);
   * custom-field encryption is per definition, not part of the entity encryption map. An empty set
   * means encryption is off. `null`/absent = unknown: a term too short to tokenize then matches
   * nothing on a custom field, because an ILIKE on its doc value could be running against ciphertext.
   */
  encryptedCustomFieldKeys?: Set<string> | null
  multilineCustomFieldKeys?: Set<string>
  fieldPolicy?: ResolvedEntitySearchFieldPolicy
  /** Per-`query()` alias minter for `search_tokens` subqueries (see #2738). */
  mintAlias: () => string
  compactContext?: CompactSearchTokenReadContext | null
  baseIdIsUuid?: boolean
  sourceIdIsUuid?: ReadonlyMap<string, boolean>
}

/**
 * Whether the encrypted-field map KNOWS this field holds ciphertext. Read from
 * `knownEncryptedFields`, which is resolved regardless of OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS:
 * a like/ilike on such a field that the token index cannot serve (a term too short to tokenize)
 * must match nothing, never drop the predicate (#11748).
 */
function isKnownEncryptedSearchField(search: SearchRuntime | undefined, field: string): boolean {
  return search?.knownEncryptedFields != null && isEncryptedLikeField(search.knownEncryptedFields, field)
}

/**
 * Whether a custom field is KNOWN to be stored in plaintext, so its index-doc value can answer
 * a like/ilike the token index cannot serve (a term too short to tokenize) with ILIKE (#11748).
 */
function isKnownPlaintextCustomField(search: SearchRuntime | undefined, key: string): boolean {
  const encrypted = search?.encryptedCustomFieldKeys
  return encrypted != null && !encrypted.has(key.replace(/^cf[:_]/, ''))
}

function isPlaintextBasePolicyBypass(search: SearchRuntime | undefined, field: string): boolean {
  if (!search || search.config.useIlikeForNonEncryptedFields === true) return false
  if (!search.fieldPolicy || search.knownEncryptedFields == null) return false
  if (isEncryptedLikeField(search.knownEncryptedFields, field)) return false
  return fieldNameCandidates(field).some((candidate) => isPlaintextBypassField(search.fieldPolicy!, candidate))
}

function isPlaintextCfPolicyBypass(search: SearchRuntime | undefined, key: string): boolean {
  if (!search) return false
  if (!search.fieldPolicy || !isKnownPlaintextCustomField(search, key)) return false
  const normalizedKey = key.startsWith('cf:') ? key : `cf:${key.replace(/^cf[:_]/, '')}`
  return isPlaintextBypassField(search.fieldPolicy, normalizedKey)
}

function isLongTextRuntimeField(search: SearchRuntime | undefined, field: string): boolean {
  if (field.startsWith('cf:')) {
    const bare = field.slice(3)
    if (search?.multilineCustomFieldKeys?.has(bare)) return true
    return Boolean(search?.fieldPolicy && isLongTextSearchField(search.fieldPolicy, field))
  }
  return Boolean(
    search?.fieldPolicy
    && fieldNameCandidates(field).some((candidate) => isLongTextSearchField(search.fieldPolicy!, candidate)),
  )
}

type EncryptionResolver = () => {
  decryptEntityPayload?: (entityId: EntityId, payload: Record<string, unknown>, tenantId?: string | null, organizationId?: string | null) => Promise<Record<string, unknown>>
  getEncryptedFieldNames?: (entityId: EntityId, tenantId?: string | null, organizationId?: string | null, options?: { ignoreRuntimeHealth?: boolean }) => Promise<readonly string[]>
  createFieldDecryptor?: (entityId: EntityId, tenantId?: string | null, organizationId?: string | null, options?: { em?: EntityManager }) => Promise<TenantFieldDecryptor>
  isEnabled?: () => boolean
} | null

type SearchTokenSource = { entity: string; recordIdColumn: string }

/**
 * Mints `search_tokens` subquery aliases (`st_0`, `st_1`, …). Aliases only need
 * to be unique within a single SQL statement, so every `query()` invocation owns
 * a fresh minter. Keeping the counter call-local (rather than on the shared
 * engine instance) means concurrent queries can never reset or collide on each
 * other's sequence (#2738).
 */
function createSearchAliasMinter(): () => string {
  let seq = 0
  return () => `st_${seq++}`
}

function createQueryProfiler(entity: string): Profiler {
  const enabled = shouldEnableProfiler(entity)
  return createProfiler({
    scope: 'query_engine',
    target: entity,
    label: `query_engine:${entity}`,
    loggerLabel: '[qe:profile]',
    enabled,
  })
}

export class HybridQueryEngine implements QueryEngine {
  static readonly #originalQuery = HybridQueryEngine.prototype.query

  private coverageStatsTtlMs: number
  private customFieldDefsCache = new Map<string, { expiresAt: number; value: CustomFieldDefRow[] }>()
  private customFieldKeysTtlMs: number
  private customFieldKindCache = new Map<string, { expiresAt: number; value: Map<string, string> }>()
  private customEntityCache = new Map<string, boolean>()
  private debugVerbosity: boolean | null = null
  private sqlDebugEnabled: boolean | null = null
  private forcePartialIndexEnabled: boolean | null = null
  private autoReindexEnabled: boolean | null = null
  private autoReindexDebounceMs: number | null = null
  private coverageOptimizationEnabled: boolean | null = null
  private pendingCoverageRefreshKeys = new Map<string, Promise<void>>()
  private searchAvailabilityInstance: SearchTokenAvailability | null = null

  constructor(
    private em: EntityManager,
    private fallback: BasicQueryEngine,
    private eventBusResolver?: () => Pick<EventBus, 'emitEvent'> | null | undefined,
    private vectorServiceResolver?: () => VectorIndexService | null | undefined,
    private encryptionResolver?: EncryptionResolver,
    private cacheResolver?: () => CacheStrategy | null | undefined,
    private accessScopeQueryHookResolver?: AccessScopeQueryHookResolver,
    private accessScopeFieldHookResolver?: AccessScopeFieldHookResolver,
  ) {
    const coverageTtl = Number.parseInt(process.env.QUERY_INDEX_COVERAGE_CACHE_MS ?? '', 10)
    this.coverageStatsTtlMs = Number.isFinite(coverageTtl) && coverageTtl >= 0 ? coverageTtl : 5 * 60 * 1000
    const cfTtl = Number.parseInt(process.env.QUERY_INDEX_CF_KEYS_CACHE_MS ?? '', 10)
    this.customFieldKeysTtlMs = Number.isFinite(cfTtl) && cfTtl >= 0 ? cfTtl : 5 * 60 * 1000
    if (new.target === HybridQueryEngine) {
      registerExportContinuation(this, HybridQueryEngine.#originalQuery, (entity, opts, readIds) => runReadWithFallback(() => this.executeQuery(entity, opts, true, readIds)))
    }
  }

  private getEncryptionService() {
    try {
      return this.encryptionResolver?.() ?? null
    } catch {
      return null
    }
  }

  private isInTransaction(): boolean {
    try {
      return (this.getDb() as { isTransaction?: boolean })?.isTransaction === true
    } catch {
      return false
    }
  }

  private getDb(): AnyDb {
    const emAny = this.em as any
    if (typeof emAny.getKysely === 'function') {
      return (isReadReplicaEligible() ? emAny.getKysely({ type: 'read' }) : emAny.getKysely()) as AnyDb
    }
    throw new Error('HybridQueryEngine requires an EntityManager exposing getKysely() (MikroORM v7)')
  }

  private searchAvailability(): SearchTokenAvailability {
    if (!this.searchAvailabilityInstance) {
      this.searchAvailabilityInstance = createSearchTokenAvailability({
        getDb: () => this.getDb() as unknown as SearchTokenProbeDb,
        getConfig: resolveSearchConfig,
        applyOrganizationScope: (query, column, scope) => this.applyOrganizationScope(
          query as unknown as AnyBuilder,
          column,
          scope,
        ) as unknown as SearchTokenProbeQueryBuilder,
        logDebug: (event, payload) => this.logSearchDebug(event, payload),
      })
    }
    return this.searchAvailabilityInstance
  }

  private canRetrySearchTokenSchemaMismatch(): boolean {
    try {
      const db = this.getDb() as { isTransaction?: boolean }
      return db?.isTransaction !== true
    } catch {
      return false
    }
  }

  private resolveRecordIdIsUuid(recordIdColumn: string, search?: SearchRuntime): boolean {
    if (!search) return false
    if (recordIdColumn === 'b.id') return search.baseIdIsUuid === true
    if (recordIdColumn.endsWith('.entity_id')) return false
    return search.sourceIdIsUuid?.get(recordIdColumn) === true
  }

  /**
   * Reads may be served by a read replica inside a `withReadReplica` scope; a
   * replica failure re-runs the query once on the primary.
   */
  query<T = unknown>(entity: EntityId, opts: QueryOptions = {}): Promise<QueryResult<T>> {
    return runReadWithFallback(() => this.executeQuery<T>(entity, opts))
  }

  private executeQuery<T>(entity: EntityId, opts: QueryOptions): Promise<QueryResult<T>>
  private executeQuery<T>(entity: EntityId, opts: QueryOptions, rowsOnly: true, readIds?: ScopedIdRead): Promise<ExportPage<T>>
  private async executeQuery<T>(entity: EntityId, opts: QueryOptions, rowsOnly = false, readIds?: ScopedIdRead): Promise<ExportPage<T>> {
    await validateQueryFieldAccess(
      resolveAccessScopeFieldHook(this.accessScopeFieldHookResolver),
      String(entity),
      opts,
      (entityId) => resolveAccessScopeQueryHook(this.accessScopeQueryHookResolver)?.governs(entityId) === true,
    )
    const ext: QueryExtensionsConfig | undefined = opts.extensions
    let hybridExtCtx: QueryExtensionContext | null = null
    const noopDi = { resolve: <R = unknown>(_name: string): R => { throw new Error('No DI context') } }

    if (ext) {
      hybridExtCtx = {
        entity: String(entity),
        engine: 'hybrid',
        tenantId: opts.tenantId ?? '',
        organizationId: opts.organizationId,
        userId: ext.userId,
        em: this.em,
        container: ext.container,
        userFeatures: ext.userFeatures,
      }
      const diCtx = ext.resolve ? { resolve: ext.resolve } : noopDi
      const beforeResult = await runBeforeQueryPipeline(opts, hybridExtCtx, diCtx)
      if (beforeResult.blocked) {
        throw new Error(beforeResult.errorMessage ?? 'Query blocked by extension subscriber')
      }
      opts = beforeResult.query
    }
    const { extensions: _stripExt, ...coreOpts } = opts
    opts = coreOpts

    const providedProfiler = opts.profiler
    const profiler = providedProfiler && providedProfiler.enabled
      ? providedProfiler
      : createQueryProfiler(String(entity))
    profiler.mark('query:init')
    let profileClosed = false
    const finishProfile = (meta?: Record<string, unknown>) => {
      if (!profiler.enabled || profileClosed) return
      profileClosed = true
      profiler.end(meta)
    }

    const applyAfterExtensions = async <R>(queryResult: QueryResult<R>): Promise<QueryResult<R>> => {
      if (!ext || !hybridExtCtx) return queryResult
      const diCtx = ext.resolve ? { resolve: ext.resolve } : noopDi
      const ciphertextSearchWarnings = queryResult.meta?.ciphertextSearchWarnings
      const result = await runAfterQueryPipeline(
        queryResult as QueryResult<Record<string, unknown>>,
        opts,
        hybridExtCtx,
        diCtx,
      ) as QueryResult<R>
      if (ciphertextSearchWarnings?.length) {
        result.meta = { ...result.meta, ciphertextSearchWarnings }
      }
      return result
    }

    return this.queryCore<T>(entity, opts, profiler, finishProfile, applyAfterExtensions, false, rowsOnly, readIds)
  }

  private async queryCore<T = unknown>(
    entity: EntityId,
    opts: QueryOptions,
    profiler: Profiler,
    finishProfile: (meta?: Record<string, unknown>) => void,
    applyAfterExtensions: <R>(queryResult: QueryResult<R>) => Promise<QueryResult<R>>,
    retriedSearchTokenMode: boolean,
    rowsOnly: boolean,
    readIds?: ScopedIdRead,
  ): Promise<ExportPage<T>> {
    let usedSearchTokens = false
    const observedSearchTokenModes = new Set<SearchTokenStorageMode>()
    const recordSearchTokenMode = (mode: SearchTokenStorageMode | undefined): void => {
      if (mode !== undefined) observedSearchTokenModes.add(mode)
    }
    try {
      const debugEnabled = this.isDebugVerbosity()
      if (debugEnabled) this.debug('query:start', { entity })

      const isCustom = opts.forceCustomEntityStorage === true || await this.isCustomEntity(entity)
      if (isCustom) {
        if (debugEnabled) this.debug('query:custom-entity', { entity })
        const section = profiler.section('custom_entity')
        try {
          const customFilters = normalizeFilters(opts.filters)
          if (hasSearchFilter(customFilters) || customFilters.some((filter) => filter.op === 'not_ilike')) {
            usedSearchTokens = true
          }
          const result = await this.queryCustomEntity<T>(entity, opts, rowsOnly, recordSearchTokenMode)
          section.end({ mode: 'custom_entity' })
          finishProfile({
            result: 'custom_entity',
            total: Array.isArray(result.items) ? result.items.length : undefined,
          })
          return 'total' in result ? await applyAfterExtensions(result) : result
        } catch (err) {
          section.end({ error: err instanceof Error ? err.message : String(err) })
          throw err
        }
      }

      const db = this.getDb()
      profiler.mark('query:db_ready')
      const normalizedFilters = normalizeFilters(opts.filters)
      const baseTable = resolveEntityTableName(this.em, entity)
      profiler.mark('query:base_table_resolved')
      const searchConfig = resolveSearchConfig()
      const orgScope = this.resolveOrganizationScope(opts)
      const searchEnabled = await this.searchAvailability().staticEnabled()
      const baseExists = await profiler.measure('base_table_exists', () => this.tableExists(baseTable))
      if (!baseExists) {
        if (debugEnabled) this.debug('query:fallback:missing-base', { entity, baseTable })
        const fallbackResult = await this.queryFallback<T>(entity, opts)
        finishProfile({ result: 'fallback', reason: 'missing_base' })
        return await applyAfterExtensions(fallbackResult)
      }

      if (opts.omitAutomaticTenantOrgScope === true) {
        if (debugEnabled) this.debug('query:fallback:omit-automatic-scope', { entity })
        const fallbackResult = await this.queryFallback<T>(entity, opts)
        finishProfile({ result: 'fallback', reason: 'omit_automatic_tenant_org_scope' })
        return await applyAfterExtensions(fallbackResult)
      }

      if (!await this.columnExists(baseTable, 'tenant_id') && !await this.columnExists(baseTable, 'organization_id')) {
        throw new Error('[internal] QueryEngine: unscoped base table requires explicit scope opt-out')
      }

      const cfFilters = normalizedFilters.filter((filter) => filter.field.startsWith('cf:') || filter.field.startsWith('l10n:'))
      // `applySort` orders `cf:` sorts off the left-joined index doc, so a
      // sort-only custom-field query depends on the index just as much as a cf
      // filter does — without this disjunct it would skip the coverage guards
      // below and silently order by a NULL expression on an empty index (#5521).
      // Only `cf:` qualifies: neither engine ever applies an `l10n:` ordering —
      // both drop it while resolving sorts — so counting it here would pay the
      // coverage probes and the ORM diversion for an ordering that is discarded.
      const hasCfSort = (opts.sort || []).some((sort) => String(sort.field).startsWith('cf:'))
      const coverageScope = this.resolveCoverageSnapshotScope(opts)
      const wantsCf = (
        (opts.fields || []).some((field) => typeof field === 'string' && (field.startsWith('cf:') || field.startsWith('l10n:'))) ||
        cfFilters.length > 0 ||
        hasCfSort ||
        (Array.isArray(opts.includeCustomFields) && opts.includeCustomFields.length > 0)
      )

      if (debugEnabled) {
        this.debug('query:config', {
          entity,
          wantsCustomFields: wantsCf,
          customFieldSources: Array.isArray(opts.customFieldSources) ? opts.customFieldSources.map((src) => src?.entityId) : undefined,
          fields: opts.fields,
        })
      }

      let partialIndexWarning: PartialIndexWarning | null = null
      let entityHasActiveCustomFields = true

      if (wantsCf) {
        entityHasActiveCustomFields = await this.entityHasActiveCustomFields(
          entity,
          opts.tenantId ?? null,
          resolveCustomFieldQueryOrganizationScope(opts.organizationIds, opts.organizationId ?? null),
        )
        const hasIndexRows = await profiler.measure(
          'index_any_rows',
          () => this.indexAnyRows(entity),
          (value) => ({ hasIndexRows: value })
        )
        if (!hasIndexRows) {
          if (debugEnabled) this.debug('query:fallback:no-index', { entity })
          if (rowsOnly) {
            const result = await queryExportContinuation<T>(this.resolveFallback(entity), entity, opts, { allowPageOne: Boolean(readIds), readIds })
            finishProfile({ result: 'fallback', reason: 'no_index_rows' })
            return result
          }
          const fallbackResult = await this.queryFallback<T>(entity, opts)
          finishProfile({ result: 'fallback', reason: 'no_index_rows' })
          return await applyAfterExtensions(fallbackResult)
        }
        if (entityHasActiveCustomFields) {
          const gap = await profiler.measure(
            'resolve_coverage_gap',
            () => this.resolveCoverageGap(entity, opts, coverageScope),
            (value) => (value
              ? {
                  scope: value.scope,
                  baseCount: value.stats?.baseCount ?? null,
                  indexedCount: value.stats?.indexedCount ?? null,
                }
              : { scope: null })
          )
          if (gap) {
            if (!opts.skipAutoReindex) {
              await this.scheduleAutoReindex(entity, opts, gap.stats, coverageScope?.organizationId ?? null)
            }
            const force = this.isForcePartialIndexEnabled()
            if (!force) {
              if (gap.stats) {
                logger.warn('Partial index coverage detected; falling back to basic engine', { entity, baseCount: gap.stats.baseCount, indexedCount: gap.stats.indexedCount, scope: gap.scope })
                if (debugEnabled) this.debug('query:fallback:partial-coverage', { entity, baseCount: gap.stats.baseCount, indexedCount: gap.stats.indexedCount, scope: gap.scope })
              } else {
                logger.warn('Partial index coverage detected; falling back to basic engine', { entity })
                if (debugEnabled) this.debug('query:fallback:partial-coverage', { entity })
              }
              const fallbackResult = rowsOnly && readIds
                ? await queryExportContinuation<T>(this.resolveFallback(entity), entity, opts, { allowPageOne: true, readIds })
                : await this.queryFallback<T>(entity, opts)
              const resultWithWarning = {
                ...fallbackResult,
                meta: {
                  ...(fallbackResult.meta ?? {}),
                  partialIndexWarning: {
                    entity,
                    entityLabel: this.resolveEntityLabel(entity),
                    baseCount: gap.stats?.baseCount ?? null,
                    indexedCount: gap.stats?.indexedCount ?? null,
                    scope: gap.stats ? gap.scope : undefined,
                  },
                },
              }
              finishProfile({
                result: 'fallback',
                reason: 'partial_index',
                scope: gap.scope,
                baseCount: gap.stats?.baseCount ?? null,
                indexedCount: gap.stats?.indexedCount ?? null,
              })
              return 'total' in resultWithWarning
                ? await applyAfterExtensions(resultWithWarning as QueryResult<T>)
                : resultWithWarning
            }
            if (gap.stats) {
              logger.warn('Partial index coverage detected; forcing query index usage due to FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES', { entity, baseCount: gap.stats.baseCount, indexedCount: gap.stats.indexedCount, scope: gap.scope })
              if (debugEnabled) this.debug('query:partial-coverage:forced', { entity, baseCount: gap.stats.baseCount, indexedCount: gap.stats.indexedCount, scope: gap.scope })
            } else {
              logger.warn('Partial index coverage detected; forcing query index usage due to FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES', { entity })
              if (debugEnabled) this.debug('query:partial-coverage:forced', { entity })
            }
            partialIndexWarning = {
              entity,
              entityLabel: this.resolveEntityLabel(entity),
              baseCount: gap.stats?.baseCount ?? null,
              indexedCount: gap.stats?.indexedCount ?? null,
              scope: gap.stats ? gap.scope : undefined,
            }
          }
        } else if (debugEnabled) {
          this.debug('query:coverage:skip-no-custom-fields', { entity })
        }
      }

      const rowAccess = await prepareQueryRowAccess(
        resolveAccessScopeQueryHook(this.accessScopeQueryHookResolver),
        String(entity),
        opts,
      )
      if (rowAccess?.rootDenied) {
        finishProfile({ result: 'access_denied' })
        return await applyAfterExtensions(emptyQueryResult<T>(opts))
      }
      const rootAccessPredicate = rowAccess?.rootPredicate('b') ?? null

      const qualify = (col: string) => `b.${col}`
      const hasOrganizationColumn = await this.columnExists(baseTable, 'organization_id')
      const hasTenantColumn = await this.columnExists(baseTable, 'tenant_id')
      const hasDeletedColumn = await this.columnExists(baseTable, 'deleted_at')
      const columns = await this.getBaseColumnsForEntity(entity)

      if (!opts.tenantId) throw new Error('QueryEngine: tenantId is required')

      for (const filter of normalizedFilters) {
        if (filter.op === 'accent_search') {
          const payload = filter.value as AccentSearchPredicate
          await assertAccentSearchColumnsExist(payload.columns, (col) => columns.has(col))
        }
      }
      const validatedPreferredSearchOrder: SearchRelevanceOrder | null = opts.preferredSearchOrder
        ? await assertSearchRelevanceColumnsExist(opts.preferredSearchOrder, (col) => columns.has(col))
        : null

      const resolvedJoinsConfig = resolveJoins(
        baseTable,
        [...(opts.joins ?? []), ...buildFilterableCustomFieldJoins(opts.customFieldSources)],
        (entityId) => resolveEntityTableName(this.em, entityId as any),
      )
      const joinMap = new Map<string, ResolvedJoin>()
      const aliasTables = new Map<string, string>()
      aliasTables.set('b', baseTable)
      aliasTables.set('base', baseTable)
      aliasTables.set(baseTable, baseTable)
      for (const join of resolvedJoinsConfig) {
        joinMap.set(join.alias, join)
        aliasTables.set(join.alias, join.table)
      }
      await prepareOverlapFilters(normalizedFilters, async (field) => {
        const separator = field.indexOf('.')
        if (separator < 0) return columns.get(field) ?? null
        const alias = field.slice(0, separator)
        const column = field.slice(separator + 1)
        const targetTable = aliasTables.get(alias)
        if (!targetTable) return null
        if (targetTable === baseTable) return columns.get(column) ?? null
        return this.getJoinedColumnType(targetTable, column)
      })
      const baseIdIsUuid = (columns.get('id') ?? '').toLowerCase() === 'uuid'
      const notIlikeCandidateEntities = Array.from(new Set([
        String(entity),
        ...(opts.customFieldSources ?? []).map((src) => String(src.entityId)),
        ...Array.from(joinMap.values()).map((join) => join.entityId).filter((id): id is string => Boolean(id)),
      ]))
      const notIlikeFields = normalizedFilters
        .filter((filter) => filter.op === 'not_ilike')
        .map((filter) => {
          const raw = String(filter.field)
          const sep = raw.indexOf('.')
          return sep > 0 ? raw.slice(sep + 1) : raw
        })
      let sharedNotIlikeCompactContext: CompactSearchTokenReadContext | null | undefined
      const getNotIlikeCompactContext = async (): Promise<CompactSearchTokenReadContext | null> => {
        if (sharedNotIlikeCompactContext !== undefined) return sharedNotIlikeCompactContext
        sharedNotIlikeCompactContext = await prepareCompactSearchTokenReadContext({
          db,
          tenantId: opts.tenantId ?? null,
          entityTypes: notIlikeCandidateEntities,
          fields: notIlikeFields,
          keyDeps: { encryptionService: this.getEncryptionService() as WriteKeyService | null },
        })
        recordSearchTokenMode(sharedNotIlikeCompactContext?.storageMode)
        return sharedNotIlikeCompactContext
      }
      let preloadedNotIlikeCfMeta: { encryptedKeys: Set<string> | null; multilineKeys: Set<string> } | null = null
      const ensureNotIlikeCfMeta = async () => {
        if (preloadedNotIlikeCfMeta !== null) return preloadedNotIlikeCfMeta
        const cfEntityIds = Array.from(new Set([
          String(entity),
          ...(opts.customFieldSources ?? []).map((src) => String(src.entityId)),
        ]))
        preloadedNotIlikeCfMeta = await this.resolveCustomFieldSearchMeta(cfEntityIds, opts.tenantId ?? null, orgScope)
        return preloadedNotIlikeCfMeta
      }
      await prepareNotIlikeFilters(normalizedFilters, async (field) => {
        const separator = field.indexOf('.')
        const alias = separator > 0 ? field.slice(0, separator) : null
        const join = alias ? joinMap.get(alias) : undefined
        if ((alias && !aliasTables.has(alias)) || (join && !join.entityId)) {
          throw new TypeError('[internal] QueryEngine: text negation requires one declared entity source')
        }
        const targetEntity = join?.entityId ?? entity
        const targetField = alias ? field.slice(separator + 1) : field
        if (join && !await this.columnExists(join.table, targetField)) {
          throw new TypeError('[internal] QueryEngine: text negation requires a resolved joined column')
        }
        const service = this.getEncryptionService()
        const encryptedFields = field.startsWith('cf:') ? null : service?.getEncryptedFieldNames
          ? await service.getEncryptedFieldNames(targetEntity, opts.tenantId ?? null, null, { ignoreRuntimeHealth: true })
          : isTenantDataEncryptionEnabled() ? null : []
        const notIlikeSearchEnabled = await this.searchAvailability().staticEnabled()
        const isPlaintextBase = !field.startsWith('cf:')
          && encryptedFields !== null
          && !encryptedFields.some((enc) => fieldNameCandidates(enc).some((candidate) => fieldNameCandidates(targetField).includes(candidate)))
        const recordIdIsUuid = join
          ? (await this.getJoinedColumnType(join.table, 'id'))?.toLowerCase() === 'uuid'
          : baseIdIsUuid
        let compactCtx: CompactSearchTokenReadContext | null = null
        if (notIlikeSearchEnabled && !isPlaintextBase) {
          usedSearchTokens = true
          compactCtx = await getNotIlikeCompactContext()
        }
        const isLongTextField = field.startsWith('cf:')
          ? (await ensureNotIlikeCfMeta()).multilineKeys.has(field.slice(3))
          : undefined
        const joinOrgScope = join?.organizationScoped === false ? null : orgScope
        return {
          entity: String(targetEntity), field: targetField,
          recordIdColumn: join ? `${join.alias}.id` : qualify('id'),
          recordIdIsUuid,
          organizationIdColumn: join
            ? await this.columnExists(join.table, 'organization_id') ? `${join.alias}.organization_id` : null
            : columns.has('organization_id') ? qualify('organization_id') : null,
          tenantId: opts.tenantId ?? null, organizationScope: joinOrgScope,
          searchEnabled: notIlikeSearchEnabled, searchConfig, encryptedFields,
          isLongTextField,
          storageMode: compactCtx?.storageMode,
          entityTypeIds: compactCtx?.entityTypeIds,
          fieldIds: compactCtx?.fieldIds,
          readKeys: compactCtx?.readKeys,
        }
      })
      const partitionedFilters = partitionFilters(baseTable, normalizedFilters, joinMap)
      const { baseFilters, joinFilters, groupedJoinFilters } = partitionedFilters
      await warnOnQueryCiphertextEqualityFilters({
        ...partitionedFilters, entity, tenantId: opts.tenantId ?? null, joinMap,
        getService: () => this.getEncryptionService(),
      })

      const searchRuntimeBase = {
        enabled: false,
        config: searchConfig,
        organizationScope: orgScope,
        tenantId: opts.tenantId ?? null,
        mintAlias: createSearchAliasMinter(),
      }

      // Prepare index sources for JSONB custom-field access.
      const indexSources: IndexDocSource[] = [{
        alias: 'ei',
        entityId: entity,
        recordIdColumn: 'b.id',
        authorizedCustomFields: opts.authorizedCustomFields ? opts.authorizedCustomFields[String(entity)] ?? [] : undefined,
        nativeFields: columns,
      }]
      let preparedCfSources: PreparedCustomFieldSource[] = []
      const shouldAttachCustomSources = Array.isArray(opts.customFieldSources) && opts.customFieldSources.length > 0 && (wantsCf || searchEnabled)
      if (shouldAttachCustomSources) {
        preparedCfSources = this.prepareCustomFieldSources(opts.customFieldSources ?? [])
        for (const source of preparedCfSources) {
          const { columns: sourceColumns } = await this.readTableColumns(source.table)
          indexSources.push({
            alias: source.indexAlias,
            entityId: source.entityId,
            recordIdColumn: `${source.alias}.${source.recordIdColumn}`,
            authorizedCustomFields: opts.authorizedCustomFields ? opts.authorizedCustomFields[String(source.entityId)] ?? [] : undefined,
            nativeFields: new Map([...columns, ...sourceColumns]),
          })
        }
      }

      const tenantlessIndexSources = new Set<string>()
      for (const source of preparedCfSources) {
        if (!source.tenantField && !(await this.columnExists(source.table, 'tenant_id'))) tenantlessIndexSources.add(source.indexAlias)
      }

      const searchSources: SearchTokenSource[] = indexSources
        .map((src) => ({ entity: String(src.entityId), recordIdColumn: src.recordIdColumn }))
        .filter((src) => src.recordIdColumn && src.entity)
      const searchFilters = normalizedFilters.filter((filter) => isSearchFilterOp(filter.op))
      const sourceSearchFilters = [
        ...baseFilters,
        ...normalizedFilters.filter((filter) => String(filter.field).startsWith('cf:')),
      ].filter((filter) => isSearchFilterOp(filter.op))
      const sourceIdIsUuid = new Map<string, boolean>([['b.id', baseIdIsUuid]])
      if (sourceSearchFilters.length > 0 || notIlikeFields.length > 0) {
        for (const source of preparedCfSources) {
          const { columns: sourceCols } = await this.readTableColumns(source.table)
          const colType = sourceCols.get(source.recordIdColumn) ?? null
          sourceIdIsUuid.set(`${source.alias}.${source.recordIdColumn}`, colType?.toLowerCase() === 'uuid')
        }
      }
      // Probe `search_tokens` only when this query actually searches (#4723). Every consumer of
      // `searchRuntime.enabled` already sits behind a like/ilike guard, so on a plain list load the
      // answer is unused — and the probe is a `LIMIT 1` the planner can resolve as a seq scan over a
      // large `search_tokens`. The join path below already probes lazily for the same reason.
      const hasSearchTokens = searchEnabled && searchSources.length && sourceSearchFilters.length
        ? await this.searchAvailability().anySourceHasTokens(searchSources, opts.tenantId ?? null, orgScope)
        : false
      const searchRuntime: SearchRuntime = {
        ...searchRuntimeBase,
        searchSources,
        enabled: searchEnabled && hasSearchTokens,
        fieldPolicy: resolveEntitySearchFieldPolicy(String(entity), searchConfig),
        baseIdIsUuid,
        sourceIdIsUuid,
      }
      if (
        searchRuntime.enabled &&
        sourceSearchFilters.some((filter) => !String(filter.field).startsWith('cf:'))
      ) {
        // The reroute to ILIKE is gated on OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS (default
        // false per #5383; set it to true to opt into the full #5803 fix ahead of that follow-up).
        // The map is resolved with the switch off too, into `knownEncryptedFields` only, so the
        // default path can narrow plaintext-column token matches (see SearchRuntime).
        // `ignoreRuntimeHealth` asks the on-disk question -- a column holds ciphertext even while
        // the KMS is down -- so an outage keeps encrypted columns on the token path (#4622).
        // `organizationId: null` is deliberate, not an omission: the service then unions in every
        // organization's map, so a field any org encrypts stays on the token path -- a wider set
        // fails safe. Passing the request's org instead would silently break encrypted-column
        // search for orgs without their own map. The service caches that union (#5949), and the
        // TTL cache in `resolveEncryptedLikeFieldSet` keeps even the lookup off the request path.
        searchRuntime.knownEncryptedFields = await this.resolveKnownEncryptedLikeFields(String(entity), opts.tenantId ?? null)
        searchRuntime.encryptedFields = searchConfig.useIlikeForNonEncryptedFields === true
          ? searchRuntime.knownEncryptedFields
          : null
      }
      if (
        searchRuntime.enabled &&
        sourceSearchFilters.some((filter) => String(filter.field).startsWith('cf:'))
      ) {
        const cfMeta = await this.resolveCustomFieldSearchMeta(
          Array.from(new Set(indexSources.map((source) => String(source.entityId)))),
          opts.tenantId ?? null,
          orgScope,
        )
        searchRuntime.encryptedCustomFieldKeys = cfMeta.encryptedKeys
        searchRuntime.multilineCustomFieldKeys = cfMeta.multilineKeys
      }
      const needsCompactSearchContext = searchRuntime.enabled && sourceSearchFilters.some((filter) => {
        if (typeof filter.value !== 'string') return false
        const fieldName = String(filter.field)
        if (fieldName.startsWith('cf:')) {
          if (isPlaintextCfPolicyBypass(searchRuntime, fieldName)) return false
          return tokenizeQueryForField(filter.value, searchConfig, {
            isLongText: isLongTextRuntimeField(searchRuntime, fieldName),
          }).tokens.length > 0
        }
        const baseField = columns.has(fieldName) ? fieldName : null
        const effectiveField = baseField ?? fieldName
        if (isPlaintextBasePolicyBypass(searchRuntime, effectiveField)) return false
        if (baseField && searchRuntime.encryptedFields != null && !isEncryptedLikeField(searchRuntime.encryptedFields, fieldName)) {
          return false
        }
        return tokenizeQueryForField(filter.value, searchConfig, {
          isLongText: isLongTextRuntimeField(searchRuntime, effectiveField),
        }).tokens.length > 0
      })
      if (needsCompactSearchContext) {
        usedSearchTokens = true
        searchRuntime.compactContext = await prepareCompactSearchTokenReadContext({
          db,
          entityTypes: Array.from(new Set([String(entity), ...searchSources.map((src) => src.entity)])),
          fields: Array.from(new Set(sourceSearchFilters.map((filter) => String(filter.field)))),
          tenantId: opts.tenantId ?? null,
          keyDeps: { encryptionService: this.getEncryptionService() as WriteKeyService | null },
        })
        recordSearchTokenMode(searchRuntime.compactContext?.storageMode)
      }
      const ciphertextSearchWarnings: CiphertextSearchWarning[] = []
      if (searchFilters.length) {
        this.logSearchDebug('search:init', {
          entity,
          baseTable,
          tenantId: opts.tenantId ?? null,
          organizationScope: orgScope,
          fields: searchFilters.map((filter) => String(filter.field)),
          searchEnabled,
          hasSearchTokens,
          searchSources,
          searchConfig: {
            enabled: searchConfig.enabled,
            minTokenLength: searchConfig.minTokenLength,
            enablePartials: searchConfig.enablePartials,
            hashAlgorithm: searchConfig.hashAlgorithm,
            blocklistedFields: searchConfig.blocklistedFields,
          },
        })
        if (!searchEnabled) this.logSearchDebug('search:disabled', { entity, baseTable })
        else if (!hasSearchTokens) this.logSearchDebug('search:no-search-tokens', {
          entity, baseTable,
          tenantId: opts.tenantId ?? null,
          organizationScope: orgScope,
          searchSources,
        })
        const baseSearchFilters = [...baseFilters, ...cfFilters]
          .filter((filter) => filter.op === 'like' || filter.op === 'ilike')
        const fallbackFields = baseSearchFilters
          .filter((filter) => !searchRuntime.enabled || typeof filter.value !== 'string' || tokenizeQueryForField(filter.value, searchConfig, { isLongText: isLongTextRuntimeField(searchRuntime, String(filter.field)) }).hashes.length === 0)
          .map((filter) => String(filter.field))
        if (fallbackFields.length) {
          await warnOnCiphertextLikeFallback({
            entity: String(entity),
            fields: fallbackFields,
            tenantId: opts.tenantId ?? null,
            // `searchEnabled` also folds in the missing-table case, which is
            // "no usable tokens" rather than "the operator switched search off".
            reason: searchRuntime.enabled
              ? 'no-indexable-tokens'
              : searchConfig.enabled ? 'no-search-tokens' : 'search-disabled',
            service: this.getEncryptionService(),
            onDiagnostic: (warning) => ciphertextSearchWarnings.push(warning),
          })
        }
      }
      for (const [alias, joinedFilters] of joinFilters) {
        const filters = joinedFilters.filter((entry) => entry.op === 'like' || entry.op === 'ilike')
        if (!filters.length) continue
        const join = joinMap.get(alias)
        if (!join?.entityId) continue
        const joinOrgScope = join.organizationScoped === false ? null : orgScope
        const hasJoinedTokens = searchEnabled
          ? await this.searchAvailability().hasTokens(String(join.entityId), opts.tenantId ?? null, joinOrgScope)
          : false
        const joinedPolicy = resolveEntitySearchFieldPolicy(String(join.entityId), searchConfig)
        const fallbackFields = filters
          .filter((filter) => !hasJoinedTokens || typeof filter.value !== 'string' || tokenizeQueryForField(filter.value, searchConfig, { isLongText: fieldNameCandidates(filter.column).some((candidate) => isLongTextSearchField(joinedPolicy, candidate)) }).hashes.length === 0)
          .map((filter) => filter.column)
        if (!fallbackFields.length) continue
        await warnOnCiphertextLikeFallback({
          entity: String(join.entityId),
          fields: fallbackFields,
          tenantId: opts.tenantId ?? null,
          reason: hasJoinedTokens
            ? 'no-indexable-tokens'
            : searchConfig.enabled ? 'no-search-tokens' : 'search-disabled',
          service: this.getEncryptionService(),
          onDiagnostic: (warning) => ciphertextSearchWarnings.push(warning),
        })
      }
      const hasNonBaseSearchSource = searchSources.some(
        (src) => src.entity !== String(entity) || src.recordIdColumn !== 'b.id'
      )

      // Additional partial-coverage checks for customFieldSources
      if (!partialIndexWarning && Array.isArray(opts.customFieldSources) && opts.customFieldSources.length > 0 && this.isForcePartialIndexEnabled()) {
        const seen = new Set<string>([entity])
        for (const source of opts.customFieldSources) {
          const targetEntity = source?.entityId ? String(source.entityId) : null
          if (!targetEntity || seen.has(targetEntity)) continue
          seen.add(targetEntity)
          const sourceHasCustomFields = await this.entityHasActiveCustomFields(
            targetEntity,
            opts.tenantId ?? null,
            resolveCustomFieldQueryOrganizationScope(opts.organizationIds, opts.organizationId ?? null),
          )
          if (!sourceHasCustomFields) {
            if (debugEnabled) this.debug('query:coverage:skip-no-custom-fields', { entity: targetEntity })
            continue
          }
          const sourceTable = source.table ?? resolveEntityTableName(this.em, targetEntity)
          try {
            const gap = await profiler.measure(
              'resolve_coverage_gap',
              () => this.resolveCoverageGap(targetEntity, opts, coverageScope, sourceTable),
              (value) => (value
                ? {
                    entity: targetEntity, scope: value.scope,
                    baseCount: value.stats?.baseCount ?? null,
                    indexedCount: value.stats?.indexedCount ?? null,
                  }
                : { entity: targetEntity, scope: null })
            )
            if (!gap) continue
            if (!opts.skipAutoReindex) {
              await this.scheduleAutoReindex(targetEntity, opts, gap.stats, coverageScope?.organizationId ?? null)
            }
            partialIndexWarning = {
              entity: targetEntity,
              entityLabel: this.resolveEntityLabel(targetEntity),
              baseCount: gap.stats?.baseCount ?? null,
              indexedCount: gap.stats?.indexedCount ?? null,
              scope: gap.stats ? gap.scope : undefined,
            }
            if (debugEnabled) {
              if (gap.stats) this.debug('query:partial-coverage:forced', { entity: targetEntity, baseCount: gap.stats.baseCount, indexedCount: gap.stats.indexedCount, scope: gap.scope })
              else this.debug('query:partial-coverage:forced', { entity: targetEntity })
            }
            break
          } catch (err) {
            if (debugEnabled) this.debug('query:partial-coverage:check-failed', { entity: targetEntity, error: err instanceof Error ? err.message : err })
          }
        }
      }

      if (
        !partialIndexWarning &&
        wantsCf &&
        entityHasActiveCustomFields &&
        this.isForcePartialIndexEnabled() &&
        opts.tenantId
      ) {
        try {
          await this.indexCoverageStats(entity, opts, coverageScope)
          const globalStats = await this.indexCoverageStats(entity, opts, coverageScope)
          if (globalStats) {
            const globalBase = globalStats.baseCount
            const globalIndexed = globalStats.indexedCount
            const globalGap = (globalBase > 0 && globalIndexed < globalBase) || globalIndexed > globalBase
            if (globalGap) {
              logger.warn('Partial index coverage detected at global scope; forcing query index usage due to FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES', { entity, baseCount: globalBase, indexedCount: globalIndexed, scope: 'global' })
              if (debugEnabled) this.debug('query:partial-coverage:forced', { entity, baseCount: globalBase, indexedCount: globalIndexed, scope: 'global' })
              partialIndexWarning = {
                entity, entityLabel: this.resolveEntityLabel(entity),
                baseCount: globalBase, indexedCount: globalIndexed, scope: 'global',
              }
            }
          }
        } catch (err) {
          if (debugEnabled) this.debug('query:partial-coverage:global-check-failed', { entity, error: err instanceof Error ? err.message : err })
        }
      }

      const resolveBaseColumn = (field: string): string | null => {
        if (columns.has(field)) return field
        if (field === 'organization_id' && columns.has('id')) return 'id'
        return null
      }
      const fallbackOrgId =
        opts.organizationId
        ?? (Array.isArray(opts.organizationIds) && opts.organizationIds.length === 1 ? opts.organizationIds[0] : null)
      const decryptEnabled = resolveDecryptEnabled(opts)
      const encSvc = decryptEnabled ? this.getEncryptionService() : null
      const resolvedSorts: Sort[] = []
      for (const sort of opts.sort || []) {
        const field = String(sort.field)
        if (field.startsWith('cf:')) {
          resolvedSorts.push({ field, dir: sort.dir })
        } else {
          const baseField = resolveBaseColumn(field)
          if (!baseField) continue
          resolvedSorts.push({
            ...sort,
            field: baseField,
            fallbackFields: sort.fallbackFields?.map(resolveBaseColumn).filter((column) => column !== null),
          })
        }
      }
      const plainSortFields = getSortFields(resolvedSorts.filter((sort) => !sort.field.startsWith('cf:')))
      const encryptedFieldNames = await resolveEncryptedFieldNames(
        encSvc,
        entity,
        opts.tenantId ?? null,
        fallbackOrgId,
      )
      const encryptedSortFields = matchEncryptedSortFields(encryptedFieldNames, plainSortFields)
      const requiresPlaintextSort = encryptedSortFields.size > 0
      if (!decryptEnabled && plainSortFields.length > 0) {
        const declinedSortFields = await resolveEncryptedSortFields(
          this.getEncryptionService(),
          entity,
          plainSortFields,
          opts.tenantId ?? null,
          fallbackOrgId,
        )
        if (declinedSortFields.size > 0) {
          logger.warn(DECLINED_ENCRYPTED_SORT_LOG_MESSAGE, {
            entity: String(entity),
            sortFields: Array.from(declinedSortFields),
          })
        }
      }
      const requestedFields = opts.fields && opts.fields.length ? opts.fields.map(String) : null
      const injectsTenantIdForDecrypt =
        encSvc != null
        && hasTenantColumn
        && requestedFields != null
        && !requestedFields.includes('tenant_id')
        && !requestedFields.includes('tenantId')
        && (encryptedFieldNames === null || encryptedFieldNames.length > 0)
      const injectsIdForDecrypt =
        encSvc != null
        && requestedFields != null
        && !requestedFields.includes('id')
        && (encryptedFieldNames === null || encryptedFieldNames.length > 0)
        && await this.columnExists(baseTable, 'id')
      const injectsOrganizationIdForCfStrip =
        opts.includeCustomFields === true
        && hasOrganizationColumn
        && requestedFields != null
        && !requestedFields.includes('organization_id')

      const cfSortKeys = Array.from(new Set(
        resolvedSorts.filter((sort) => sort.field.startsWith('cf:')).map((sort) => sort.field.slice(3))
      ))
      const cfSortKinds = cfSortKeys.length
        ? await this.resolveCustomFieldSortKinds(
            indexSources.map((source) => String(source.entityId)),
            opts.tenantId ?? null,
            resolveCfDefIndexOrgCandidates(opts.organizationIds, fallbackOrgId),
            cfSortKeys,
          )
        : new Map<string, string>()

      // ────────────────────────────────────────────────────────────────
      // Build a reusable "applyQueryShape" function that applies every
      // WHERE/JOIN/scope to a fresh SelectQueryBuilder. We use this in
      // place of knex's `.clone()` for producing count + data queries.
      // ────────────────────────────────────────────────────────────────

      const applyBaseScope = (q: AnyBuilder): AnyBuilder => {
        let next = q
        if (orgScope && hasOrganizationColumn) {
          next = this.applyOrganizationScope(next, qualify('organization_id'), orgScope)
        }
        if (hasTenantColumn) {
          next = next.where(qualify('tenant_id'), '=', opts.tenantId)
        }
        if (!opts.withDeleted && hasDeletedColumn) {
          next = next.where(qualify('deleted_at'), 'is', null)
        }
        if (rootAccessPredicate) next = next.where(rootAccessPredicate)
        return next
      }

      const applyEntityIndexesJoin = (q: AnyBuilder): AnyBuilder => {
        return q.leftJoin('entity_indexes as ei', (jb: any) => {
          let jc = jb
            .on('ei.entity_type', '=', String(entity))
            .onRef('ei.entity_id', '=', sql<string>`(${sql.ref(qualify('id'))}::text)`)
          if (hasOrganizationColumn) {
            jc = jc
              .onRef('ei.organization_id', '=', qualify('organization_id'))
              .on('ei.organization_id', 'is not', null)
          }
          if (hasTenantColumn) {
            jc = jc
              .onRef('ei.tenant_id', '=', qualify('tenant_id'))
              .on('ei.tenant_id', 'is not', null)
          } else {
            jc = jc.on('ei.tenant_id', 'is', null)
          }
          if (!opts.withDeleted) {
            jc = jc.on('ei.deleted_at', 'is', null)
          }
          return jc
        })
      }

      const applyCustomFieldSourceJoins = (q: AnyBuilder): AnyBuilder => {
        let next = q
        for (const source of preparedCfSources) {
          const join = source.join
          if (!join) continue
          const joinType = (join.type ?? 'left') === 'inner' ? 'innerJoin' : 'leftJoin'
          next = (next as any)[joinType](`${source.table} as ${source.alias}`, (jb: any) =>
            jb.onRef(`${source.alias}.${join.toField}`, '=', qualify(join.fromField)))
          // Index join for source
          next = next.leftJoin(`entity_indexes as ${source.indexAlias}`, (jb: any) => {
            let jc = jb
              .on(`${source.indexAlias}.entity_type`, '=', String(source.entityId))
              .onRef(`${source.indexAlias}.entity_id`, '=', sql<string>`(${sql.ref(`${source.alias}.${source.recordIdColumn}`)}::text)`)
            const orgRef = source.organizationField
              ? `${source.alias}.${source.organizationField}`
              : (columns.has('organization_id') ? qualify('organization_id') : null)
            if (orgRef) {
              jc = jc
                .onRef(`${source.indexAlias}.organization_id`, '=', orgRef)
                .on(`${source.indexAlias}.organization_id`, 'is not', null)
            }
            const tenantRef = source.tenantField
              ? `${source.alias}.${source.tenantField}`
              : (columns.has('tenant_id') ? qualify('tenant_id') : null)
            if (tenantlessIndexSources.has(source.indexAlias)) {
              jc = jc.on(`${source.indexAlias}.tenant_id`, 'is', null)
            } else if (tenantRef) {
              jc = jc
                .onRef(`${source.indexAlias}.tenant_id`, '=', tenantRef)
                .on(`${source.indexAlias}.tenant_id`, 'is not', null)
            }
            if (!opts.withDeleted) jc = jc.on(`${source.indexAlias}.deleted_at`, 'is', null)
            return jc
          })
        }
        return next
      }

      // Custom-field leaves that belong to an OR disjunct are handled together with
      // the base ones below; applying them here would AND them onto every disjunct.
      const regularCfFilters = cfFilters.filter((filter) => !filter.orGroup)
      const orGroupCfFilters = cfFilters.filter((filter) => filter.orGroup)

      const applyCfFilters = (q: AnyBuilder): AnyBuilder => {
        let next = q
        for (const filter of regularCfFilters) {
          next = this.applyCfFilterAcrossSources(
            next, filter.field, filter.op, filter.value, indexSources, searchRuntime,
          )
        }
        return next
      }

      const regularBaseFilters = baseFilters.filter((filter) => !filter.orGroup)
      const orGroupFilters = baseFilters.filter((filter) => filter.orGroup)

      const applyRegularBaseFilters = (q: AnyBuilder): AnyBuilder => {
        let next = q
        for (const filter of regularBaseFilters) {
          if (filter.op === 'accent_search') {
            const payload = filter.value as AccentSearchPredicate
            next = next.where(buildAccentSearchPredicate(payload.columns, payload.term, 'b'))
            continue
          }
          const fieldName = String(filter.field)
          const baseField = resolveBaseColumn(fieldName)
          if (!baseField) {
            next = this.applyIndexDocFilterFromAlias(
              next, 'ei', entity, fieldName, filter.op, filter.value, 'b.id', searchRuntime,
            )
            continue
          }
          const column = qualify(baseField)
          next = this.applyColumnFilter(next, column, filter, {
            ...searchRuntime,
            entity, field: fieldName, recordIdColumn: 'b.id',
          })
        }
        return next
      }

      // Also used by the count shape: cf leaves (and doc-based base leaves) reference
      // the index rowset aliases, so any group containing one routes the whole
      // disjunction inside the seeded-rowset EXISTS, where those aliases exist.
      const applyOrGroupedBaseFilters = (q: AnyBuilder): AnyBuilder => {
        if (orGroupFilters.length === 0 && orGroupCfFilters.length === 0 && groupedJoinFilters.size === 0) return q
        // `BaseFilter` here is just the normalized-leaf shape; the `cf` bucket holds
        // custom-field leaves, which never resolve to a base column.
        const groups = new Map<string, { base: BaseFilter[]; cf: BaseFilter[] }>()
        const bucketFor = (orGroup: string) => {
          const existing = groups.get(orGroup) ?? { base: [], cf: [] }
          groups.set(orGroup, existing)
          return existing
        }
        for (const groupId of groupedJoinFilters.keys()) bucketFor(groupId)
        for (const filter of orGroupFilters) {
          if (!filter.orGroup) continue
          bucketFor(filter.orGroup).base.push(filter)
        }
        // Custom-field leaves belong to the same disjunct as the base ones sharing
        // their orGroup, so a mixed `base OR cf` filter unites rather than intersects.
        for (const filter of orGroupCfFilters) {
          if (!filter.orGroup) continue
          bucketFor(filter.orGroup).cf.push(filter)
        }
        // A cf leaf that compiles to no predicate is dropped, and a disjunct left with
        // no leaves is dropped too — an empty AND would read as TRUE and widen the result.
        const applicableGroups = Array.from(groups.entries())
          .map(([groupId, group]) => ({
            predicate: groupedJoinPredicates.get(groupId),
            base: group.base,
            cf: group.cf.filter((filter) =>
              this.cfFilterHasPredicate(filter.op, filter.value, indexSources, searchRuntime),
            ),
          }))
          .filter((group) => group.base.length > 0 || group.cf.length > 0 || group.predicate)
        if (applicableGroups.length === 0) return q
        const hoisted = this.tryApplyHoistedOrSearchTokens(
          q, applicableGroups, resolveBaseColumn, qualify, entity, searchRuntime,
        )
        if (hoisted) return hoisted
        // Combine all groups in a single WHERE: disjuncts are OR'd together; within
        // each disjunct, fields are AND'd. Building this as separate `.where()` calls
        // would AND the disjuncts (wrong semantics).
        return q.where((eb: any) => {
          const disjuncts = applicableGroups.map((groupFilters) => {
            const parts = [
              ...(groupFilters.predicate ? [groupFilters.predicate] : []),
              ...groupFilters.base.map((filter) =>
                this.buildBaseFilterExpression(eb, filter, resolveBaseColumn, qualify, entity, searchRuntime),
              ),
              ...groupFilters.cf.map((filter) =>
                this.buildCfFilterExpression(
                  eb, filter.field, filter.op, filter.value, indexSources, searchRuntime,
                ),
              ),
            ]
            return parts.length === 1 ? parts[0] : eb.and(parts)
          })
          return disjuncts.length === 1 ? disjuncts[0] : eb.or(disjuncts)
        })
      }

      const applyAliasScopes = async (target: AnyBuilder, aliasName: string): Promise<AnyBuilder> => {
        let next = target
        const tableName = aliasTables.get(aliasName)
        if (!tableName) return next
        if (orgScope && joinMap.get(aliasName)?.organizationScoped !== false && await this.columnExists(tableName, 'organization_id')) {
          next = this.applyOrganizationScope(next, `${aliasName}.organization_id`, orgScope)
        }
        if (opts.tenantId && await this.columnExists(tableName, 'tenant_id')) {
          next = next.where(`${aliasName}.tenant_id`, '=', opts.tenantId)
        }
        if (!opts.withDeleted && await this.columnExists(tableName, 'deleted_at')) {
          next = next.where(`${aliasName}.deleted_at`, 'is', null)
        }
        if (rowAccess) {
          const aliasPredicate = await rowAccess.predicateFor(joinMap.get(aliasName)?.entityId, aliasName)
          if (aliasPredicate) next = next.where(aliasPredicate)
        }
        return next
      }

      const applyJoinFilterOpFn = (target: AnyBuilder, column: string, op: FilterOp, value?: unknown): AnyBuilder =>
        this.applyJoinColumnFilterOp(target, column, op, value)

      const applyJoinSearchFilterOp = async (
        target: AnyBuilder,
        filter: { column: string; op: FilterOp; value?: unknown },
        _qualified: string,
        join: ResolvedJoin,
      ): Promise<{ applied: boolean; builder: AnyBuilder }> => {
        const unchanged = { applied: false, builder: target }
        if (!searchEnabled || !join.entityId) return unchanged
        if (!['like', 'ilike'].includes(filter.op)) return unchanged
        if (typeof filter.value !== 'string' || filter.value.trim().length === 0) return unchanged

        const joinOrgScope = join.organizationScoped === false ? null : orgScope
        const searchAvailable = await this.searchAvailability().hasTokens(String(join.entityId), opts.tenantId ?? null, joinOrgScope)
        if (!searchAvailable) return unchanged

        const joinedPolicy = resolveEntitySearchFieldPolicy(String(join.entityId), searchConfig)
        if (
          searchConfig.useIlikeForNonEncryptedFields !== true &&
          fieldNameCandidates(filter.column).some((candidate) => isPlaintextBypassField(joinedPolicy, candidate))
        ) {
          const joinedEncrypted = await this.resolveKnownEncryptedLikeFields(String(join.entityId), opts.tenantId ?? null)
          if (joinedEncrypted != null && !isEncryptedLikeField(joinedEncrypted, filter.column)) {
            return unchanged
          }
        }

        const joinedIsLongText = fieldNameCandidates(filter.column).some((candidate) => isLongTextSearchField(joinedPolicy, candidate))
        const tokens = tokenizeQueryForField(String(filter.value), searchConfig, { isLongText: joinedIsLongText })
        if (!tokens.hashes.length) {
          // The joined column falls back to ILIKE, which only answers plaintext. On a column the
          // joined entity's map KNOWS is encrypted that ILIKE would run against ciphertext, so a
          // term too short to tokenize matches nothing instead (#11748).
          const joinedEncrypted = await this.resolveKnownEncryptedLikeFields(String(join.entityId), opts.tenantId ?? null)
          return joinedEncrypted != null && isEncryptedLikeField(joinedEncrypted, filter.column)
            ? { applied: true, builder: target.where(sql<boolean>`false`) }
            : unchanged
        }

        usedSearchTokens = true
        const joinedCompactContext = await prepareCompactSearchTokenReadContext({
          db,
          entityTypes: [String(join.entityId)],
          fields: [filter.column],
          tenantId: opts.tenantId ?? null,
          keyDeps: { encryptionService: this.getEncryptionService() as WriteKeyService | null },
        })
        recordSearchTokenMode(joinedCompactContext?.storageMode)
        const joinedIdIsUuid = (await this.getJoinedColumnType(join.table, 'id'))?.toLowerCase() === 'uuid'
        return this.applySearchTokens(target, {
          entity: String(join.entityId),
          field: filter.column,
          hashes: tokens.hashes,
          tokens: tokens.tokens,
          recordIdColumn: `${join.alias}.id`,
          recordIdIsUuid: joinedIdIsUuid,
          tenantId: opts.tenantId ?? null,
          organizationScope: joinOrgScope,
          mintAlias: searchRuntime.mintAlias,
          compactContext: joinedCompactContext,
        })
      }

      const groupedJoinPredicates = await buildGroupedJoinFilterPredicates({
        db, baseTable, joinMap, groupedJoinFilters, aliasTables,
        qualifyBase: qualify,
        applyAliasScope: (target, alias) => applyAliasScopes(target, alias),
        applyFilterOp: applyJoinFilterOpFn,
        applyJoinFilterOp: applyJoinSearchFilterOp,
        columnExists: (targetTable, column) => this.columnExists(targetTable, column),
      })

      const applyQueryShape = async (q: AnyBuilder): Promise<AnyBuilder> => {
        let next = applyBaseScope(q)
        next = applyEntityIndexesJoin(next)
        next = applyCustomFieldSourceJoins(next)
        next = applyCfFilters(next)
        next = applyRegularBaseFilters(next)
        next = applyOrGroupedBaseFilters(next)
        // applyJoinFilters is the shared helper that handles `joinFilters` (ALIAS:col -> value).
        next = await applyJoinFilters({
          db,
          baseTable,
          builder: next,
          joinMap,
          joinFilters,
          aliasTables,
          qualifyBase: (column) => qualify(column),
          applyAliasScope: async (target: any, alias: string) => applyAliasScopes(target as AnyBuilder, alias),
          applyFilterOp: (target, column, op, value) => applyJoinFilterOpFn(target as AnyBuilder, column, op, value),
          applyJoinFilterOp: applyJoinSearchFilterOp,
          columnExists: (tbl, column) => this.columnExists(tbl, column),
        })
        return next
      }

      const hasCustomFieldFilters = cfFilters.length > 0
      const canOptimizeCount = !hasCustomFieldFilters && !hasNonBaseSearchSource

      // ── Count shape (#4552 Phase 2) ─────────────────────────────────
      // The count query is rebuilt rather than derived from the display shape:
      // base scope + filters only. Predicates that read the left-joined index
      // rowset (cf filters, doc filters, or-groups with doc members, token
      // searches over joined sources) evaluate against the *same* rowset as the
      // display query, but confined inside a single correlated EXISTS built
      // from a one-row seed — so the per-base-row rowset is identical, yet a
      // semi-join cannot multiply base rows. The count therefore needs no
      // DISTINCT or GROUP BY, and an outer LIMIT actually bounds the scan (no
      // blocking aggregate between the LIMIT and the scan).
      const isRowsetDependentFilter = (filter: BaseFilter): boolean => {
        if (filter.op === 'accent_search') return false
        const baseField = resolveBaseColumn(String(filter.field))
        if (!baseField) return true
        // Token search may probe joined sources' record ids, which only exist
        // on the index rowset.
        if (
          (filter.op === 'like' || filter.op === 'ilike') &&
          searchRuntime.enabled &&
          typeof filter.value === 'string' &&
          hasNonBaseSearchSource
        ) return true
        return false
      }
      const rowsetRegularFilters = regularBaseFilters.filter((filter) => isRowsetDependentFilter(filter))
      const outerRegularFilters = regularBaseFilters.filter((filter) => !isRowsetDependentFilter(filter))
      // Or-groups are disjuncts of one $or, so they cannot be split between the
      // outer query and the rowset — one doc-dependent member moves them all in.
      const orGroupsRowsetDependent =
        orGroupCfFilters.length > 0 ||
        orGroupFilters.some((filter) => isRowsetDependentFilter(filter))
      const hasInnerTypedCfSource = preparedCfSources.some((source) =>
        (source.join.type ?? 'left') === 'inner')
      const needsIndexRowset =
        hasCustomFieldFilters ||
        rowsetRegularFilters.length > 0 ||
        orGroupsRowsetDependent ||
        hasInnerTypedCfSource

      const applyCountShape = async (q: AnyBuilder): Promise<AnyBuilder> => {
        let next = applyBaseScope(q)
        for (const filter of outerRegularFilters) {
          if (filter.op === 'accent_search') {
            const payload = filter.value as AccentSearchPredicate
            next = next.where(buildAccentSearchPredicate(payload.columns, payload.term, 'b'))
            continue
          }
          const baseField = resolveBaseColumn(String(filter.field))
          if (!baseField) continue
          next = this.applyColumnFilter(next, qualify(baseField), filter, {
            ...searchRuntime, entity, field: String(filter.field), recordIdColumn: qualify('id'),
          })
        }
        if (!orGroupsRowsetDependent) next = applyOrGroupedBaseFilters(next)
        if (needsIndexRowset) {
          // One seed row per base row, then the display query's own join
          // builders — the rowset inside the EXISTS is the display rowset.
          // Built from `db` (not the where-callback's expression builder),
          // matching applyJoinFilters' detached-subquery idiom; correlated
          // references to the outer base alias resolve at compile time.
          let rowset: AnyBuilder = db
            .selectFrom(sql`(select 1)`.as('om_count_seed'))
            .select(sql<number>`1`.as('one'))
          rowset = applyEntityIndexesJoin(rowset)
          rowset = applyCustomFieldSourceJoins(rowset)
          rowset = applyCfFilters(rowset)
          for (const filter of rowsetRegularFilters) {
            const baseField = resolveBaseColumn(String(filter.field))
            if (!baseField) {
              rowset = this.applyIndexDocFilterFromAlias(
                rowset, 'ei', entity, String(filter.field), filter.op, filter.value, qualify('id'), searchRuntime,
              )
              continue
            }
            rowset = this.applyColumnFilter(rowset, qualify(baseField), filter, {
              ...searchRuntime, entity, field: String(filter.field), recordIdColumn: qualify('id'),
            })
          }
          if (orGroupsRowsetDependent) rowset = applyOrGroupedBaseFilters(rowset)
          const capturedRowset = rowset
          next = next.where((eb: any) => eb.exists(capturedRowset))
        }
        next = await applyJoinFilters({
          db,
          baseTable,
          builder: next,
          joinMap,
          joinFilters,
          aliasTables,
          qualifyBase: (column) => qualify(column),
          applyAliasScope: async (target: any, alias: string) => applyAliasScopes(target as AnyBuilder, alias),
          applyFilterOp: (target, column, op, value) => applyJoinFilterOpFn(target as AnyBuilder, column, op, value),
          applyJoinFilterOp: applyJoinSearchFilterOp,
          columnExists: (tbl, column) => this.columnExists(tbl, column),
        })
        return next
      }

      // Selection (for data query)
      const selectFieldSet = new Set<string>((opts.fields && opts.fields.length) ? opts.fields.map(String) : Array.from(columns.keys()))
      if (requiresPlaintextSort) {
        for (const field of encryptedSortFields) selectFieldSet.add(field)
      }
      if (injectsTenantIdForDecrypt) selectFieldSet.add('tenant_id')
      if (injectsIdForDecrypt) selectFieldSet.add('id')
      const cfDefOrgCandidates = resolveCustomFieldQueryOrganizationScope(opts.organizationIds, fallbackOrgId)
      if (opts.includeCustomFields === true) {
        const entityIds = Array.from(new Set(indexSources.map((src) => String(src.entityId))))
        try {
          const resolvedKeys = await this.resolveAvailableCustomFieldKeys(
            entityIds,
            opts.tenantId ?? null,
            cfDefOrgCandidates,
          )
          resolvedKeys.forEach((key) => selectFieldSet.add(`cf:${key}`))
          if (this.isDebugVerbosity()) this.debug('query:cf:resolved-keys', { entity, keys: resolvedKeys })
        } catch (err) {
          logger.warn('Failed to resolve custom field keys', { entity, err })
        }
        if (injectsOrganizationIdForCfStrip) selectFieldSet.add('organization_id')
      } else if (Array.isArray(opts.includeCustomFields)) {
        opts.includeCustomFields.map((key) => String(key)).forEach((key) => selectFieldSet.add(`cf:${key}`))
      }
      const selectFields = Array.from(selectFieldSet)

      const applySelection = (q: AnyBuilder, fieldsOverride?: string[]): AnyBuilder => {
        let next = q
        const fields = fieldsOverride ?? selectFields
        for (const field of fields) {
          const fieldName = String(field)
          if (fieldName.startsWith('cf:')) {
            const alias = this.sanitize(fieldName)
            const jsonExpr = this.buildCfJsonExprSql(fieldName, indexSources)
            const exprRaw = jsonExpr ?? sql`NULL::jsonb`
            next = next.select(exprRaw.as(alias))
          } else if (columns.has(fieldName)) {
            next = next.select(`${qualify(fieldName)} as ${fieldName}`)
          }
        }
        return next
      }

      const applySort = (q: AnyBuilder): AnyBuilder => {
        let next = q
        if (requiresPlaintextSort) return next
        if (Array.isArray(opts.preferredIdOrder) && opts.preferredIdOrder.length > 0) {
          next = next.leftJoin(
            sql`unnest(${sql.val(opts.preferredIdOrder)}::text[]) WITH ORDINALITY AS _om_id_order(_id, _pos)` as any,
            (join: any) => join.on(sql`_om_id_order._id = (${sql.ref(qualify('id'))})::text`),
          )
          next = next.orderBy(sql`_om_id_order._pos asc nulls last`)
          next = next.orderBy(qualify('id'), SortDir.Asc)
          return next
        }
        if (validatedPreferredSearchOrder && validatedPreferredSearchOrder.term.trim().length > 0) {
          const { rankExpr, tiebreakExpr } = buildSearchRelevanceOrderExpressions(validatedPreferredSearchOrder, qualify)
          next = next.orderBy(rankExpr, SortDir.Asc)
          next = next.orderBy(tiebreakExpr, SortDir.Asc)
          next = next.orderBy(qualify('id'), SortDir.Asc)
          return next
        }
        for (const s of resolvedSorts) {
          const fieldName = String(s.field)
          if (fieldName.startsWith('cf:')) {
            const textExpr = this.buildCfTextExprSql(fieldName, indexSources)
            if (textExpr) {
              const direction = sql.raw(coerceSortDirection(s.dir))
              const kind = cfSortKinds.get(fieldName.slice(3))
              let sortExpr: RawBuilder<unknown> = textExpr
              if (kind && NUMERIC_CF_SORT_KINDS.has(kind)) {
                const jsonExpr = this.buildCfJsonExprSql(fieldName, indexSources)
                // The index doc does not guarantee a numeric scalar for a
                // numeric-kind field (ciphertext on an encrypted field, a JSON
                // array from a multi-value/duplicated-row source, or a stale
                // value from before the kind changed) — casting unconditionally
                // turns one bad row into a 500 for the whole list. Only cast
                // when the doc value is actually a JSON number; anything else
                // sorts as NULL, same as an unset field (#5674 review).
                sortExpr = jsonExpr
                  ? sql`CASE WHEN jsonb_typeof(${jsonExpr}) = 'number' THEN (${textExpr})::numeric END`
                  : textExpr
              }
              next = next.orderBy(sql`${sortExpr} ${direction} NULLS LAST`)
            }
          } else {
            next = next.orderBy(resolveBaseSortExpression(s, qualify), s.dir ?? SortDir.Asc)
          }
        }
        const lastSort = resolvedSorts.at(-1)
        if (lastSort && (lastSort.field !== 'id' || lastSort.fallbackFields?.length)) {
          next = next.orderBy(qualify('id'), SortDir.Asc)
        }
        return next
      }

      const page = opts.page?.page ?? 1
      const pageSize = opts.page?.pageSize ?? 20
      const sqlDebugEnabled = this.isSqlDebugEnabled()

      // Both count paths build the same rebuilt shape; for `canOptimizeCount`
      // queries `needsIndexRowset` is false, so the shape degenerates to
      // base-scope + filters exactly as the optimized path always had.
      // `wasOptimizable` carries NO control flow — it only labels the debug
      // timing so operators can keep telling the two shapes apart.
      // TODO(2026-08-12): remove `canOptimizeCount` once the shape convergence
      // has soaked (tracked in the #4552 spec as the Phase 2 follow-up).
      const prepareCount = async () => {
        const countCap = resolveListCountCap()
        const countRoot = db.selectFrom(`${baseTable} as b` as any)
        const shape = await applyCountShape(countRoot)
        const countQuery = countCap !== null
          ? db
              .selectFrom(shape.select(sql<number>`1`.as('one')).limit(countCap + 1).as('om_count_probe') as any)
              .select(sql<string>`count(*)`.as('count'))
          : shape.select(sql<string>`count(*)`.as('count'))
        const run = async () => {
          if (debugEnabled && sqlDebugEnabled) {
            const compiled = countQuery.compile()
            this.debug('query:sql:count', { entity, sql: compiled.sql, bindings: compiled.parameters })
          }
          const countRow = await this.captureSqlTiming(
            'query:sql:count', entity,
            () => countQuery.executeTakeFirst(),
            { optimized: canOptimizeCount }, profiler,
          )
          return this.parseCount(countRow)
        }
        const result = (probed: number): { total: number; warning?: ListCountCapWarning } => {
          if (countCap !== null && probed > countCap) {
            return { total: countCap, warning: { entity, cap: countCap } }
          }
          return { total: probed }
        }
        return { countQuery, run, result }
      }
      const count = rowsOnly && !requiresPlaintextSort && !partialIndexWarning ? null : await prepareCount()
      // An uncorrelated scalar retains the independent capped probe and its row-access
      // predicates. An empty page has no scalar to read, so execute the same probe alone.
      const inlineCount = count && opts.inlineListCount && !requiresPlaintextSort && !rowsOnly ? count : null
      let counted = count && !inlineCount ? count.result(await count.run()) : null

      const dekKeyCache = new Map<string | null, string | null>()
      // Resolved lazily and only once per query, then memoized per scope: rows of one
      // organization share a kind map. `resolveCustomFieldKinds()` still runs for every
      // row once encryption is active, but the underlying `custom_field_defs` lookup is
      // TTL-cached, so a warm cache adds no extra query.
      let customFieldKinds: Promise<CustomFieldKindMapResolver> | null = null
      const resolveCustomFieldKinds = (): Promise<CustomFieldKindMapResolver> => {
        if (!customFieldKinds) {
          customFieldKinds = this.resolveCustomFieldKindIndex(
            Array.from(new Set(indexSources.map((src) => String(src.entityId)))),
            opts.tenantId ?? null,
          ).then((index) => createCustomFieldKindMapResolver(index))
        }
        return customFieldKinds
      }

      const refusalTally = new DecryptRefusalTally()
      const resolveRowScope = (item: Record<string, unknown>) =>
        resolveRowDecryptScope(item, { tenantId: opts.tenantId, organizationId: fallbackOrgId }, refusalTally)

      const decryptRow = async (item: Record<string, unknown>): Promise<Record<string, unknown>> => {
        let next = item
        if (!encSvc) return next
        const decision = resolveRowScope(next)
        if (!decision.decrypt) return next
        if (encSvc?.decryptEntityPayload) {
          const decrypt = encSvc.decryptEntityPayload.bind(encSvc) as (
            entityId: EntityId, payload: Record<string, unknown>, tenantId: string | null, organizationId: string | null,
            options?: { em?: EntityManager },
          ) => Promise<Record<string, unknown>>
          try {
            const decrypted = await decrypt(entity, next, decision.tenantId, decision.organizationId, { em: this.em })
            next = { ...next, ...decrypted }
          } catch (err) {
            if (isEncryptionUnavailableError(err)) throw err
            logger.error('Error decrypting entity payload', { err })
          }
        }
        if (encSvc) {
          try {
            // The kind is resolved against the very scope the value is decrypted with, so an
            // organization-specific definition can never type another organization's value.
            const cfScope = {
              tenantId: decision.tenantId,
              organizationId: decision.organizationId,
            }
            const resolveKinds = await resolveCustomFieldKinds()
            next = await decryptIndexDocCustomFields(
              next, cfScope, encSvc as any, dekKeyCache,
              resolveKinds(cfScope.organizationId, cfScope.tenantId),
            )
          } catch (err) {
            if (isEncryptionUnavailableError(err)) throw err
          }
        }
        return next
      }

      const reportDecryptRefusals = () => {
        if (refusalTally.refused === 0) return
        logger.warn(DECRYPT_REFUSAL_LOG_MESSAGE, refusalTally.toLogContext(String(entity)))
      }

      let items: Record<string, unknown>[]
      let encryptedSortRowCapWarning: EncryptedSortRowCapWarning | undefined

      if (requiresPlaintextSort) {
        // Phase 1: slim id+sort-columns candidate scan, decrypt with one decryptor per scope
        // (per row for a `cf:` sort), then select the page's ids from all candidates.
        // Skip unused index/profile LEFT JOINs when no `cf:` sort projects them;
        // rowset-dependent filters stay confined inside `applyCountShape`'s EXISTS.
        const cap = resolveEncryptedSortMaxRows()
        const phase1Root = db.selectFrom(`${baseTable} as b` as any)
        const phase1NeedsIndexJoins = cfSortKeys.length > 0
        let phase1 = phase1NeedsIndexJoins
          ? await applyQueryShape(phase1Root)
          : await applyCountShape(phase1Root)
        const scopeFieldNames = [
          hasTenantColumn ? 'tenant_id' : null,
          hasOrganizationColumn ? 'organization_id' : null,
        ].filter((field): field is string => field !== null)
        const sortFieldNames = Array.from(new Set(['id', ...scopeFieldNames, ...getSortFields(resolvedSorts)]))
        phase1 = applySelection(phase1, sortFieldNames)
        if (cap !== null) {
          // Probe one row past the cap: truncation is detected from the candidate
          // scan itself, not by comparing against `total` — which may itself be
          // capped (`OM_LIST_COUNT_CAP`) and would then never exceed the sort cap.
          phase1 = phase1.limit(cap + 1).orderBy(qualify('id'), 'asc' as any)
        }
        if (debugEnabled && sqlDebugEnabled) {
          const compiled = phase1.compile()
          this.debug('query:sql:data:phase1', { entity, sql: compiled.sql, bindings: compiled.parameters })
        }
        const candidateRowsRaw = await this.captureSqlTiming(
          'query:sql:data:phase1', entity,
          () => phase1.execute(),
          { phase: 1 }, profiler,
        ) as Record<string, unknown>[]
        const sortTruncated = cap !== null && candidateRowsRaw.length > cap
        const candidateRows = sortTruncated && cap !== null ? candidateRowsRaw.slice(0, cap) : candidateRowsRaw
        // A `cf:` sort value needs `decryptRow`, which also opens index-document custom fields.
        const createFieldDecryptor = encSvc?.decryptEntityPayload && cfSortKeys.length === 0
          ? encSvc.createFieldDecryptor?.bind(encSvc)
          : undefined
        const decryptedCandidates = createFieldDecryptor
          ? await decryptSortCandidatesLean(candidateRows, {
            resolveScope: resolveRowScope,
            createDecryptor: (tenantId, organizationId) => createFieldDecryptor(entity, tenantId, organizationId, { em: this.em }),
            slowDecrypt: decryptRow,
            isFatal: isEncryptionUnavailableError,
            onError: (err) => logger.error('Error decrypting entity payload', { err }),
            concurrency: DECRYPT_CONCURRENCY,
          })
          : await mapWithConcurrencyYielding(candidateRows, DECRYPT_CONCURRENCY, decryptRow)
        const pageIds = selectSortedPage(decryptedCandidates, resolvedSorts, page, pageSize)
          .map((row) => row.id)

        if (sortTruncated && cap !== null) {
          encryptedSortRowCapWarning = {
            entity,
            sortFields: resolvedSorts.map((s) => String(s.field)),
            maxRows: cap,
            totalMatched: counted?.total ?? candidateRowsRaw.length,
          }
        }

        // Phase 2: fetch + decrypt full rows for just the page's ids, then reassemble
        // in phase-1's order (SQL `WHERE id IN (...)` order is unspecified — never
        // trust it for ordering).
        if (pageIds.length === 0) {
          items = []
        } else {
          const phase2Root = db.selectFrom(`${baseTable} as b` as any)
          let phase2 = await applyQueryShape(phase2Root)
          phase2 = applySelection(phase2)
          phase2 = phase2.where(qualify('id'), 'in', pageIds)
          if (debugEnabled && sqlDebugEnabled) {
            const compiled = phase2.compile()
            this.debug('query:sql:data:phase2', { entity, sql: compiled.sql, bindings: compiled.parameters })
          }
          const pageRowsRaw = await this.captureSqlTiming(
            'query:sql:data:phase2', entity,
            () => phase2.execute(),
            { phase: 2 }, profiler,
          ) as Record<string, unknown>[]
          const decryptedPageRows = await mapWithConcurrency(pageRowsRaw, DECRYPT_CONCURRENCY, decryptRow)
          const byId = new Map(decryptedPageRows.map((row) => [String(row.id), row]))
          items = pageIds
            .map((id) => byId.get(String(id)))
            .filter((row): row is Record<string, unknown> => row != null)
        }
      } else {
        const dataRoot = db.selectFrom(`${baseTable} as b` as any)
        const hasCfSelect = selectFields.some((field) => field.startsWith('cf:'))
        const canDeferEntityIndexes =
          cfSortKeys.length === 0
          && !needsIndexRowset
          && preparedCfSources.length === 0
        const canUseDeferredJoin =
          canDeferEntityIndexes
          && hasCfSelect
          && hasOrganizationColumn
          && columns.has('id')
          && !columns.has(DEFERRED_PAGE_ORDER_ALIAS)

        let dataShape: 'pruned' | 'deferred' | 'legacy'
        let dataBuilder: AnyBuilder

        if (canDeferEntityIndexes && !hasCfSelect) {
          // Path A — projection pruning: no cf:* fields requested and no index-dependent
          // filters/sorts, so omit LEFT JOIN entity_indexes completely.
          dataShape = 'pruned'
          dataBuilder = await applyCountShape(dataRoot)
          dataBuilder = applySelection(dataBuilder)
          if (inlineCount) dataBuilder = dataBuilder.select(inlineCount.countQuery.as(LIST_COUNT_ALIAS))
          dataBuilder = applySort(dataBuilder)
          dataBuilder = dataBuilder.limit(pageSize).offset((page - 1) * pageSize)
        } else if (canUseDeferredJoin) {
          // Path B1 — deferred join (late materialization): compute the ordered, bounded
          // page on the base table first, number the page with row_number() OVER () to
          // preserve exact sort order across the outer LEFT JOIN entity_indexes, then
          // hydrate cf:* fields and evaluate inlineCount in the outer SELECT.
          dataShape = 'deferred'
          const innerFieldSet = new Set<string>(
            selectFields.filter((field) => !field.startsWith('cf:') && columns.has(field)),
          )
          innerFieldSet.add('id')
          if (hasOrganizationColumn) innerFieldSet.add('organization_id')
          if (hasTenantColumn) innerFieldSet.add('tenant_id')

          let innerPage = await applyCountShape(dataRoot)
          innerPage = applySelection(innerPage, Array.from(innerFieldSet))
          innerPage = applySort(innerPage)
          innerPage = innerPage.limit(pageSize).offset((page - 1) * pageSize)

          const numberedPage = db
            .selectFrom(innerPage.as(DEFERRED_PAGE_ALIAS) as any)
            .selectAll(DEFERRED_PAGE_ALIAS as any)
            .select(sql<number>`row_number() over ()`.as(DEFERRED_PAGE_ORDER_ALIAS))

          dataBuilder = db.selectFrom(numberedPage.as('b') as any)
          dataBuilder = applyEntityIndexesJoin(dataBuilder)
          dataBuilder = applySelection(dataBuilder)
          if (inlineCount) dataBuilder = dataBuilder.select(inlineCount.countQuery.as(LIST_COUNT_ALIAS))
          dataBuilder = dataBuilder.orderBy(qualify(DEFERRED_PAGE_ORDER_ALIAS), SortDir.Asc)
        } else {
          dataShape = 'legacy'
          dataBuilder = await applyQueryShape(dataRoot)
          dataBuilder = applySelection(dataBuilder)
          if (inlineCount) dataBuilder = dataBuilder.select(inlineCount.countQuery.as(LIST_COUNT_ALIAS))
          dataBuilder = applySort(dataBuilder)
          dataBuilder = dataBuilder.limit(pageSize).offset((page - 1) * pageSize)
        }

        if (debugEnabled && sqlDebugEnabled) {
          const compiled = dataBuilder.compile()
          this.debug('query:sql:data', { entity, sql: compiled.sql, bindings: compiled.parameters, page, pageSize, dataShape })
        }
        const itemsRaw = await this.captureSqlTiming(
          'query:sql:data', entity,
          async () => {
            if (readIds && opts.decryptEncryptedFields === false && requestedFields?.length === 1 && requestedFields[0] === 'id') {
              const ids = await readIds(db, dataBuilder, 'id', async () =>
                (await dataBuilder.execute() as Record<string, unknown>[]).map((row) => row.id)
                  .filter((id): id is string => typeof id === 'string'))
              return ids.map((id) => ({ id }))
            }
            return dataBuilder.execute()
          },
          { page, pageSize, dataShape }, profiler,
        ) as Record<string, unknown>[]
        if (inlineCount) counted = inlineCount.result(takeListCount(itemsRaw) ?? await inlineCount.run())
        items = await mapWithConcurrency(itemsRaw, DECRYPT_CONCURRENCY, decryptRow)
      }
      reportDecryptRefusals()
      if (injectsTenantIdForDecrypt) {
        for (const row of items) delete row.tenant_id
      }
      if (injectsIdForDecrypt) {
        for (const row of items) delete row.id
      }
      if (opts.includeCustomFields === true) {
        await this.stripInvisibleCustomFieldKeys(
          items,
          Array.from(new Set(indexSources.map((src) => String(src.entityId)))),
          opts,
          fallbackOrgId,
        )
        if (injectsOrganizationIdForCfStrip) {
          for (const row of items) delete row.organization_id
        }
      }
      if (debugEnabled) this.debug('query:complete', { entity, total: counted?.total, items: items.length })

      const typedItems = items as unknown as T[]
      if (!counted) {
        finishProfile({ result: 'ok', page, pageSize, itemCount: items.length })
        return { items: typedItems }
      }

      const { total, warning: listCountCapWarning } = counted
      let result: QueryResult<T> = { items: typedItems, page, pageSize, total }
      if (partialIndexWarning || encryptedSortRowCapWarning || listCountCapWarning) {
        const meta: QueryResultMeta = {}
        if (partialIndexWarning) meta.partialIndexWarning = partialIndexWarning
        if (encryptedSortRowCapWarning) meta.encryptedSortRowCapWarning = encryptedSortRowCapWarning
        if (listCountCapWarning) meta.listCountCapWarning = listCountCapWarning
        result.meta = meta
      }

      result = await applyAfterExtensions(result)
      if (ciphertextSearchWarnings.length) {
        result.meta = { ...result.meta, ciphertextSearchWarnings }
      }
      finishProfile({
        result: 'ok', total, page, pageSize,
        itemCount: Array.isArray(items) ? items.length : undefined,
        partialIndexWarning: partialIndexWarning ? true : false,
      })
      return result
    } catch (err) {
      const isSchemaMismatch =
        !retriedSearchTokenMode
        && usedSearchTokens
        && observedSearchTokenModes.size > 0
        && Array.from(observedSearchTokenModes).some((m) => isSearchTokenSchemaMismatchError(err, m))
      if (isSchemaMismatch) {
        if (!this.canRetrySearchTokenSchemaMismatch()) {
          this.searchAvailabilityInstance = null
          invalidateAllSearchTokenSchemaCaches()
        } else {
          const nextMode = await detectSearchTokenStorageMode(this.getDb(), { forceRefresh: true })
          if (observedSearchTokenModes.size > 1 || !observedSearchTokenModes.has(nextMode)) {
            this.searchAvailabilityInstance = null
            clearSearchTokenDictionaryCache()
            clearSearchTokenPresenceCache()
            return this.queryCore<T>(entity, opts, profiler, finishProfile, applyAfterExtensions, true, rowsOnly, readIds)
          }
        }
      }
      finishProfile({ result: 'error', error: err instanceof Error ? err.message : String(err) })
      throw err
    }
  }

  private prepareCustomFieldSources(
    sources: QueryCustomFieldSource[],
  ): PreparedCustomFieldSource[] {
    const prepared: PreparedCustomFieldSource[] = []
    sources.forEach((source, index) => {
      if (!source) return
      const joinTable = source.table ?? resolveEntityTableName(this.em, source.entityId)
      const alias = source.alias ?? `cfs_${index}`
      if (!source.join) {
        throw new Error(`QueryEngine: customFieldSources entry for ${String(source.entityId)} requires a join configuration`)
      }
      prepared.push({
        join: source.join,
        alias,
        indexAlias: `ei_${alias}`,
        entityId: source.entityId,
        recordIdColumn: source.recordIdColumn ?? 'id',
        organizationField: source.organizationField,
        tenantField: source.tenantField,
        table: joinTable,
      })
    })
    return prepared
  }

  private async isCustomEntity(entity: string): Promise<boolean> {
    const cached = this.customEntityCache.get(entity)
    if (cached !== undefined) return cached
    let result = false
    try {
      if (isOrmBackedSystemEntityId(this.em, entity)) {
        // An id backed by a registered ORM table is never doc-storage-backed. Classify it
        // as its base table BEFORE probing `custom_entities`, so neither a stray
        // `custom_entities_storage` row nor an active `custom_entities` row (e.g. a
        // presentation-metadata overlay for a system entity) can hijack every list/detail
        // read for the whole entity type away from its base table (#2939). This mirrors the
        // ORM-backed-first ordering already used by the records API (`classifyRecordsEntity`)
        // and the doc-storage write guard (`assertCustomEntityStorageEntityId`); without it
        // the read classifier alone trusted an active registration row over ORM-table
        // resolution. Surfaces that intentionally read doc records for a dual-declared id
        // pass `forceCustomEntityStorage` in QueryOptions instead.
        result = false
      } else {
        const db = this.getDb() as any
        const row = await db
          .selectFrom('custom_entities')
          .select('id')
          .where('entity_id', '=', entity)
          .where('is_active', '=', true)
          .executeTakeFirst()
        if (row) {
          result = true
        } else if (resolveRegisteredEntityTableName(this.em, entity) !== null) {
          // A non-registry id whose entity segment collides with an ORM class name (e.g.
          // `user:todo` vs the example module's `Todo`) resolves to a table but is NOT an
          // ORM-backed system entity, so it is not short-circuited above. Stray
          // `custom_entities_storage` rows for such an id must not hijack reads either.
          result = false
        } else {
          // Read/write symmetry. Records written through the entities data engine
          // (`de.createCustomEntityRecord`) always land in `custom_entities_storage`,
          // even for module-declared custom entities whose id is also a frozen system
          // id — those are NEVER registered in `custom_entities` (install treats a
          // system id as non-registrable). Without this fallback the query routes to
          // the empty ORM/index path and those records are write-only (created with
          // 200 but unreadable on the edit form).
          result = await this.hasCustomEntityStorageRows(entity)
        }
      }
    } catch {
      result = false
    }
    this.customEntityCache.set(entity, result)
    return result
  }

  private async hasCustomEntityStorageRows(entity: string): Promise<boolean> {
    try {
      const db = this.getDb() as any
      const row = await db
        .selectFrom('custom_entities_storage')
        .select(sql<number>`1`.as('one'))
        .where('entity_type', '=', entity)
        .limit(1)
        .executeTakeFirst()
      return !!row
    } catch (err) {
      if (replicaFallbackReason(err)) throw err
      return false
    }
  }

  /**
   * The entity's encrypted-field map, resolved whether or not OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
   * is on. `null` = unknown (service unreachable or failing); an empty set = encryption disabled.
   */
  private async resolveKnownEncryptedLikeFields(entity: string, tenantId: string | null): Promise<Set<string> | null> {
    try {
      const encryptionService = this.getEncryptionService()
      const readEncryptedFieldNames = encryptionService?.getEncryptedFieldNames?.bind(encryptionService)
      if (readEncryptedFieldNames) {
        const parentEntityId = resolveEntityTokenParentSource(entity)?.entityId
          ?? (entity === 'customers:customer_person_profile' || entity === 'customers:customer_company_profile'
            ? 'customers:customer_entity'
            : null)
        const cacheEntityKey = parentEntityId && parentEntityId !== entity
          ? `${entity}+${parentEntityId}`
          : entity
        return await resolveEncryptedLikeFieldSet(
          async () => {
            const ownNames = await readEncryptedFieldNames(
              entity as EntityId,
              tenantId,
              null,
              { ignoreRuntimeHealth: true },
            )
            if (!parentEntityId || parentEntityId === entity) return ownNames
            const parentNames = await readEncryptedFieldNames(
              parentEntityId as EntityId,
              tenantId,
              null,
              { ignoreRuntimeHealth: true },
            )
            return [...ownNames, ...parentNames]
          },
          cacheEntityKey,
          tenantId,
        )
      } else if (isTenantDataEncryptionEnabled()) {
        // Encryption is on but the service is unreachable (a swallowed DI failure looks
        // exactly like "no service"): treat the map as UNKNOWN and keep the token rewrite,
        // rather than guessing "plaintext" and running ILIKE against ciphertext.
        return null
      } else {
        // Encryption disabled: nothing is ciphertext at rest, exact ILIKE is always right.
        return new Set()
      }
    } catch (err) {
      if (this.isInTransaction()) {
        throw err
      }
      // The fallback is safe (the old rewrite-everything behavior), but taking it silently
      // would hide that the gate has stopped working.
      logger.warn('search: encrypted-field map unavailable; keeping the token rewrite for all columns', {
        entity,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }

  private async resolveCustomFieldSearchMeta(
    entityIds: string[],
    tenantId: string | null,
    organizationScope: { ids: string[]; includeNull: boolean } | null = null,
  ): Promise<{ encryptedKeys: Set<string> | null; multilineKeys: Set<string> }> {
    const encryptionEnabled = isTenantDataEncryptionEnabled()
    if (organizationScope && organizationScope.ids.length === 0 && !organizationScope.includeNull) {
      return { encryptedKeys: new Set(), multilineKeys: new Set() }
    }
    try {
      const defs = await this.resolveCustomFieldDefs(entityIds, tenantId)
      return resolveCustomFieldSearchMetaFromDefinitions(defs, {
        tenantId,
        organizationScope,
        encryptionEnabled,
      })
    } catch (err) {
      if (this.isInTransaction()) {
        throw err
      }
      logger.warn('search: custom-field definitions unavailable; short custom-field search terms match nothing', {
        entity: entityIds,
        error: err instanceof Error ? err.message : String(err),
      })
      return {
        encryptedKeys: encryptionEnabled ? null : new Set(),
        multilineKeys: new Set(),
      }
    }
  }

  /**
   * Bare keys of the custom fields stored encrypted on these entities. An empty set when
   * encryption is off; `null` when the definitions cannot be read.
   */
  private async resolveEncryptedCustomFieldKeys(
    entityIds: string[],
    tenantId: string | null,
    organizationScope: { ids: string[]; includeNull: boolean } | null = null,
  ): Promise<Set<string> | null> {
    if (!isTenantDataEncryptionEnabled()) return new Set()
    const meta = await this.resolveCustomFieldSearchMeta(entityIds, tenantId, organizationScope)
    return meta.encryptedKeys
  }

  private applySearchTokens(
    q: AnyBuilder,
    opts: {
      entity: string
      field: string
      hashes: string[]
      tokens?: readonly string[]
      recordIdColumn: string
      recordIdIsUuid?: boolean
      tenantId?: string | null
      organizationScope?: { ids: string[]; includeNull: boolean } | null
      mintAlias: () => string
      compactContext?: CompactSearchTokenReadContext | null
    }
  ): { applied: boolean; builder: AnyBuilder } {
    if (!opts.hashes.length && !(opts.tokens?.length)) {
      this.logSearchDebug('search:skip-no-hashes', {
        entity: opts.entity, field: opts.field,
        tenantId: opts.tenantId ?? null, organizationScope: opts.organizationScope,
      })
      return { applied: false, builder: q }
    }
    this.logSearchDebug('search:apply-search-tokens', {
      entity: opts.entity, field: opts.field, tokenCount: opts.hashes.length,
      tenantId: opts.tenantId ?? null, organizationScope: opts.organizationScope,
    })

    return {
      applied: true,
      builder: q.where((expressionBuilder: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) =>
        this.buildSearchTokensPredicate(expressionBuilder, opts)),
    }
  }

  /** SQL fragment for `cf:<key>` (or legacy bare key) as JSON across a single alias. */
  private jsonbSqlAlias(alias: string, key: string, prefixedOnly = false): RawBuilder<unknown> {
    if (!prefixedOnly && key.startsWith('cf:')) {
      const bare = key.slice(3)
      return sql`coalesce(${sql.ref(alias + '.doc')} -> ${key}, ${sql.ref(alias + '.doc')} -> ${bare})`
    }
    return sql`${sql.ref(alias + '.doc')} -> ${key}`
  }

  /** SQL fragment for `cf:<key>` (or legacy bare key) as text across a single alias. */
  private cfTextExprAlias(alias: string, key: string, prefixedOnly = false): RawBuilder<string | null> {
    if (!prefixedOnly && key.startsWith('cf:')) {
      const bare = key.slice(3)
      return sql<string | null>`coalesce((${sql.ref(alias + '.doc')} ->> ${key}), (${sql.ref(alias + '.doc')} ->> ${bare}))`
    }
    return sql<string | null>`(${sql.ref(alias + '.doc')} ->> ${key})`
  }

  private readsPrefixedOnly(source: IndexDocSource, key: string): boolean {
    return source.authorizedCustomFields !== undefined || Boolean(source.nativeFields?.has(key.replace(/^cf:/, '')))
  }

  private customFieldSourcesForKey(key: string, sources: IndexDocSource[]): IndexDocSource[] {
    if (!key.startsWith('cf:')) return sources
    return sources.filter((source) => !source.authorizedCustomFields || source.authorizedCustomFields.includes(key.slice(3)))
  }

  private buildCfJsonExprSql(key: string, sources: IndexDocSource[]): RawBuilder<unknown> | null {
    const parts = this.customFieldSourcesForKey(key, sources)
      .map((source) => this.jsonbSqlAlias(source.alias, key, this.readsPrefixedOnly(source, key)))
    if (parts.length === 0) return null
    if (parts.length === 1) return parts[0]
    return sql`coalesce(${sql.join(parts, sql`, `)})`
  }

  private buildCfTextExprSql(key: string, sources: IndexDocSource[]): RawBuilder<string | null> | null {
    const parts = this.customFieldSourcesForKey(key, sources)
      .map((source) => this.cfTextExprAlias(source.alias, key, this.readsPrefixedOnly(source, key)))
    if (parts.length === 0) return null
    if (parts.length === 1) return parts[0]
    return sql<string | null>`coalesce(${sql.join(parts, sql`, `)})`
  }

  /**
   * Build a custom-field predicate as a standalone expression.
   *
   * Returning an expression rather than mutating a builder is what lets OR-grouped
   * cf leaves be combined with the base-column ones inside a single `WHERE`
   * (#5039). `null` means "no predicate" — no index source or an unsupported operator —
   * and callers must treat that as the leaf being absent. A search term too short to
   * tokenize is not "absent": it compiles to an ILIKE on a known-plaintext field's doc
   * value, else to `false` (#11748).
   */
  private buildCfFilterExpression(
    eb: any,
    key: string,
    op: FilterOp,
    value: unknown,
    sources: IndexDocSource[],
    search?: SearchRuntime
  ): any | null {
    if (!sources.length) return null
    const usableSources = this.customFieldSourcesForKey(key, sources)
    if (!usableSources.length) return sql<boolean>`false`
    if ((op === 'like' || op === 'ilike') && search?.enabled && typeof value === 'string' && !isPlaintextCfPolicyBypass(search, key)) {
      const tokens = tokenizeQueryForField(String(value), search.config, { isLongText: isLongTextRuntimeField(search, key) })
      const hashes = tokens.hashes
      if (!hashes.length) {
        this.logSearchDebug('search:cf-skip-empty-hashes', {
          entity: usableSources.map((src) => src.entityId), field: key, value,
        })
        // A term too short to tokenize cannot match through the token index. A custom field known
        // to be plaintext falls through to the ILIKE on its doc value below; any other one matches
        // nothing rather than drop the leaf and return every row (#11748).
        if (!isKnownPlaintextCustomField(search, key)) return sql<boolean>`false`
      } else {
        const expression = this.buildMultiSourceSearchExists(eb, usableSources, key, hashes, search, tokens.tokens)
        this.logSearchDebug('search:cf-filter-across', {
          entity: usableSources.map((src) => src.entityId),
          field: key, tokens: tokens.tokens, hashes, applied: expression !== null,
          tenantId: search.tenantId ?? null, organizationScope: search.organizationScope,
        })
        return expression
      }
    }

    if (op === 'not_ilike') {
      let predicate = sql<boolean>`false`
      for (const source of [...usableSources].reverse()) {
        const sourceValue = bindNotIlikeValueSource(value, {
          entity: String(source.entityId), field: key,
          recordIdColumn: source.recordIdColumn,
          recordIdIsUuid: this.resolveRecordIdIsUuid(source.recordIdColumn, search),
          organizationIdColumn: `${source.alias}.organization_id`,
        })
        predicate = sql<boolean>`case when ${this.cfTextExprAlias(source.alias, key, this.readsPrefixedOnly(source, key))} is not null
          then ${buildNotIlikeJsonPredicate(this.jsonbSqlAlias(source.alias, key, this.readsPrefixedOnly(source, key)), sourceValue)}
          else ${predicate} end`
      }
      return predicate
    }

    const textExpr = this.buildCfTextExprSql(key, usableSources)
    const jsonExpr = this.buildCfJsonExprSql(key, usableSources)
    if (!textExpr || !jsonExpr) return null

    const arrContains = (val: unknown) => sql<boolean>`${jsonExpr} @> ${JSON.stringify([val])}::jsonb`

    switch (op) {
      case 'eq':
        // An unset custom field has no array element to contain, so the
        // arrContains branch cannot match it — compare the text value only.
        return value === null
          ? sql<boolean>`${textExpr} is null`
          : eb.or([
              sql<boolean>`${textExpr} = ${value}`,
              arrContains(value),
            ])
      case 'ne':
        return value === null
          ? sql<boolean>`${textExpr} is not null`
          : sql<boolean>`not (${textExpr} = ${value} or ${arrContains(value)})`
      case 'in': {
        const values = this.toArray(value)
        if (!values.length) return sql<boolean>`false`
        return eb.or(
          values.flatMap((val) => [
            sql<boolean>`${textExpr} = ${val}`,
            arrContains(val),
          ])
        )
      }
      case 'noverlap':
        return sql<boolean>`false`
      case 'overlap': {
        const values = normalizeOverlapValues(value)
        if (!values.length) return sql<boolean>`false`
        return eb.or(
          values.flatMap((val) => [
            sql<boolean>`${textExpr} = ${val}`,
            arrContains(val),
          ])
        )
      }
      case 'nin': {
        const values = this.toArray(value)
        if (!values.length) return sql<boolean>`${textExpr} is not null`
        // A null in the list adds nothing beyond "the field is set" (#10168), the same as
        // the in-memory matcher; left in, it turns the whole predicate NULL and drops every row.
        const nonNullValues = values.filter((val) => val != null)
        if (!nonNullValues.length) return sql<boolean>`${textExpr} is not null`
        const matches = nonNullValues.map((val) => sql<boolean>`${textExpr} = ${val} or ${arrContains(val)}`)
        return sql<boolean>`not (${sql.join(matches, sql` or `)})`
      }
      case 'like':
        return sql<boolean>`${textExpr} like ${value}`
      case 'ilike':
        return sql<boolean>`${textExpr} ilike ${value}`
      case 'exists':
        return value
          ? sql<boolean>`${textExpr} is not null`
          : sql<boolean>`${textExpr} is null`
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const operator = sql.raw(op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=')
        return sql<boolean>`${textExpr} ${operator} ${value}`
      }
      default:
        return null
    }
  }

  /**
   * Whether `buildCfFilterExpression` will produce a predicate for this leaf.
   *
   * Decidable without an ExpressionBuilder, which lets callers skip the `.where()`
   * entirely (rather than emitting a tautology) and lets the OR-group builder drop
   * leaves before it has to decide whether a disjunct survives.
   */
  private cfFilterHasPredicate(
    op: FilterOp,
    value: unknown,
    sources: IndexDocSource[],
    search?: SearchRuntime,
  ): boolean {
    if (!sources.length) return false
    if ((op === 'like' || op === 'ilike') && search?.enabled && typeof value === 'string') return true
    return CF_FILTER_SUPPORTED_OPS.has(op)
  }

  private applyCfFilterAcrossSources(
    builder: AnyBuilder,
    key: string,
    op: FilterOp,
    value: unknown,
    sources: IndexDocSource[],
    search?: SearchRuntime
  ): AnyBuilder {
    if (!this.cfFilterHasPredicate(op, value, sources, search)) return builder
    return builder.where((eb: any) => this.buildCfFilterExpression(eb, key, op, value, sources, search))
  }

  /** Build a search-token predicate across multiple sources (OR-joined). */
  private buildMultiSourceSearchExists(
    eb: any,
    sources: IndexDocSource[],
    key: string,
    hashes: string[],
    search: SearchRuntime,
    tokens?: readonly string[],
  ): any | null {
    if (!sources.length || !hashes.length) return null
    return eb.or(
      sources.map((source) =>
        this.buildSearchTokensPredicate(eb, {
          entity: String(source.entityId),
          field: key,
          hashes,
          tokens,
          recordIdColumn: `${source.alias}.entity_id`,
          recordIdIsUuid: false,
          tenantId: search.tenantId ?? null,
          organizationScope: search.organizationScope ?? null,
          mintAlias: search.mintAlias,
          compactContext: search.compactContext,
        })
      )
    )
  }

  /** Build an uncorrelated search-token `IN (SELECT entity_id ...)` predicate (compact v2 or legacy v1). */
  private buildSearchTokensPredicate(
    eb: ExpressionBuilder<Record<string, Record<string, unknown>>, string>,
    opts: {
      entity: string
      field: string
      hashes: string[]
      tokens?: readonly string[]
      recordIdColumn: string
      recordIdIsUuid?: boolean
      tenantId?: string | null
      organizationScope?: { ids: string[]; includeNull: boolean } | null
      mintAlias: () => string
      compactContext?: CompactSearchTokenReadContext | null
    }
  ): RawBuilder<boolean> {
    const sub = this.buildSearchTokensSub(eb, opts)
    if (sub === null) return sql<boolean>`false`
    const isUuid = opts.compactContext?.storageMode === 'compact_v2' && opts.recordIdIsUuid === true
    return isUuid
      ? sql<boolean>`${sql.ref(opts.recordIdColumn)} in ${sub}`
      : sql<boolean>`${sql.ref(opts.recordIdColumn)}::text in ${sub}`
  }

  /** Build a hoisted multi-field search-token `IN (SELECT entity_id ...)` predicate when supported by the active provider. */
  private buildMultiFieldSearchTokensPredicate(
    eb: ExpressionBuilder<Record<string, Record<string, unknown>>, string>,
    opts: {
      entity: string
      fields: readonly string[]
      hashes: string[]
      tokens?: readonly string[]
      recordIdColumn: string
      recordIdIsUuid?: boolean
      tenantId?: string | null
      organizationScope?: { ids: string[]; includeNull: boolean } | null
      mintAlias: () => string
      compactContext?: CompactSearchTokenReadContext | null
    },
  ): RawBuilder<boolean> | null {
    const built = buildMultiFieldSearchTokensSubquery({
      eb,
      alias: opts.mintAlias(),
      entity: opts.entity,
      fields: opts.fields,
      legacyHashes: opts.hashes,
      tokens: opts.tokens,
      recordIdIsUuid: opts.recordIdIsUuid,
      tenantId: opts.tenantId,
      organizationScope: opts.organizationScope,
      compactContext: opts.compactContext,
      applyOrganizationScope: (sub, column, scope) => this.applyOrganizationScope(sub, column, scope),
    })
    if (built === null) return null
    if (built.kind === 'never') return sql<boolean>`false`
    return built.recordIdIsUuid
      ? sql<boolean>`${sql.ref(opts.recordIdColumn)} in ${built.subquery}`
      : sql<boolean>`${sql.ref(opts.recordIdColumn)}::text in ${built.subquery}`
  }

  /** Construct an uncorrelated search-token `SELECT entity_id` subquery using the given ExpressionBuilder. */
  private buildSearchTokensSub(
    eb: ExpressionBuilder<Record<string, Record<string, unknown>>, string>,
    opts: {
      entity: string
      field: string
      hashes: string[]
      tokens?: readonly string[]
      recordIdColumn?: string
      recordIdIsUuid?: boolean
      tenantId?: string | null
      organizationScope?: { ids: string[]; includeNull: boolean } | null
      mintAlias: () => string
      compactContext?: CompactSearchTokenReadContext | null
    }
  ) {
    const built = buildSearchTokensSubquery({
      eb,
      alias: opts.mintAlias(),
      entity: opts.entity,
      field: opts.field,
      legacyHashes: opts.hashes,
      tokens: opts.tokens,
      recordIdIsUuid: opts.recordIdIsUuid,
      tenantId: opts.tenantId,
      organizationScope: opts.organizationScope,
      compactContext: opts.compactContext,
      applyOrganizationScope: (sub, column, scope) => this.applyOrganizationScope(sub, column, scope),
    })
    return built.kind === 'subquery' ? built.subquery : null
  }

  private applyCfFilterFromAlias(
    q: AnyBuilder,
    alias: string,
    entityType: string,
    key: string,
    op: FilterOp,
    value: unknown,
    search?: SearchRuntime,
    authorizedCustomFields?: readonly string[],
  ): AnyBuilder {
    if (authorizedCustomFields && !authorizedCustomFields.includes(key.slice(3))) return q.where(sql<boolean>`false`)
    const textExpr = this.cfTextExprAlias(alias, key, authorizedCustomFields !== undefined)
    const arrExpr = this.jsonbSqlAlias(alias, key, authorizedCustomFields !== undefined)
    const arrContains = (val: unknown) => sql<boolean>`${arrExpr} @> ${JSON.stringify([val])}::jsonb`

    if ((op === 'like' || op === 'ilike') && search?.enabled && typeof value === 'string' && !isPlaintextCfPolicyBypass(search, key)) {
      const tokens = tokenizeQueryForField(String(value), search.config, { isLongText: isLongTextRuntimeField(search, key) })
      const hashes = tokens.hashes
      if (hashes.length) {
        const applied = q.where((expressionBuilder: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) => this.buildSearchTokensPredicate(expressionBuilder, {
          entity: entityType, field: key, hashes, tokens: tokens.tokens,
          recordIdColumn: `${alias}.entity_id`,
          recordIdIsUuid: false,
          tenantId: search.tenantId ?? null,
          organizationScope: search.organizationScope ?? null,
          mintAlias: search.mintAlias,
          compactContext: search.compactContext,
        }))
        this.logSearchDebug('search:cf-filter', {
          entity: entityType, field: key, tokens: tokens.tokens, hashes, applied: true,
          tenantId: search.tenantId ?? null, organizationScope: search.organizationScope,
        })
        return applied
      }
      this.logSearchDebug('search:cf-skip-empty-hashes', { entity: entityType, field: key, value })
      if (!isKnownPlaintextCustomField(search, key)) return q.where(sql<boolean>`false`)
    }
    switch (op) {
      case 'eq':
        // An unset custom field has no array element to contain, so the
        // arrContains branch cannot match it — compare the text value only.
        return value === null
          ? q.where(sql<boolean>`${textExpr} is null`)
          : q.where((eb: any) => eb.or([
              sql<boolean>`${textExpr} = ${value}`,
              arrContains(value),
            ]))
      case 'ne':
        // Same membership test as buildCfFilterExpression: a multi-value field holding the
        // value is excluded, not compared as its serialized array text (#10168).
        return value === null
          ? q.where(sql<boolean>`${textExpr} is not null`)
          : q.where(sql<boolean>`not (${textExpr} = ${value} or ${arrContains(value)})`)
      case 'in': {
        const vals = this.toArray(value)
        if (!vals.length) return q.where(sql<boolean>`false`)
        return q.where((eb: any) => eb.or(
          vals.flatMap((val) => [
            sql<boolean>`${textExpr} = ${val}`,
            arrContains(val),
          ])
        ))
      }
      case 'noverlap':
        return q.where(sql<boolean>`false`)
      case 'overlap': {
        const vals = normalizeOverlapValues(value)
        if (!vals.length) return q.where(sql<boolean>`false`)
        return q.where((eb: any) => eb.or(
          vals.flatMap((val) => [
            sql<boolean>`${textExpr} = ${val}`,
            arrContains(val),
          ])
        ))
      }
      case 'nin': {
        // Empty list: `not in ()` is invalid SQL (#7637); exclude nothing, mirroring applyColumnFilter.
        const vals = this.toArray(value)
        if (vals.length === 0) return q.where(sql<boolean>`true`)
        // A null in the list adds nothing beyond "the field is set" (#10168); see buildCfFilterExpression.
        const nonNullVals = vals.filter((v) => v != null)
        if (nonNullVals.length === 0) return q.where(sql<boolean>`${textExpr} is not null`)
        // Scalar-or-array membership, as in buildCfFilterExpression: `not in` on the text
        // value would compare a multi-value field's serialized array and let it through.
        const matches = nonNullVals.map((v) => sql<boolean>`${textExpr} = ${v} or ${arrContains(v)}`)
        return q.where(sql<boolean>`not (${sql.join(matches, sql` or `)})`)
      }
      case 'like':
        return q.where(sql<boolean>`${textExpr} like ${value}`)
      case 'ilike':
        return q.where(sql<boolean>`${textExpr} ilike ${value}`)
      case 'not_ilike':
        return q.where(buildNotIlikeJsonPredicate(this.jsonbSqlAlias(alias, key, authorizedCustomFields !== undefined), value))
      case 'exists':
        return value
          ? q.where(sql<boolean>`${textExpr} is not null`)
          : q.where(sql<boolean>`${textExpr} is null`)
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const operator = sql.raw(op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=')
        return q.where(sql<boolean>`${textExpr} ${operator} ${value}`)
      }
      default:
        return q
    }
  }

  private applyIndexDocFilterFromAlias(
    q: AnyBuilder,
    alias: string,
    entityType: string,
    key: string,
    op: FilterOp,
    value: unknown,
    recordIdColumn: string,
    search?: SearchRuntime,
  ): AnyBuilder {
    const textExpr = sql<string | null>`(${sql.ref(alias + '.doc')} ->> ${key})`
    if ((op === 'like' || op === 'ilike') && search?.enabled && typeof value === 'string' && !isPlaintextBasePolicyBypass(search, key)) {
      const tokens = tokenizeQueryForField(String(value), search.config, { isLongText: isLongTextRuntimeField(search, key) })
      const hashes = tokens.hashes
      if (hashes.length) {
        const applied = q.where((expressionBuilder: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) => this.buildSearchTokensPredicate(expressionBuilder, {
          entity: entityType, field: key, hashes, tokens: tokens.tokens, recordIdColumn,
          recordIdIsUuid: this.resolveRecordIdIsUuid(recordIdColumn, search),
          tenantId: search.tenantId ?? null,
          organizationScope: search.organizationScope ?? null,
          mintAlias: search.mintAlias,
          compactContext: search.compactContext,
        }))
        this.logSearchDebug('search:index-doc-filter', {
          entity: entityType, field: key, tokens: tokens.tokens, hashes, applied: true,
          tenantId: search.tenantId ?? null, organizationScope: search.organizationScope,
        })
        return applied
      }
      this.logSearchDebug('search:index-doc-skip-empty-hashes', { entity: entityType, field: key, value })
      return isKnownEncryptedSearchField(search, key) ? q.where(sql<boolean>`false`) : q
    }
    switch (op) {
      case 'eq':
        return value === null
          ? q.where(sql<boolean>`${textExpr} is null`)
          : q.where(sql<boolean>`${textExpr} = ${value}`)
      case 'ne':
        return value === null
          ? q.where(sql<boolean>`${textExpr} is not null`)
          : q.where(sql<boolean>`${textExpr} <> ${value}`)
      case 'in': {
        // Empty list: `in ()` is invalid SQL (#7637); never-match, mirroring applyColumnFilter (#7502).
        const vals = this.toArray(value)
        if (vals.length === 0) return q.where(sql<boolean>`false`)
        return q.where(sql<boolean>`${textExpr} in (${sql.join(vals.map((v) => sql`${v}`), sql`, `)})`)
      }
      case 'overlap':
        return q.where(buildJsonbOverlapPredicate(`${alias}.doc`, key, value))
      case 'noverlap':
        return q.where(buildJsonbNoOverlapPredicate(`${alias}.doc`, key, value))
      case 'nin': {
        const vals = this.toArray(value)
        if (vals.length === 0) return q.where(sql<boolean>`true`)
        return q.where(sql<boolean>`${textExpr} not in (${sql.join(vals.map((v) => sql`${v}`), sql`, `)})`)
      }
      case 'like':
        return q.where(sql<boolean>`${textExpr} like ${value}`)
      case 'ilike':
        return q.where(sql<boolean>`${textExpr} ilike ${value}`)
      case 'not_ilike':
        return q.where(buildNotIlikeJsonPredicate(this.jsonbSqlAlias(alias, key), value))
      case 'exists':
        return value
          ? q.where(sql<boolean>`${textExpr} is not null`)
          : q.where(sql<boolean>`${textExpr} is null`)
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const operator = sql.raw(op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=')
        return q.where(sql<boolean>`${textExpr} ${operator} ${value}`)
      }
      default:
        return q
    }
  }

  private static sameStringList(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false
    }
    return true
  }

  /**
   * When every disjunct in an `$or` group is a homogeneous single-base-column search-token
   * filter with identical normalized tokens and narrowing shape, hoist a single top-level
   * multi-field `b.id IN (...)` semi-join prefilter so PostgreSQL narrows via the primary key
   * before evaluating `NORMALIZE(NFKD)+...` containment predicates. Returns `null` to fall back
   * cleanly to per-branch compilation whenever any guard rail fails.
   */
  private tryApplyHoistedOrSearchTokens(
    q: AnyBuilder,
    applicableGroups: ReadonlyArray<{ predicate?: RawBuilder<boolean>; base: BaseFilter[]; cf: BaseFilter[] }>,
    resolveBaseColumn: (field: string) => string | null,
    qualify: (col: string) => string,
    entity: EntityId,
    searchRuntime: SearchRuntime,
  ): AnyBuilder | null {
    if (applicableGroups.length < 2) return null
    if (!searchRuntime?.enabled) return null
    if (!supportsMultiFieldSearchTokenSubquery()) return null

    const sources: SearchTokenSource[] = (searchRuntime.searchSources && searchRuntime.searchSources.length
      ? searchRuntime.searchSources
      : [{ entity: String(entity), recordIdColumn: 'b.id' }]
    ).filter((src) => src.recordIdColumn && src.entity)
    if (!sources.length) return null

    const branches: Array<{ fieldName: string; baseField: string; narrowing: string[] }> = []
    let sharedTokens: { tokens: string[]; hashes: string[] } | null = null
    let sharedNarrowing: string[] | null = null

    for (const group of applicableGroups) {
      if (group.predicate || group.cf.length > 0 || group.base.length !== 1) return null
      const filter = group.base[0]
      if (!filter) return null
      if (filter.op !== 'like' && filter.op !== 'ilike') return null
      if (typeof filter.value !== 'string') return null

      const fieldName = String(filter.field)
      if (fieldName === 'search_text') return null
      const baseField = resolveBaseColumn(fieldName)
      if (!baseField) return null
      if (isPlaintextBasePolicyBypass(searchRuntime, baseField)) return null
      if (searchRuntime.encryptedFields != null && !isEncryptedLikeField(searchRuntime.encryptedFields, fieldName)) {
        return null
      }

      const tokens = tokenizeQueryForField(String(filter.value), searchRuntime.config, {
        isLongText: isLongTextRuntimeField(searchRuntime, baseField),
      })
      if (!tokens.hashes.length) return null

      const narrowing = this.resolvePlaintextNarrowingPatterns(filter.value, searchRuntime, fieldName)
      if (!sharedTokens) {
        sharedTokens = tokens
        sharedNarrowing = narrowing
      } else if (
        !HybridQueryEngine.sameStringList(tokens.tokens, sharedTokens.tokens) ||
        !HybridQueryEngine.sameStringList(tokens.hashes, sharedTokens.hashes) ||
        !HybridQueryEngine.sameStringList(narrowing, sharedNarrowing!)
      ) {
        return null
      }

      branches.push({ fieldName, baseField, narrowing })
    }

    if (!sharedTokens || !branches.length) return null
    const allFieldNames = Array.from(new Set(branches.map((branch) => branch.fieldName)))
    if (!allFieldNames.length) return null

    let providerUnsupported = false
    let next = q.where((eb: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) => {
      const predicates: RawBuilder<boolean>[] = []
      for (const src of sources) {
        const predicate = this.buildMultiFieldSearchTokensPredicate(eb, {
          entity: src.entity,
          fields: allFieldNames,
          hashes: sharedTokens.hashes,
          tokens: sharedTokens.tokens,
          recordIdColumn: src.recordIdColumn,
          recordIdIsUuid: this.resolveRecordIdIsUuid(src.recordIdColumn, searchRuntime),
          tenantId: searchRuntime.tenantId ?? null,
          organizationScope: searchRuntime.organizationScope ?? null,
          mintAlias: searchRuntime.mintAlias,
          compactContext: searchRuntime.compactContext,
        })
        if (predicate === null) {
          providerUnsupported = true
          return sql<boolean>`true`
        }
        predicates.push(predicate)
      }
      return predicates.length === 1 ? predicates[0] : eb.or(predicates)
    })
    if (providerUnsupported) return null

    if (sharedNarrowing && sharedNarrowing.length > 0) {
      const uniqueBaseFields = Array.from(new Set(branches.map((branch) => branch.baseField)))
      next = next.where((eb: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) => {
        const predicates = uniqueBaseFields.map((baseField) =>
          buildTokenContainmentPredicate(qualify(baseField), sharedNarrowing!),
        )
        return predicates.length === 1 ? predicates[0] : eb.or(predicates)
      })
    }

    return next
  }

  /**
   * Build a single OR-group base filter expression as a Kysely predicate
   * (no side effects on the outer builder).
   */
  private buildBaseFilterExpression(
    eb: any,
    filter: BaseFilter,
    resolveBaseColumn: (field: string) => string | null,
    qualify: (col: string) => string,
    entity: EntityId,
    searchRuntime: SearchRuntime,
  ): any {
    if (filter.op === 'accent_search') {
      const payload = filter.value as AccentSearchPredicate
      return buildAccentSearchPredicate(payload.columns, payload.term, 'b')
    }
    const fieldName = String(filter.field)
    const baseField = resolveBaseColumn(fieldName)
    if (!baseField) {
      // Doc-based filter via `ei` alias — returned as EXISTS where possible
      return this.buildIndexDocFilterExpression(eb, 'ei', entity, fieldName, filter.op, filter.value, 'b.id', searchRuntime)
    }
    if (
      isSearchFilterOp(filter.op) &&
      isPlaintextBasePolicyBypass(searchRuntime, baseField)
    ) {
      return this.buildColumnFilterExpression(eb, qualify(baseField), filter.op, filter.value)
    }
    // For like/ilike with active search-tokens, route through an uncorrelated hashed-token IN subquery
    // so encrypted-at-rest columns can still be searched. Plaintext base columns keep exact
    // SQL ILIKE -- see SearchRuntime.encryptedFields.
    if (
      (filter.op === 'like' || filter.op === 'ilike') &&
      searchRuntime?.enabled &&
      typeof filter.value === 'string' &&
      (searchRuntime.encryptedFields == null || isEncryptedLikeField(searchRuntime.encryptedFields, fieldName))
    ) {
      const tokens = tokenizeQueryForField(String(filter.value), searchRuntime.config, { isLongText: isLongTextRuntimeField(searchRuntime, baseField) })
      const narrowing = this.resolvePlaintextNarrowingPatterns(filter.value, searchRuntime, fieldName)
      if (tokens.hashes.length) {
        const sources: SearchTokenSource[] = (searchRuntime.searchSources && searchRuntime.searchSources.length
          ? searchRuntime.searchSources
          : [{ entity: String(entity), recordIdColumn: 'b.id' }]
        ).filter((src) => src.recordIdColumn && src.entity)
        if (sources.length) {
          const tokenMatch = eb.or(
            sources.map((src) =>
              this.buildSearchTokensPredicate(eb, {
                entity: src.entity,
                field: fieldName,
                hashes: tokens.hashes,
                tokens: tokens.tokens,
                recordIdColumn: src.recordIdColumn,
                recordIdIsUuid: this.resolveRecordIdIsUuid(src.recordIdColumn, searchRuntime),
                tenantId: searchRuntime.tenantId ?? null,
                organizationScope: searchRuntime.organizationScope ?? null,
                mintAlias: searchRuntime.mintAlias,
                compactContext: searchRuntime.compactContext,
              }),
            ),
          )
          // Narrow THIS leaf only, so an OR-across-fields search stays
          // (tokens(f1) AND contains(f1)) OR (tokens(f2) AND contains(f2)).
          return narrowing.length
            ? eb.and([tokenMatch, buildTokenContainmentPredicate(qualify(baseField), narrowing)])
            : tokenMatch
        }
      }
      // A column KNOWN to be plaintext answers a term the token path could not serve with the
      // containment alone, instead of a `true` that widens the whole disjunction (#5803).
      if (narrowing.length) return buildTokenContainmentPredicate(qualify(baseField), narrowing)
      // Tokenizer produced no hashes (e.g. value too short) or no source is usable. For a
      // column KNOWN to be encrypted, `false` is the honest answer for an OR leaf -- `true`
      // would widen the whole disjunction to match everything, on exactly the columns ILIKE
      // cannot serve. Every other case (gate off, custom-entity runtime, resolution failure)
      // keeps the legacy predicate-skipping `true`.
      return isKnownEncryptedSearchField(searchRuntime, fieldName)
        ? sql<boolean>`false`
        : sql<boolean>`true`
    }
    // Reaching here with a resolved encryption map means this is a PLAINTEXT column the gate above
    // deliberately kept off the token path. Apply the declared containment per word so the token
    // path's word-order-independent matching survives the reroute (#5803 / TC-RESO-009).
    if (
      (filter.op === 'like' || filter.op === 'ilike') &&
      typeof filter.value === 'string' &&
      searchRuntime?.enabled &&
      searchRuntime.encryptedFields != null
    ) {
      const patterns = buildContainmentPatterns(filter.value)
      if (patterns.length > 1) {
        return eb.and(patterns.map((pattern) => eb(qualify(baseField), filter.op, pattern)))
      }
    }
    return this.buildColumnFilterExpression(eb, qualify(baseField), filter.op, filter.value)
  }

  private buildColumnFilterExpression(
    eb: any,
    column: string,
    op: FilterOp,
    value: unknown,
  ): any {
    switch (op) {
      case 'eq': return value === null ? eb(column, 'is', null) : eb(column, '=', value)
      case 'ne': return value === null ? eb(column, 'is not', null) : eb(column, '!=', value)
      case 'gt': return eb(column, '>', value)
      case 'gte': return eb(column, '>=', value)
      case 'lt': return eb(column, '<', value)
      case 'lte': return eb(column, '<=', value)
      case 'in':
      case 'nin': {
        const { values, operator, constant } = normalizeMembership(op, value === undefined ? [] : value)
        if (constant !== undefined) return constant ? sql<boolean>`true` : sql<boolean>`false`
        return buildArrayBoundListPredicate(column, op, values) ?? eb(column, operator, values)
      }
      case 'like': return eb(column, 'like', value)
      case 'ilike': return eb(column, 'ilike', value)
      case 'not_ilike': return buildNotIlikePredicate(column, value)
      case 'exists': return eb(column, value ? 'is not' : 'is', null)
      case 'overlap': return buildArrayColumnOverlapPredicate(column, value)
      case 'noverlap': return buildArrayColumnNoOverlapPredicate(column, value)
      default: return sql<boolean>`true`
    }
  }

  private buildIndexDocFilterExpression(
    eb: any,
    alias: string,
    _entity: EntityId,
    key: string,
    op: FilterOp,
    value: unknown,
    _recordIdColumn: string,
    _search?: SearchRuntime,
  ): any {
    const textExpr = sql<string | null>`(${sql.ref(alias + '.doc')} ->> ${key})`
    switch (op) {
      case 'eq': return value === null ? sql<boolean>`${textExpr} is null` : sql<boolean>`${textExpr} = ${value}`
      case 'ne': return value === null ? sql<boolean>`${textExpr} is not null` : sql<boolean>`${textExpr} <> ${value}`
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const operator = sql.raw(op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=')
        return sql<boolean>`${textExpr} ${operator} ${value}`
      }
      case 'like': return sql<boolean>`${textExpr} like ${value}`
      case 'ilike': return sql<boolean>`${textExpr} ilike ${value}`
      case 'not_ilike': return buildNotIlikeJsonPredicate(this.jsonbSqlAlias(alias, key), value)
      case 'in': {
        // Empty list: `in ()` is invalid SQL (#7637); never-match, mirroring buildColumnFilterExpression.
        const vals = this.toArray(value)
        if (vals.length === 0) return sql<boolean>`false`
        return sql<boolean>`${textExpr} in (${sql.join(vals.map((v) => sql`${v}`), sql`, `)})`
      }
      case 'overlap':
        return buildJsonbOverlapPredicate(`${alias}.doc`, key, value)
      case 'noverlap':
        return buildJsonbNoOverlapPredicate(`${alias}.doc`, key, value)
      case 'nin': {
        const vals = this.toArray(value)
        if (vals.length === 0) return sql<boolean>`true`
        return sql<boolean>`${textExpr} not in (${sql.join(vals.map((v) => sql`${v}`), sql`, `)})`
      }
      case 'exists':
        return value ? sql<boolean>`${textExpr} is not null` : sql<boolean>`${textExpr} is null`
      default:
        return sql<boolean>`true`
    }
  }

  private async queryCustomEntity<T>(
    entity: string,
    opts: QueryOptions,
    rowsOnly: boolean,
    onSearchTokenMode?: (mode: SearchTokenStorageMode | undefined) => void,
  ): Promise<QueryResult<T> | ExportPage<T>> {
    const db = this.getDb() as any
    const alias = 'ce'

    const orgScope = this.resolveOrganizationScope(opts)
    if (!opts.tenantId) throw new Error('QueryEngine: tenantId is required')

    const authorizedCustomFields = opts.authorizedCustomFields ? opts.authorizedCustomFields[String(entity)] ?? [] : undefined
    const normalizedFilters = normalizeFilters(opts.filters)
    if (normalizedFilters.some((filter) => filter.op === 'accent_search')) {
      throw new TypeError('[internal] QueryEngine: $accentSearch is not supported on custom entity storage')
    }
    const rowAccess = await prepareQueryRowAccess(
      resolveAccessScopeQueryHook(this.accessScopeQueryHookResolver),
      String(entity),
      opts,
    )
    if (rowAccess?.rootDenied) return emptyQueryResult<T>(opts)
    const rootAccessPredicate = rowAccess?.rootPredicate(alias) ?? null
    const encryptionService = resolveDecryptEnabled(opts) ? this.getEncryptionService() : null
    const documentEncryptionService = encryptionService && typeof encryptionService.isEnabled === 'function'
      && canResolveServiceReadDeks(encryptionService as TenantKeyService)
      ? encryptionService as TenantDataEncryptionService
      : null
    const definitions = encryptionService ? await this.resolveCustomFieldDefs([entity], opts.tenantId, true) : []
    const resolveKinds = createCustomFieldKindMapResolver(buildCustomFieldKindIndex(definitions))
    const ceSearchMeta = resolveCustomFieldSearchMetaFromDefinitions(definitions, {
      tenantId: opts.tenantId,
      organizationScope: orgScope,
      encryptionEnabled: isTenantDataEncryptionEnabled(),
    })
    const encryptedKeys = ceSearchMeta.encryptedKeys
    const isProtected = (field: string) => encryptedKeys.has(field.replace(/^cf[:_]/, ''))
    const plaintextFilters = normalizedFilters.some((filter) => isProtected(filter.field))
    const plaintextSort = (opts.sort ?? []).some((sort) => isProtected(sort.field))
    const scanPlaintext = plaintextFilters || plaintextSort
    const deferredFilters = plaintextFilters ? normalizedFilters.filter((filter) => filter.orGroup || isProtected(filter.field)) : []
    const jsonComparisonAliases = new Map(Array.from(new Set(deferredFilters
      .filter((filter) => !isProtected(filter.field) && !filter.field.startsWith('cf:')
        && !this.resolveCustomEntityColumn(alias, filter.field) && (filter.op === 'overlap' || filter.op === 'noverlap'))
      .map((filter) => filter.field)), (field, index) => [field, `__om_ce_filter_${index}`]))
    const searchConfig = resolveSearchConfig()
    const searchEnabled = await this.searchAvailability().staticEnabled()
    const ceNotIlikeFields = normalizedFilters
      .filter((filter) => filter.op === 'not_ilike')
      .map((filter) => String(filter.field))
    let ceNotIlikeCompactContext: CompactSearchTokenReadContext | null | undefined
    let ceNotIlikeMultilineKeys: Set<string> | null = encryptionService
      ? ceSearchMeta.multilineKeys
      : null
    await prepareNotIlikeFilters(normalizedFilters, async (field) => {
      if ((field.startsWith('cf:') && opts.customFieldSources?.length) || opts.joins?.some((join) => field.startsWith(`${join.alias}.`))) {
        throw new TypeError('[internal] QueryEngine: custom-storage text negation requires one document source')
      }
      if (searchEnabled && ceNotIlikeCompactContext === undefined) {
        ceNotIlikeCompactContext = await prepareCompactSearchTokenReadContext({
          db,
          tenantId: opts.tenantId ?? null,
          entityTypes: [entity],
          fields: ceNotIlikeFields,
          keyDeps: { encryptionService: this.getEncryptionService() as WriteKeyService | null },
        })
        onSearchTokenMode?.(ceNotIlikeCompactContext?.storageMode)
      }
      let isLongTextField: boolean | undefined
      if (field.startsWith('cf:')) {
        if (ceNotIlikeMultilineKeys === null) {
          ceNotIlikeMultilineKeys = (await this.resolveCustomFieldSearchMeta([entity], opts.tenantId ?? null, orgScope)).multilineKeys
        }
        isLongTextField = ceNotIlikeMultilineKeys.has(field.slice(3))
      }
      return {
        entity, field, recordIdColumn: `${alias}.entity_id`, recordIdIsUuid: false,
        organizationIdColumn: `${alias}.organization_id`,
        tenantId: opts.tenantId ?? null, organizationScope: orgScope,
        searchEnabled, searchConfig, encryptedFields: null, mixedValues: true,
        isLongTextField,
        storageMode: ceNotIlikeCompactContext?.storageMode,
        entityTypeIds: ceNotIlikeCompactContext?.entityTypeIds,
        fieldIds: ceNotIlikeCompactContext?.fieldIds,
        readKeys: ceNotIlikeCompactContext?.readKeys,
      }
    })
    // Same gate as `query()` (#4723): without a like/ilike filter the probe's answer is never read.
    const hasSearchTokens = searchEnabled && hasSearchFilter(normalizedFilters)
      ? await this.searchAvailability().hasTokens(entity, opts.tenantId ?? null, orgScope)
      : false
    // `encryptedFields` is deliberately NOT resolved here: custom-entity rows live in the
    // `entity_indexes` doc store, whose fields the base-column encryption map does not describe,
    // so the ILIKE gate stays inert on this path and like/ilike keeps its previous semantics.
    const searchRuntime: SearchRuntime = {
      enabled: searchEnabled && hasSearchTokens,
      config: searchConfig,
      fieldPolicy: resolveEntitySearchFieldPolicy(String(entity), searchConfig),
      organizationScope: orgScope,
      tenantId: opts.tenantId ?? null,
      mintAlias: createSearchAliasMinter(),
      encryptedCustomFieldKeys: encryptionService ? encryptedKeys : isTenantDataEncryptionEnabled() ? null : new Set(),
      multilineCustomFieldKeys: ceNotIlikeMultilineKeys ?? undefined,
      baseIdIsUuid: false,
    }
    if (searchRuntime.enabled) {
      const ceSearchFilters = normalizedFilters.filter((filter) =>
        isSearchFilterOp(filter.op)
        && typeof filter.value === 'string'
        && !(plaintextFilters && isProtected(filter.field)),
      )
      if (
        ceNotIlikeMultilineKeys === null
        && ceSearchFilters.some((filter) => String(filter.field).startsWith('cf:'))
      ) {
        ceNotIlikeMultilineKeys = (await this.resolveCustomFieldSearchMeta([entity], opts.tenantId ?? null, orgScope)).multilineKeys
      }
      if (ceNotIlikeMultilineKeys) {
        searchRuntime.multilineCustomFieldKeys = ceNotIlikeMultilineKeys
      }
      const needsCeCompactContext = ceSearchFilters.some((filter) => {
        const fieldName = String(filter.field)
        if (fieldName.startsWith('cf:') && isPlaintextCfPolicyBypass(searchRuntime, fieldName)) return false
        if (!fieldName.startsWith('cf:') && isPlaintextBasePolicyBypass(searchRuntime, fieldName)) return false
        return tokenizeQueryForField(String(filter.value), searchConfig, {
          isLongText: isLongTextRuntimeField(searchRuntime, fieldName),
        }).tokens.length > 0
      })
      if (needsCeCompactContext) {
        searchRuntime.compactContext = await prepareCompactSearchTokenReadContext({
          db,
          entityTypes: [entity],
          fields: Array.from(new Set(ceSearchFilters.map((filter) => String(filter.field)))),
          tenantId: opts.tenantId ?? null,
          keyDeps: { encryptionService: this.getEncryptionService() as WriteKeyService | null },
        })
        onSearchTokenMode?.(searchRuntime.compactContext?.storageMode)
      }
    }

    const applyScope = (q: AnyBuilder): AnyBuilder => {
      let next = q
        .where(`${alias}.entity_type`, '=', entity)
        .where(`${alias}.tenant_id`, '=', opts.tenantId)
      if (orgScope) {
        next = this.applyOrganizationScope(next, `${alias}.organization_id`, orgScope)
      }
      if (!opts.withDeleted) next = next.where(`${alias}.deleted_at`, 'is', null)
      if (rootAccessPredicate) next = next.where(rootAccessPredicate)
      for (const filter of normalizedFilters.filter((entry) => !entry.orGroup)) {
        if (plaintextFilters && isProtected(filter.field)) continue
        if (filter.field.startsWith('cf:')) {
          next = this.applyCfFilterFromAlias(next, alias, entity, filter.field, filter.op, filter.value, searchRuntime, authorizedCustomFields)
          continue
        }
        const column = this.resolveCustomEntityColumn(alias, String(filter.field))
        if (column) {
          next = this.applyColumnFilter(next, column, filter, {
            ...searchRuntime, entity, field: String(filter.field), recordIdColumn: `${alias}.entity_id`,
          })
          continue
        }
        if (filter.op === 'not_ilike') {
          next = next.where(buildNotIlikeJsonPredicate(this.jsonbSqlAlias(alias, String(filter.field)), filter.value))
          continue
        }
        if (filter.op === 'overlap') {
          next = next.where(buildJsonbOverlapPredicate(`${alias}.doc`, String(filter.field), filter.value))
          continue
        }
        if (filter.op === 'noverlap') {
          next = next.where(buildJsonbNoOverlapPredicate(`${alias}.doc`, String(filter.field), filter.value))
          continue
        }
        // Unknown field → filter on doc JSON text
        const docExpr = sql<string | null>`(${sql.ref(alias + '.doc')} ->> ${String(filter.field)})`
        next = this.applyColumnFilter(next, docExpr, filter, {
          ...searchRuntime, entity, field: String(filter.field), recordIdColumn: `${alias}.entity_id`,
        })
      }
      const groups = new Map<string, NormalizedFilter[]>()
      for (const filter of normalizedFilters) {
        if (!filter.orGroup) continue
        const group = groups.get(filter.orGroup) ?? []
        group.push(filter)
        groups.set(filter.orGroup, group)
      }
      if (groups.size && !plaintextFilters) {
        next = next.where((expression: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) => expression.or(
          [...groups.values()].map((group) => expression.and(group.map((filter) => {
            if (filter.field.startsWith('cf:')) {
              return this.buildCfFilterExpression(expression, filter.field, filter.op, filter.value, [
                { alias, entityId: entity, recordIdColumn: `${alias}.entity_id`, authorizedCustomFields },
              ], searchRuntime) ?? sql<boolean>`false`
            }
            const column = this.resolveCustomEntityColumn(alias, filter.field)
            return column
              ? this.buildColumnFilterExpression(expression, column, filter.op, filter.value)
              : this.buildIndexDocFilterExpression(expression, alias, entity, filter.field, filter.op, filter.value, `${alias}.entity_id`, searchRuntime)
          }))),
        ))
      }
      return next
    }

    // Determine CFs and l10n keys to include
    const cfKeys = new Set<string>()
    for (const f of (opts.fields || [])) {
      if (typeof f === 'string' && f.startsWith('cf:')) cfKeys.add(f.slice(3))
      else if (typeof f === 'string' && f.startsWith('l10n:')) cfKeys.add(f)
    }
    for (const filter of normalizedFilters) {
      if (typeof filter.field === 'string' && filter.field.startsWith('cf:')) cfKeys.add(filter.field.slice(3))
      else if (typeof filter.field === 'string' && filter.field.startsWith('l10n:')) cfKeys.add(filter.field)
    }
    const customEntityFallbackOrgId =
      opts.organizationId
      ?? (Array.isArray(opts.organizationIds) && opts.organizationIds.length === 1 ? opts.organizationIds[0] : null)
    const customEntityOrgCandidates = resolveCustomFieldQueryOrganizationScope(opts.organizationIds, customEntityFallbackOrgId)
    if (opts.includeCustomFields === true) {
      try {
        const rows = await db
          .selectFrom('custom_field_defs')
          .select(['key', 'organization_id'])
          .where('entity_id', '=', entity)
          .where('is_active', '=', true)
          .where((eb: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) => eb.or([
            eb('tenant_id', '=', opts.tenantId),
            eb('tenant_id', 'is', null),
          ]))
          .where((eb: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) => customEntityOrgCandidates == null
            ? eb.val(true)
            : customEntityOrgCandidates.length
              ? eb.or([
                  eb('organization_id', 'is', null),
                  eb('organization_id', 'in', customEntityOrgCandidates),
                ])
              : eb('organization_id', 'is', null))
          .execute() as Array<{ key: unknown; organization_id: unknown }>
        for (const row of rows) {
          const organizationId = typeof row.organization_id === 'string' ? row.organization_id : null
          if (!isCustomFieldDefinitionInOrganizationScope(organizationId, customEntityOrgCandidates)) continue
          const key = row.key
          if (typeof key === 'string') cfKeys.add(key)
          else if (key != null) cfKeys.add(String(key))
        }
      } catch {
        // ignore
      }
    } else if (Array.isArray(opts.includeCustomFields)) {
      for (const k of opts.includeCustomFields) cfKeys.add(k)
    }

    const projectedFields = new Set((opts.fields?.length ? opts.fields : ['id']).map((field) => field.startsWith('cf:') ? this.sanitize(field) : field))
    for (const key of cfKeys) projectedFields.add(this.sanitize(`cf:${key}`))
    const hiddenFields = new Set<string>()
    const comparisonFields = scanPlaintext
      ? Array.from(new Set([...deferredFilters.map((filter) => filter.field), ...(opts.sort ?? []).map((sort) => sort.field)]))
      : []
    for (const field of comparisonFields) {
      const outputKey = field.startsWith('cf:') ? this.sanitize(field) : field
      if (!projectedFields.has(outputKey)) hiddenFields.add(outputKey)
    }

    const injectsCustomEntityOrganizationId =
      opts.includeCustomFields === true && !(opts.fields ?? []).includes('organization_id')
    const selectCustomField = (field: string) => authorizedCustomFields && !authorizedCustomFields.includes(field.slice(3))
      ? sql`NULL::jsonb`
      : this.jsonbSqlAlias(alias, field, authorizedCustomFields !== undefined)
    const applySelection = (q: AnyBuilder): AnyBuilder => {
      let next = q
      const requested = Array.from(new Set([...(opts.fields?.length ? opts.fields : ['id']), ...comparisonFields]))
      for (const field of requested) {
        const f = String(field)
        if (f.startsWith('cf:')) {
          const aliasName = this.sanitize(f)
          next = next.select(selectCustomField(f).as(aliasName))
        } else if (this.resolveCustomEntityColumn(alias, f)) {
          next = next.select(`${this.resolveCustomEntityColumn(alias, f)} as ${f}`)
        } else {
          const expr = isProtected(f)
            ? sql<unknown>`(${sql.ref(alias + '.doc')} -> ${f})`
            : sql<string | null>`(${sql.ref(alias + '.doc')} ->> ${f})`
          next = next.select(expr.as(f))
        }
      }
      // Ensure CF fields for sort / includeCustomFields are selected
      for (const key of cfKeys) {
        const aliasName = this.sanitize(`cf:${key}`)
        next = next.select(selectCustomField(`cf:${key}`).as(aliasName))
      }
      for (const [field, comparisonAlias] of jsonComparisonAliases) {
        next = next.select(sql<unknown>`(${sql.ref(alias + '.doc')} -> ${field})`.as(comparisonAlias))
      }
      if (injectsCustomEntityOrganizationId) {
        next = next.select(`${alias}.organization_id as organization_id`)
      }
      if (encryptionService) {
        next = next.select([`${alias}.tenant_id as __om_ce_tenant_id`, `${alias}.organization_id as __om_ce_organization_id`])
      }
      return next
    }

    const applySort = (q: AnyBuilder): AnyBuilder => {
      let next = q
      for (const s of opts.sort || []) {
        if (s.field.startsWith('cf:')) {
          const column = authorizedCustomFields ? selectCustomField(s.field) : this.sanitize(s.field)
          next = next.orderBy(column, s.dir ?? SortDir.Asc)
        } else if (s.field === 'id') {
          next = next.orderBy(`${alias}.entity_id`, s.dir ?? SortDir.Asc)
        } else if (s.field === 'created_at' || s.field === 'updated_at' || s.field === 'deleted_at') {
          next = next.orderBy(`${alias}.${s.field}`, s.dir ?? SortDir.Asc)
        } else {
          const direction = sql.raw(coerceSortDirection(s.dir))
          next = next.orderBy(sql`(${sql.ref(alias + '.doc')} ->> ${s.field}) ${direction}`)
        }
      }
      return next
    }

    const page = opts.page?.page ?? 1
    const pageSize = opts.page?.pageSize ?? 20

    const serviceReportsDisabled = (): boolean =>
      typeof encryptionService?.isEnabled === 'function' && encryptionService.isEnabled() === false
    let sealedDocumentServiceError: Error | null = null
    const hasProtectedCiphertext = (doc: Record<string, unknown>): boolean => {
      if (!encryptedKeys.size) return false
      return Object.entries(doc).some(([key, value]) => isProtected(key)
        && (isCustomEntityDocumentCiphertext(value) || (Array.isArray(value) && value.some(isCustomEntityDocumentCiphertext))))
    }
    const assertDocumentOpened = (doc: Record<string, unknown>): void => {
      if (documentEncryptionService || !hasProtectedCiphertext(doc) || serviceReportsDisabled()) return
      sealedDocumentServiceError ??= createSealedDocumentServiceError(entity)
      throw sealedDocumentServiceError
    }

    const fieldsByScope = new Map<string | null, Map<string | null, readonly CustomEntityDocumentField[]>>()
    const resolveScopeFields = (organizationId: string | null, tenantId: string | null): readonly CustomEntityDocumentField[] => {
      let orgMap = fieldsByScope.get(tenantId)
      if (!orgMap) {
        orgMap = new Map()
        fieldsByScope.set(tenantId, orgMap)
      }
      const cached = orgMap.get(organizationId)
      if (cached) return cached
      const fields = Object.entries(resolveKinds(organizationId, tenantId)).map(([key, kind]) => ({
        key,
        kind,
        encrypted: encryptedKeys.has(key),
      }))
      orgMap.set(organizationId, fields)
      return fields
    }

    const dekCache = new Map<string | null, string | null>()
    const dekInFlight = new Map<string, Promise<void>>()

    const runSingleFlightDecrypt = async (
      item: Record<string, unknown>,
      fields: readonly CustomEntityDocumentField[],
      tenantId: string,
    ): Promise<Record<string, unknown>> => {
      let finishInFlight!: () => void
      const inFlight = new Promise<void>((resolve) => {
        finishInFlight = resolve
      })
      dekInFlight.set(tenantId, inFlight)
      try {
        const rowCache = new Map<string | null, string | null>()
        const next = await decryptCustomEntityDocument(item, fields, tenantId, documentEncryptionService, rowCache)
        const resolvedKey = rowCache.get(tenantId)
        if (typeof resolvedKey === 'string' && resolvedKey.length > 0) {
          dekCache.set(tenantId, resolvedKey)
        }
        return next
      } finally {
        if (dekInFlight.get(tenantId) === inFlight) dekInFlight.delete(tenantId)
        finishInFlight()
      }
    }

    const decryptDocumentWithScanCache = async (
      item: Record<string, unknown>,
      fields: readonly CustomEntityDocumentField[],
      tenantId: string | null,
    ): Promise<Record<string, unknown>> => {
      if (!documentEncryptionService || !tenantId) {
        return decryptCustomEntityDocument(item, fields, tenantId, documentEncryptionService)
      }
      while (!dekCache.has(tenantId) && dekInFlight.has(tenantId)) {
        await dekInFlight.get(tenantId)
      }
      const cachedKey = dekCache.get(tenantId)
      if (typeof cachedKey === 'string' && cachedKey.length > 0) {
        const rowCache = new Map<string | null, string | null>([[tenantId, cachedKey]])
        let needsRetry = false
        let next: Record<string, unknown> | undefined
        try {
          next = await decryptCustomEntityDocument(item, fields, tenantId, documentEncryptionService, rowCache)
          needsRetry = hasProtectedCiphertext(next)
        } catch {
          needsRetry = true
        }
        if (!needsRetry) return next!
        if (dekCache.get(tenantId) === cachedKey) dekCache.delete(tenantId)
        while (!dekCache.has(tenantId) && dekInFlight.has(tenantId)) {
          await dekInFlight.get(tenantId)
        }
        const refreshedKey = dekCache.get(tenantId)
        if (typeof refreshedKey === 'string' && refreshedKey.length > 0 && refreshedKey !== cachedKey) {
          return decryptCustomEntityDocument(
            item,
            fields,
            tenantId,
            documentEncryptionService,
            new Map<string | null, string | null>([[tenantId, refreshedKey]]),
          )
        }
        return runSingleFlightDecrypt(item, fields, tenantId)
      }
      return runSingleFlightDecrypt(item, fields, tenantId)
    }

    const decryptRow = async (item: Record<string, unknown>): Promise<Record<string, unknown>> => {
      let next = item
      if (encryptionService) {
        const hasOrganizationScope = Object.prototype.hasOwnProperty.call(item, '__om_ce_organization_id')
        const decision = resolveDecryptScope({
          rowTenantId: (Object.prototype.hasOwnProperty.call(item, '__om_ce_tenant_id') ? item.__om_ce_tenant_id : item.tenant_id ?? null) as string | null,
          rowOrganizationId: (hasOrganizationScope ? item.__om_ce_organization_id : item.organization_id ?? null) as string | null,
          callerTenantId: opts.tenantId,
          callerOrganizationId: hasOrganizationScope ? null : opts.organizationId ?? null,
        })
        if (decision.decrypt) {
          const fields = resolveScopeFields(decision.organizationId, decision.tenantId)
          next = await decryptDocumentWithScanCache(item, fields, decision.tenantId)
          assertDocumentOpened(next)
        }
      }
      const projected = { ...next }
      delete projected.__om_ce_tenant_id
      delete projected.__om_ce_organization_id
      return projected
    }

    if (scanPlaintext) {
      const maxRows = resolveEncryptedSortMaxRows()
      let candidateQuery = applySelection(applyScope(db.selectFrom(`custom_entities_storage as ${alias}`)))
      if (maxRows !== null) candidateQuery = candidateQuery.limit(maxRows + 1)
      const rows: Record<string, unknown>[] = await candidateQuery.execute()
      if (maxRows !== null && rows.length > maxRows) throw new Error('[internal] Custom entity encrypted query exceeds the candidate row limit')
      let candidates = await mapWithConcurrencyYielding(rows, DECRYPT_CONCURRENCY, decryptRow)
      if (plaintextFilters) {
        const common = deferredFilters.filter((filter) => !filter.orGroup)
        const groups = new Map<string, typeof normalizedFilters>()
        for (const filter of normalizedFilters) {
          if (filter.orGroup) groups.set(filter.orGroup, [...(groups.get(filter.orGroup) ?? []), filter])
        }
        const matches = (row: Record<string, unknown>, filter: Filter) => {
          if (filter.field.startsWith('cf:') && authorizedCustomFields && !authorizedCustomFields.includes(filter.field.slice(3))) return false
          const comparisonAlias = jsonComparisonAliases.get(filter.field)
          const value = comparisonAlias
            ? row[comparisonAlias]
            : customDocumentValue(row, filter.field, authorizedCustomFields !== undefined)
          return matchesCustomDocumentFilter(row, filter, value)
        }
        candidates = candidates.filter((row) => common.every((filter) => matches(row, filter))
          && (!groups.size || Array.from(groups.values()).some((group) => group.every((filter) => matches(row, filter)))))
      }
      for (const row of candidates) {
        for (const sort of opts.sort ?? []) {
          if (isProtected(sort.field)) assertCustomDocumentPlaintext(customDocumentValue(row, sort.field, authorizedCustomFields !== undefined))
        }
      }
      const total = candidates.length
      const resolvedSorts = (opts.sort ?? []).map((sort) => ({
        ...sort,
        field: sort.field.startsWith('cf:') ? this.sanitize(sort.field) : sort.field,
      }))
      const items = selectSortedPage(candidates, resolvedSorts, page, pageSize).map((row) => {
        const projected = { ...row }
        for (const field of hiddenFields) delete projected[field]
        for (const comparisonAlias of jsonComparisonAliases.values()) delete projected[comparisonAlias]
        return projected
      })
      if (opts.includeCustomFields === true) {
        await this.stripInvisibleCustomFieldKeys(items, [entity], opts, customEntityFallbackOrgId)
        if (injectsCustomEntityOrganizationId) {
          for (const row of items) delete row.organization_id
        }
      }
      return { items: items as T[], page, pageSize, total }
    }

    // Single-table count: `applyScope` adds only WHERE predicates (cf filters
    // included — no join), and doc storage holds one row per record within a
    // scope, so `count(*)` needs no DISTINCT and — when the cap is active — a
    // LIMIT on the row-producing inner query bounds the scan (#4552 Phase 2).
    const runCount = async (): Promise<{ total: number; warning?: ListCountCapWarning }> => {
      const countCap = resolveListCountCap()
      const root = db.selectFrom(`custom_entities_storage as ${alias}`)
      const countShape = applyScope(root)
      const countQuery = countCap !== null
        ? db.selectFrom(countShape.select(sql<number>`1`.as('one')).limit(countCap + 1).as('om_count_probe') as any)
        : countShape
      const countRow = await countQuery.select(sql<string>`count(*)`.as('count')).executeTakeFirst()
      const probed = this.parseCount(countRow)
      if (countCap !== null && probed > countCap) {
        return { total: countCap, warning: { entity: entity as EntityId, cap: countCap } }
      }
      return { total: probed }
    }
    const counted = rowsOnly ? null : await runCount()

    let dataQuery = applyScope(db.selectFrom(`custom_entities_storage as ${alias}`))
    dataQuery = applySelection(dataQuery)
    dataQuery = applySort(dataQuery)
    dataQuery = dataQuery.limit(pageSize).offset((page - 1) * pageSize)
    const rows: Record<string, unknown>[] = await dataQuery.execute()
    const items = encryptionService ? await mapWithConcurrency(rows, DECRYPT_CONCURRENCY, decryptRow) : rows
    if (opts.includeCustomFields === true) {
      await this.stripInvisibleCustomFieldKeys(items, [entity], opts, customEntityFallbackOrgId)
      if (injectsCustomEntityOrganizationId) {
        for (const row of items) delete row.organization_id
      }
    }
    if (!counted) return { items: items as T[] }

    const { total, warning: listCountCapWarning } = counted
    const result: QueryResult<T> = { items: items as T[], page, pageSize, total }
    if (listCountCapWarning) result.meta = { listCountCapWarning }
    return result
  }

  private resolveFallback(entity: EntityId): BasicQueryEngine {
    const source = resolveQueryIndexSourceTableMetadata(this.em, entity)
    if (source?.schema || source?.table.includes('.')) {
      throw new Error('[internal] Query fallback cannot preserve a schema-qualified source identity')
    }
    return this.fallback
  }

  private async queryFallback<T = unknown>(entity: EntityId, opts: QueryOptions): Promise<QueryResult<T>> {
    return this.resolveFallback(entity).query<T>(entity, opts)
  }

  private async tableExists(table: string): Promise<boolean> {
    if (baseTableExistsCache.get(table)) return true
    const db = this.getDb() as any
    const exists = await db
      .selectFrom('information_schema.tables')
      .select(sql<number>`1`.as('one'))
      .where(table.includes('.') ? sql<boolean>`table_schema = ${table.split('.')[0]}` : sql<boolean>`table_schema = current_schema()`)
      .where('table_name', '=', table.split('.').pop())
      .executeTakeFirst()
    const present = !!exists
    if (present) baseTableExistsCache.set(table, true)
    return present
  }

  private async resolveCustomFieldDefs(
    entityIds: string[],
    tenantId: string | null,
    fresh = false,
  ): Promise<CustomFieldDefRow[]> {
    if (!entityIds.length) return []
    const cacheKey = this.customFieldKeysCacheKey(entityIds, tenantId)
    const now = Date.now()
    const cached = this.customFieldDefsCache.get(cacheKey)
    if (!fresh && cached && cached.expiresAt > now) return cached.value.slice()
    const sharedKey = `query_index:cf-defs:${cacheKey}`
    if (!fresh) {
      const shared = await this.readSharedDefinitions(sharedKey, isCustomFieldDefRows)
      if (shared) {
        this.customFieldDefsCache.set(cacheKey, { expiresAt: now + this.customFieldKeysTtlMs, value: shared })
        return shared.slice()
      }
    }

    const db = this.getDb() as any
    const rows = await db
      .selectFrom('custom_field_defs')
      .select(['entity_id', 'key', 'kind', 'organization_id', 'tenant_id', 'config_json', 'updated_at'])
      .where('entity_id', 'in', entityIds)
      .where('is_active', '=', true)
      .where('deleted_at', 'is', null)
      .where((eb: any) => eb.or([
        eb('tenant_id', '=', tenantId),
        eb('tenant_id', 'is', null),
      ]))
      .execute() as Array<Record<string, unknown>>
    const result: CustomFieldDefRow[] = []
    for (const row of rows) {
      const key = row.key
      const normalized = typeof key === 'string' ? key.trim() : key == null ? '' : String(key)
      if (!normalized.length) continue
      const entityId = typeof row.entity_id === 'string' ? row.entity_id : String(row.entity_id ?? '')
      result.push({
        entityId,
        key: normalized,
        kind: row.kind,
        organizationId: typeof row.organization_id === 'string' ? row.organization_id : null,
        tenantId: typeof row.tenant_id === 'string' ? row.tenant_id : null,
        configJson: row.config_json ?? null,
        updatedAt: normalizeCustomFieldUpdatedAt(row.updated_at),
      })
    }
    if (this.customFieldKeysTtlMs > 0) {
      this.customFieldDefsCache.set(cacheKey, { expiresAt: now + this.customFieldKeysTtlMs, value: result })
      await this.writeSharedDefinitions(sharedKey, result, entityIds, tenantId)
    }
    return result.slice()
  }

  /**
   * Resolve the declared `kind` for a set of `cf:` sort keys so `applySort` can
   * cast numeric kinds instead of ordering by jsonb text (#5674). A same-org
   * definition wins over a tenant-wide one, which wins over a global one, for
   * the same key — a same-key definition scoped to a *different* organization
   * in the tenant never gets to decide the kind (#5674 review).
   */
  private async resolveCustomFieldSortKinds(
    entityIds: string[],
    tenantId: string | null,
    organizationIds: string[],
    keys: string[]
  ): Promise<Map<string, string>> {
    if (!entityIds.length || !keys.length) return new Map()
    const sortedOrgIds = organizationIds.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const cacheKey = `${this.customFieldKeysCacheKey(entityIds, tenantId)}|org:${sortedOrgIds.join(',')}|${keys.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(',')}`
    const now = Date.now()
    const cached = this.customFieldKindCache.get(cacheKey)
    if (cached && cached.expiresAt > now) return new Map(cached.value)
    const sharedKey = `query_index:cf-kinds:${cacheKey}`
    const shared = await this.readSharedDefinitions(sharedKey, isStringPairs)
    if (shared) {
      const sharedKinds = new Map(shared)
      this.customFieldKindCache.set(cacheKey, { expiresAt: now + this.customFieldKeysTtlMs, value: new Map(sharedKinds) })
      return sharedKinds
    }

    const db = this.getDb() as any
    const rows = await db
      .selectFrom('custom_field_defs')
      .select(['key', 'kind', 'organization_id', 'tenant_id'])
      .where('entity_id', 'in', entityIds)
      .where('key', 'in', keys)
      .where('is_active', '=', true)
      .where((eb: any) => eb.or([
        eb('tenant_id', '=', tenantId),
        eb('tenant_id', 'is', null),
      ]))
      .where((eb: any) => sortedOrgIds.length
        ? eb.or([
            eb('organization_id', 'is', null),
            eb('organization_id', 'in', sortedOrgIds),
          ])
        : eb('organization_id', 'is', null))
      .execute() as Array<{ key: unknown; kind: unknown; organization_id: unknown; tenant_id: unknown }>

    const winners = new Map<string, { kind: string; specificity: number }>()
    for (const row of rows) {
      const key = typeof row.key === 'string' ? row.key : String(row.key)
      const kind = typeof row.kind === 'string' ? row.kind : null
      if (!kind) continue
      // Org-scoped beats tenant-wide beats global for the same key; rows from
      // an unrelated org were already excluded by the WHERE clause above.
      const specificity = row.organization_id != null ? 2 : row.tenant_id != null ? 1 : 0
      const existing = winners.get(key)
      if (!existing || specificity >= existing.specificity) winners.set(key, { kind, specificity })
    }
    const result = new Map<string, string>()
    for (const [key, entry] of winners) result.set(key, entry.kind)
    if (this.customFieldKeysTtlMs > 0) {
      this.customFieldKindCache.set(cacheKey, { expiresAt: now + this.customFieldKeysTtlMs, value: new Map(result) })
      await this.writeSharedDefinitions(sharedKey, Array.from(result.entries()), entityIds, tenantId)
    }
    return result
  }

  /**
   * Custom-field definitions are tenant data, so cross-request reuse goes through the DI
   * `cache` service. Entries carry the `entities` definitions-cache tags, so every write path
   * that already calls `invalidateDefinitionsCache()` clears them too. Absent cache or TTL 0
   * keeps the per-instance maps only, as before.
   */
  private sharedDefinitionsCache(): CacheStrategy | null {
    if (this.customFieldKeysTtlMs <= 0 || !this.cacheResolver) return null
    try {
      return this.cacheResolver() ?? null
    } catch {
      return null
    }
  }

  private async readSharedDefinitions<T>(key: string, isValid: (value: unknown) => value is T): Promise<T | null> {
    const cache = this.sharedDefinitionsCache()
    if (!cache) return null
    try {
      const value = await cache.get(key)
      return isValid(value) ? value : null
    } catch {
      return null
    }
  }

  private async writeSharedDefinitions(
    key: string,
    value: unknown,
    entityIds: string[],
    tenantId: string | null,
  ): Promise<void> {
    const cache = this.sharedDefinitionsCache()
    if (!cache) return
    const tags = new Set([
      ...createDefinitionsCacheTags({ tenantId, organizationId: null, entityIds }),
      ...createDefinitionsCacheTags({ tenantId: null, organizationId: null, entityIds }),
    ])
    try {
      await cache.set(key, value, { ttl: this.customFieldKeysTtlMs, tags: Array.from(tags) })
    } catch (err) {
      logger.debug('Failed to store custom field definitions in the shared cache', { key, err })
    }
  }

  private async resolveAvailableCustomFieldKeys(
    entityIds: string[],
    tenantId: string | null,
    organizationIds: string[] | null = [],
  ): Promise<string[]> {
    const defs = await this.resolveCustomFieldDefs(entityIds, tenantId)
    return Array.from(new Set(
      defs
        .filter((def) => isCustomFieldDefinitionInOrganizationScope(def.organizationId, organizationIds))
        .map((def) => def.key),
    ))
  }

  private async stripInvisibleCustomFieldKeys(
    items: Array<Record<string, unknown>>,
    entityIds: string[],
    opts: QueryOptions,
    fallbackOrganizationId: string | null,
  ): Promise<void> {
    if (!items.length) return
    try {
      const organizationIds = resolveCustomFieldQueryOrganizationScope(opts.organizationIds, fallbackOrganizationId)
      const defs = await this.resolveCustomFieldDefs(entityIds, opts.tenantId ?? null)
      const scopedDefs = defs.filter((def) =>
        isCustomFieldDefinitionInOrganizationScope(def.organizationId, organizationIds))
      const definitionRows: CustomFieldDefinitionRow[] = scopedDefs.map((def) => ({
        key: def.key,
        entityId: def.entityId,
        kind: typeof def.kind === 'string' ? def.kind : null,
        configJson: def.configJson,
        organizationId: def.organizationId,
        tenantId: def.tenantId,
        deletedAt: null,
        updatedAt: def.updatedAt,
      }))
      const indexOrgIds = organizationIds ?? Array.from(new Set(
        scopedDefs
          .map((def) => def.organizationId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ))
      const index = buildCustomFieldDefinitionIndexFromRows(definitionRows, { organizationIds: indexOrgIds })
      const retainedKeys = new Set(
        (opts.fields || [])
          .filter((field) => typeof field === 'string' && field.startsWith('cf:'))
          .map((field) => String(field).slice(3)),
      )
      stripInvisibleCustomFieldKeysFromRecords(
        items,
        index,
        fallbackOrganizationId,
        opts.tenantId ?? null,
        { dropUnknownKeys: true, retainedKeys },
      )
    } catch (err) {
      logger.warn('Failed to strip organization-invisible custom field keys', { entityIds, err })
      try {
        getTelemetryRuntime()?.reportError(err, {
          module: 'query_index',
          code: 'query_index.custom_field_strip_failed',
          attributes: { entityIds: entityIds.join(',') },
        })
      } catch (telemetryError) {
        logger.warn('Failed to report custom field stripping error', { entityIds, err: telemetryError })
      }
    }
  }

  /**
   * Kind lookup for the `cf:`/`cf_` keys of an index document, so encrypted string-typed
   * custom fields keep their type on read instead of being `JSON.parse`d back into numbers
   * or booleans (issue #5968). Backed by the same TTL cache as the key lookup, so this adds
   * no round trip on a warm cache and fails open to an empty index on a cold-cache error.
   *
   * The index keeps every scope's definition per key rather than collapsing to one kind:
   * the caller resolves the winner against each row's own `organization_id`, the same scope
   * the row is decrypted with, so an organization's override never types another
   * organization's value.
   *
   * `entityIds` MUST arrive in `indexSources` order: `buildCfJsonExprSql` reads a `cf` value
   * with `coalesce(source0, source1, …)`, so a key defined by several sources has to be typed
   * by the same source the value came from — hence the priority-ordered merge rather than
   * whatever order the rows happen to come back in.
   */
  private async resolveCustomFieldKindIndex(
    entityIds: string[],
    tenantId: string | null,
  ): Promise<CustomFieldKindIndex> {
    try {
      const defs = await this.resolveCustomFieldDefs(entityIds, tenantId)
      const byEntityId = new Map<string, CustomFieldDefRow[]>()
      for (const def of defs) {
        const group = byEntityId.get(def.entityId) ?? []
        group.push(def)
        byEntityId.set(def.entityId, group)
      }
      return mergeCustomFieldKindIndexes(
        entityIds.map((entityId) => buildCustomFieldKindIndex(byEntityId.get(entityId) ?? [])),
      )
    } catch (err) {
      logger.warn('Failed to resolve custom field kinds', { entityIds, err })
      return emptyCustomFieldKindIndex()
    }
  }

  private async entityHasActiveCustomFields(
    entityId: string,
    tenantId: string | null,
    organizationIds: string[] | null = [],
  ): Promise<boolean> {
    try {
      const keys = await this.resolveAvailableCustomFieldKeys([entityId], tenantId, organizationIds)
      return keys.length > 0
    } catch (err) {
      if (this.isDebugVerbosity()) {
        this.debug('query:cf:check-error', {
          entity: entityId, tenantId: tenantId ?? null,
          error: err instanceof Error ? err.message : err,
        })
      }
      return true
    }
  }

  private customFieldKeysCacheKey(entityIds: string[], tenantId: string | null): string {
    const sorted = entityIds.slice().sort((a, b) => a.localeCompare(b)).join(',')
    return `${tenantId ?? '__none__'}|${sorted}`
  }

  private resolveVectorService(): VectorIndexService | null {
    if (!this.vectorServiceResolver) return null
    try {
      return this.vectorServiceResolver() ?? null
    } catch {
      return null
    }
  }

  private resolveEntityLabel(entity: string): string {
    return entity
  }

  private async indexAnyRows(entity: string): Promise<boolean> {
    if (isQueryIndexEntityExcluded(entity)) return false
    const db = this.getDb() as any
    const coverage = await db
      .selectFrom('entity_index_coverage')
      .select(sql<number>`1`.as('one'))
      .where('entity_type', '=', entity)
      .where('indexed_count', '>', 0)
      .limit(1)
      .executeTakeFirst()
    if (coverage) return true
    const exists = await db
      .selectFrom('entity_indexes')
      .select('entity_id')
      .where('entity_type', '=', entity)
      .limit(1)
      .executeTakeFirst()
    return !!exists
  }

  private async getStoredCoverageSnapshot(
    entity: string,
    tenantId: string | null,
    organizationId: string | null,
    withDeleted: boolean,
    read: CoverageReadObservation = { sequence: beginCoverageRead() },
  ): Promise<{ baseCount: number; indexedCount: number } | null> {
    try {
      const db = this.getDb()
      read.executor = db
      const scope = {
        entityType: entity, tenantId, organizationId, withDeleted,
      }
      const row = await readCoverageSnapshot(db as any, scope)
      if (row && this.isCoverageSnapshotFresh(row)) {
        return { baseCount: row.baseCount, indexedCount: row.indexedCount }
      }

      if (this.isCoverageOptimizationEnabled()) {
        await this.scheduleCoverageRefresh(entity, tenantId, organizationId, withDeleted, read)
        if (!row) return null
        return { baseCount: row.baseCount, indexedCount: row.indexedCount }
      }

      await refreshCoverageSnapshotForRead(this.em, scope, read.sequence, this.coverageStatsTtlMs)
      const refreshed = await readCoverageSnapshot(this.getDb() as any, scope)
      if (!refreshed) return null
      return { baseCount: refreshed.baseCount, indexedCount: refreshed.indexedCount }
    } catch (err) {
      if (replicaFallbackReason(err)) throw err
      if (this.isDebugVerbosity()) {
        this.debug('coverage:snapshot:read-error', {
          entity, tenantId, organizationId, withDeleted,
          error: err instanceof Error ? err.message : err,
        })
      }
      return null
    }
  }

  private isCoverageSnapshotFresh(
    row: Awaited<ReturnType<typeof readCoverageSnapshot>>
  ): boolean {
    if (this.coverageStatsTtlMs <= 0) return false
    if (!row) return false
    const refreshedAt = row.refreshed_at instanceof Date
      ? row.refreshed_at
      : row.refreshed_at
        ? new Date(row.refreshed_at)
        : null
    const refreshedAtMs = refreshedAt?.getTime()
    if (!refreshedAtMs || !Number.isFinite(refreshedAtMs)) return false
    return Date.now() - refreshedAtMs <= this.coverageStatsTtlMs
  }

  private async scheduleAutoReindex(
    entity: string,
    opts: QueryOptions,
    stats?: { baseCount: number; indexedCount: number },
    organizationIdOverride?: string | null
  ) {
    if (!this.isAutoReindexEnabled()) return
    if (isQueryIndexEntityExcluded(entity)) return
    const bus = this.resolveEventBus()
    if (!bus) return
    const payload = {
      entityType: entity,
      tenantId: opts.tenantId ?? null,
      organizationId: organizationIdOverride ?? opts.organizationId ?? null,
      force: false,
    }
    const debounceMs = this.getAutoReindexDebounceMs()
    if (debounceMs > 0) {
      const key = [payload.entityType, payload.tenantId ?? '__tenant__', payload.organizationId ?? '__org__'].join('|')
      if (!markAutoReindexScheduled(key, debounceMs, Date.now())) return
    }
    const context = stats
      ? { entity, tenantId: payload.tenantId, organizationId: payload.organizationId, baseCount: stats.baseCount, indexedCount: stats.indexedCount }
      : { entity, tenantId: payload.tenantId, organizationId: payload.organizationId }

    try {
      await bus.emitEvent('query_index.reindex', payload, {
        persistent: true,
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      })
      if (this.isDebugVerbosity()) this.debug('query:auto-reindex:scheduled', context)
    } catch (err) {
      logger.warn('Failed to schedule auto reindex', { ...context, err })
    }
  }

  private async scheduleCoverageRefresh(
    entity: string,
    tenantId: string | null | undefined,
    organizationId: string | null | undefined,
    withDeleted: boolean,
    read: CoverageReadObservation,
  ): Promise<void> {
    const bus = this.resolveEventBus()
    if (!bus) return
    const key = [entity, tenantId ?? '__tenant__', organizationId ?? '__org__', withDeleted ? '1' : '0'].join('|')
    const existing = this.pendingCoverageRefreshKeys.get(key)
    if (existing) return existing
    const completion = Promise.resolve()
      .then(async () => {
        const payload = {
          entityType: entity,
          tenantId: tenantId ?? null, organizationId: organizationId ?? null,
          withDeleted, delayMs: 0,
        }
        const executor = read.executor
        const clearReadHint = executor?.isTransaction === false && this.coverageStatsTtlMs > 0
          ? markCoverageReadHint(payload, { executor, readSequence: read.sequence, ttlMs: this.coverageStatsTtlMs })
          : undefined
        try {
          await bus.emitEvent('query_index.coverage.refresh', payload)
          if (this.isDebugVerbosity()) {
            this.debug('coverage:refresh:scheduled', {
              entity, tenantId: tenantId ?? null, organizationId: organizationId ?? null, withDeleted,
            })
          }
        } catch (err) {
          if (this.isDebugVerbosity()) {
            this.debug('coverage:refresh:failed', {
              entity, tenantId: tenantId ?? null, organizationId: organizationId ?? null, withDeleted,
              error: err instanceof Error ? err.message : err,
            })
          }
        } finally {
          clearReadHint?.()
        }
      })
      .finally(() => { this.pendingCoverageRefreshKeys.delete(key) })
    this.pendingCoverageRefreshKeys.set(key, completion)
    await completion
  }

  private resolveEventBus(): Pick<EventBus, 'emitEvent'> | null {
    if (!this.eventBusResolver) return null
    try {
      const bus = this.eventBusResolver()
      return bus ?? null
    } catch {
      return null
    }
  }

  private isAutoReindexEnabled(): boolean {
    if (this.autoReindexEnabled != null) return this.autoReindexEnabled
    const raw = (process.env.SCHEDULE_AUTO_REINDEX ?? process.env.QUERY_INDEX_AUTO_REINDEX ?? '').trim().toLowerCase()
    if (!raw) { this.autoReindexEnabled = true; return true }
    const parsed = parseBooleanToken(raw)
    this.autoReindexEnabled = parsed === null ? true : parsed
    return this.autoReindexEnabled
  }

  private getAutoReindexDebounceMs(): number {
    if (this.autoReindexDebounceMs != null) return this.autoReindexDebounceMs
    this.autoReindexDebounceMs = parseNumberWithDefault(
      process.env.OM_QUERY_INDEX_AUTO_REINDEX_DEBOUNCE_MS,
      AUTO_REINDEX_DEBOUNCE_DEFAULT_MS,
      { integer: true, min: 0 },
    )
    return this.autoReindexDebounceMs
  }

  private isCoverageOptimizationEnabled(): boolean {
    if (this.coverageOptimizationEnabled != null) return this.coverageOptimizationEnabled
    const raw = (process.env.OPTIMIZE_INDEX_COVERAGE_STATS ?? '').trim().toLowerCase()
    if (!raw) { this.coverageOptimizationEnabled = false; return false }
    this.coverageOptimizationEnabled = parseBooleanToken(raw) === true
    return this.coverageOptimizationEnabled
  }

  private async getJoinedColumnType(table: string, column: string): Promise<string | null> {
    const db = this.getDb()
    let cache = joinedColumnTypeCaches.get(db)
    if (!cache) {
      cache = createBoundedTtlMemo<{ dataType: string | null }>({
        ttlEnv: 'OM_QUERY_COLUMN_EXISTS_CACHE_MS',
        maxEntriesEnv: 'OM_QUERY_COLUMN_EXISTS_CACHE_MAX_ENTRIES',
        defaultTtlMs: 300_000,
        defaultMaxEntries: 10_000,
      })
      joinedColumnTypeCaches.set(db, cache)
    }
    const key = `${table}.${column}`
    const cached = cache.get(key)
    if (cached) return cached.dataType
    const row = await db.selectFrom('information_schema.columns')
      .select('data_type').where('table_name', '=', table.split('.').pop() ?? table).where('column_name', '=', column)
      .where(sql<boolean>`table_schema = (select nspname from pg_namespace where oid = (
        select relnamespace from pg_class where oid = to_regclass(${table})
      ))`)
      .limit(1).executeTakeFirst()
    const dataType = typeof row?.data_type === 'string' ? row.data_type : null
    cache.set(key, { dataType })
    return dataType
  }

  private async readTableColumns(
    table: string,
    fresh = false,
  ): Promise<{ columns: ReadonlyMap<string, string>; loaded: boolean }> {
    if (!fresh) {
      const cached = baseColumnsCache.get(table)
      if (cached) return { columns: cached, loaded: false }
    }
    const db = this.getDb() as any
    const rows = await db
      .selectFrom('information_schema.columns')
      .select(['column_name', 'data_type'])
      .where('table_name', '=', table.split('.').pop())
      .where(sql<boolean>`table_schema = (select nspname from pg_namespace where oid = (
        select relnamespace from pg_class where oid = to_regclass(${table})
      ))`)
      .execute() as Array<{ column_name: string; data_type: string }>
    const columns = new Map<string, string>()
    for (const row of rows) columns.set(row.column_name, row.data_type)
    if (columns.size > 0) baseColumnsCache.set(table, columns)
    return { columns, loaded: true }
  }

  /**
   * Answers from the process-wide column map, but never reports a column as absent from a
   * cached map: tenant/organization/soft-delete scoping depends on these answers, so a
   * column added since the map was cached must take effect on the very next query.
   */
  private async columnExists(table: string, column: string): Promise<boolean> {
    const { columns, loaded } = await this.readTableColumns(table)
    if (columns.has(column)) return true
    if (loaded) return false
    const refreshed = await this.readTableColumns(table, true)
    return refreshed.columns.has(column)
  }

  private async getBaseColumnsForEntity(entity: string): Promise<ReadonlyMap<string, string>> {
    const table = resolveEntityTableName(this.em, entity)
    const { columns } = await this.readTableColumns(table)
    return columns
  }

  private resolveOrganizationScope(opts: QueryOptions): { ids: string[]; includeNull: boolean } | null {
    if (opts.organizationIds !== undefined) {
      const raw = (opts.organizationIds ?? []).map((id) => (typeof id === 'string' ? id.trim() : id))
      const includeNull = raw.some((id) => id == null || id === '')
      const ids = raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
      const unique = Array.from(new Set(ids))
      return { ids: unique, includeNull }
    }
    if (typeof opts.organizationId === 'string' && opts.organizationId.trim().length > 0) {
      return { ids: [opts.organizationId], includeNull: false }
    }
    return null
  }

  private resolveCoverageSnapshotScope(
    opts: QueryOptions
  ): { tenantId: string | null; organizationId: string | null } | null {
    const tenantId = opts.tenantId ?? null
    const orgScope = this.resolveOrganizationScope(opts)
    if (!orgScope) return { tenantId, organizationId: null }
    if (orgScope.includeNull) {
      if (orgScope.ids.length === 0) return { tenantId, organizationId: null }
      return null
    }
    if (orgScope.ids.length === 1) return { tenantId, organizationId: orgScope.ids[0] }
    if (orgScope.ids.length === 0) return { tenantId, organizationId: null }
    return null
  }

  private applyOrganizationScope(
    q: AnyBuilder,
    column: string,
    scope: { ids: string[]; includeNull: boolean }
  ): AnyBuilder {
    if (scope.ids.length === 0 && !scope.includeNull) {
      return q.where(sql<boolean>`1 = 0`)
    }
    return q.where((eb: any) => {
      const parts: any[] = []
      if (scope.ids.length > 0) parts.push(eb(column, 'in', scope.ids))
      if (scope.includeNull) parts.push(eb(column, 'is', null))
      if (parts.length === 1) return parts[0]
      return eb.or(parts)
    })
  }

  private normalizeFilters(filters?: QueryOptions['filters']): NormalizedFilter[] {
    if (!filters) return []
    const normalizeField = (k: string) => k.startsWith('cf_') ? `cf:${k.slice(3)}` : k
    if (Array.isArray(filters)) {
      return (filters as Filter[]).map((filter) => ({
        field: normalizeField(String(filter.field)),
        op: filter.op, value: filter.value,
      }))
    }
    const out: NormalizedFilter[] = []
    const obj = filters as Record<string, unknown>
    const add = (field: string, op: FilterOp, value?: unknown) => out.push({ field, op, value })
    for (const [rawKey, rawVal] of Object.entries(obj)) {
      if (rawKey === '$accentSearch') {
        add('$accentSearch', 'accent_search', validateAccentSearchPredicate(rawVal))
        continue
      }
      const field = normalizeField(rawKey)
      if (rawVal !== null && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
        for (const [opKey, opVal] of Object.entries(rawVal as Record<string, unknown>)) {
          switch (opKey) {
            case '$eq': add(field, 'eq', opVal); break
            case '$ne': add(field, 'ne', opVal); break
            case '$gt': add(field, 'gt', opVal); break
            case '$gte': add(field, 'gte', opVal); break
            case '$lt': add(field, 'lt', opVal); break
            case '$lte': add(field, 'lte', opVal); break
            case '$in': add(field, 'in', opVal); break
            case '$nin': add(field, 'nin', opVal); break
            case '$like': add(field, 'like', opVal); break
            case '$ilike': add(field, 'ilike', opVal); break
            case '$exists': add(field, 'exists', opVal); break
            case '$overlap': add(field, 'overlap', opVal); break
            case '$noverlap': add(field, 'noverlap', opVal); break
          }
        }
      } else {
        add(field, 'eq', rawVal)
      }
    }
    return out
  }

  private sanitize(s: string): string {
    return s.replace(/[^a-zA-Z0-9_]/g, '_')
  }

  private toArray(value: unknown): readonly unknown[] {
    if (Array.isArray(value)) return value
    if (value === undefined) return []
    return [value]
  }

  private parseCount(row: unknown): number {
    if (row && typeof row === 'object' && 'count' in row) {
      const value = (row as { count: unknown }).count
      if (typeof value === 'number') return value
      if (typeof value === 'string') {
        const parsed = Number(value)
        return Number.isNaN(parsed) ? 0 : parsed
      }
      if (typeof value === 'bigint') return Number(value)
    }
    return 0
  }

  private logSearchDebug(event: string, payload: Record<string, unknown>) {
    if (!this.isDebugVerbosity()) return
    logger.debug('Search debug event', { event, payload })
  }

  private applyJoinColumnFilterOp(target: AnyBuilder, column: string, op: FilterOp, value?: unknown): AnyBuilder {
    switch (op) {
      case 'eq':
        return value === null
          ? target.where(column, 'is', null)
          : target.where(column, '=', value as any)
      case 'ne':
        return value === null
          ? target.where(column, 'is not', null)
          : target.where(column, '!=', value as any)
      case 'gt': return target.where(column, '>', value as any)
      case 'gte': return target.where(column, '>=', value as any)
      case 'lt': return target.where(column, '<', value as any)
      case 'lte': return target.where(column, '<=', value as any)
      case 'in': {
        // Empty list: `in ()` is invalid SQL (#7637); never-match, mirroring applyColumnFilter (#7502).
        const inValues = this.toArray(value)
        return inValues.length === 0 ? target.where(sql<boolean>`false`) : target.where(column, 'in', inValues)
      }
      case 'nin': {
        const ninValues = this.toArray(value)
        return ninValues.length === 0 ? target.where(sql<boolean>`true`) : target.where(column, 'not in', ninValues)
      }
      case 'like': return target.where(column, 'like', value as any)
      case 'ilike': return target.where(column, 'ilike', value as any)
      case 'not_ilike': return target.where(buildNotIlikePredicate(column, value))
      case 'exists': return value ? target.where(column, 'is not', null) : target.where(column, 'is', null)
      case 'overlap': return target.where(buildArrayColumnOverlapPredicate(column, value))
      case 'noverlap': return target.where(buildArrayColumnNoOverlapPredicate(column, value))
      default: return target
    }
  }

  /**
   * Per-word folded containment patterns that narrow a token match on a column KNOWN to be
   * plaintext while OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS is off (#5803). Empty = no
   * narrowing: switch on (that path reroutes instead), unknown map, or an encrypted column.
   */
  private resolvePlaintextNarrowingPatterns(value: string, search: SearchRuntime | undefined, field: string): string[] {
    if (!search || search.config.useIlikeForNonEncryptedFields === true) return []
    if (search.knownEncryptedFields == null || isEncryptedLikeField(search.knownEncryptedFields, field)) return []
    return buildTokenContainmentPatterns(value)
  }

  private applyColumnFilter(
    q: AnyBuilder,
    column: string | RawBuilder<unknown>,
    filter: NormalizedFilter,
    search?: SearchRuntime & { entity: string; field: string; recordIdColumn?: string },
  ): AnyBuilder {
    if (
      (filter.op === 'like' || filter.op === 'ilike') &&
      search?.enabled &&
      typeof filter.value === 'string' &&
      !isPlaintextBasePolicyBypass(search, search.field) &&
      // Plaintext base columns keep exact SQL ILIKE -- see SearchRuntime.encryptedFields.
      // Membership runs across name-shape candidates: maps may declare `displayName` while the
      // filter carries the column name `display_name`.
      (search.encryptedFields == null || isEncryptedLikeField(search.encryptedFields, search.field))
    ) {
      const tokens = tokenizeQueryForField(String(filter.value), search.config, { isLongText: isLongTextRuntimeField(search, search.field) })
      const hashes = tokens.hashes
      const narrowing = this.resolvePlaintextNarrowingPatterns(filter.value, search, search.field)
      if (hashes.length) {
        const sources: SearchTokenSource[] = (search.searchSources && search.searchSources.length
          ? search.searchSources
          : [{ entity: search.entity, recordIdColumn: search.recordIdColumn ?? '' }]
        ).filter((src) => src.recordIdColumn && src.entity)
        if (sources.length) {
          const engine = this
          q = q.where((eb: any) => eb.or(
            sources.map((src) =>
              engine.buildSearchTokensPredicate(eb, {
                entity: src.entity, field: search.field, hashes, tokens: tokens.tokens,
                recordIdColumn: src.recordIdColumn,
                recordIdIsUuid: engine.resolveRecordIdIsUuid(src.recordIdColumn, search),
                tenantId: search.tenantId ?? null,
                organizationScope: search.organizationScope ?? null,
                mintAlias: search.mintAlias,
                compactContext: search.compactContext,
              }))
          ))
          if (narrowing.length) q = q.where(buildTokenContainmentPredicate(column, narrowing))
          this.logSearchDebug('search:filter', {
            entity: search.entity, field: search.field, tokens: tokens.tokens, hashes,
            applied: true, tenantId: search.tenantId ?? null,
            organizationScope: search.organizationScope,
            sources: sources.map((src) => ({ entity: src.entity, recordIdColumn: src.recordIdColumn })),
          })
          return q
        }
        // Hashes exist but no usable search source: same reasoning as the no-hash branch below --
        // a KNOWN-encrypted column must fail closed rather than drop the predicate (which would
        // return the full list on exactly the columns ILIKE cannot serve).
        if (isKnownEncryptedSearchField(search, search.field)) {
          return q.where(sql<boolean>`false`)
        }
      } else {
        this.logSearchDebug('search:skip-empty-hashes', {
          entity: search.entity, field: search.field, value: filter.value,
        })
        // A column KNOWN to be encrypted has no way to match the term except the token index:
        // dropping the predicate would return every row for a term merely too short to tokenize.
        // Every other case (gate off, custom-entity runtime, resolution failure) keeps the
        // legacy behavior of skipping the predicate.
        if (isKnownEncryptedSearchField(search, search.field)) {
          return q.where(sql<boolean>`false`)
        }
      }
      // No token predicate was applied (term too short to tokenize, or no usable source). On a
      // column KNOWN to be plaintext the containment alone still answers the term instead of
      // dropping the predicate and returning every row (`?search=08`, #5803).
      return narrowing.length ? q.where(buildTokenContainmentPredicate(column, narrowing)) : q
    }
    const col: any = column
    // A PLAINTEXT column the gate kept off the token path: AND one containment predicate per word,
    // which is what the token subquery matched (#5803 / TC-RESO-009). Chained `where`s ARE the AND.
    if (
      (filter.op === 'like' || filter.op === 'ilike') &&
      typeof filter.value === 'string' &&
      search?.enabled &&
      search.encryptedFields != null
    ) {
      const patterns = buildContainmentPatterns(filter.value)
      if (patterns.length > 1) {
        let next = q
        for (const pattern of patterns) next = next.where(col, filter.op, pattern as any)
        return next
      }
    }
    switch (filter.op) {
      case 'eq':
        return filter.value === null
          ? q.where(col, 'is', null)
          : q.where(col, '=', filter.value as any)
      case 'ne':
        return filter.value === null
          ? q.where(col, 'is not', null)
          : q.where(col, '!=', filter.value as any)
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const operator = filter.op === 'gt' ? '>' : filter.op === 'gte' ? '>=' : filter.op === 'lt' ? '<' : '<='
        return q.where(col, operator, filter.value as any)
      }
      case 'in':
      case 'nin': {
        const { values, operator, constant } = normalizeMembership(filter.op, filter.value === undefined ? [] : filter.value)
        if (constant !== undefined) return q.where(constant ? sql<boolean>`true` : sql<boolean>`false`)
        const predicate = buildArrayBoundListPredicate(column, filter.op, values)
        return predicate ? q.where(predicate) : q.where(col, operator, values)
      }
      case 'like':
        return q.where(col, 'like', filter.value as any)
      case 'ilike':
        return q.where(col, 'ilike', filter.value as any)
      case 'not_ilike':
        return q.where(buildNotIlikePredicate(col, filter.value))
      case 'exists':
        return filter.value ? q.where(col, 'is not', null) : q.where(col, 'is', null)
      case 'overlap':
        return q.where(buildArrayColumnOverlapPredicate(col, filter.value))
      case 'noverlap':
        return q.where(buildArrayColumnNoOverlapPredicate(col, filter.value))
      default:
        return q
    }
  }

  private resolveCustomEntityColumn(alias: string, field: string): string | null {
    if (field === 'id') return `${alias}.entity_id`
    if (field === 'organization_id' || field === 'organizationId') return `${alias}.organization_id`
    if (field === 'tenant_id' || field === 'tenantId') return `${alias}.tenant_id`
    if (field === 'created_at' || field === 'updated_at' || field === 'deleted_at') return `${alias}.${field}`
    return null
  }

  private isDebugVerbosity(): boolean {
    if (this.debugVerbosity != null) return this.debugVerbosity
    this.debugVerbosity = resolveDebugVerbosity()
    return this.debugVerbosity
  }

  private isSqlDebugEnabled(): boolean {
    if (this.sqlDebugEnabled != null) return this.sqlDebugEnabled
    this.sqlDebugEnabled = resolveBooleanEnv(['QUERY_ENGINE_DEBUG_SQL'], false)
    return this.sqlDebugEnabled
  }

  private isForcePartialIndexEnabled(): boolean {
    if (this.forcePartialIndexEnabled != null) return this.forcePartialIndexEnabled
    this.forcePartialIndexEnabled = resolveBooleanEnv(['FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES'], false)
    return this.forcePartialIndexEnabled
  }

  private async resolveCoverageGap(
    entity: string,
    opts: QueryOptions,
    coverageScope?: { tenantId: string | null; organizationId: string | null } | null,
    _sourceTable?: string
  ): Promise<{ stats?: { baseCount: number; indexedCount: number }; scope: 'scoped' | 'global' } | null> {
    const scope = coverageScope ?? this.resolveCoverageSnapshotScope(opts)
    if (!scope) return null
    const tenantId = scope.tenantId
    const organizationId = scope.organizationId
    const withDeleted = !!opts.withDeleted

    const read: CoverageReadObservation = { sequence: beginCoverageRead() }
    const snapshot = await this.getStoredCoverageSnapshot(entity, tenantId, organizationId, withDeleted, read)
    if (!snapshot) {
      await this.scheduleCoverageRefresh(entity, tenantId, organizationId, withDeleted, read)
      return { stats: undefined, scope: 'scoped' }
    }

    const baseCount = snapshot.baseCount
    const indexCount = snapshot.indexedCount
    const hasGap = baseCount > 0 && indexCount < baseCount
    if (hasGap || indexCount > baseCount) return { stats: snapshot, scope: 'scoped' }
    return null
  }

  // Backward-compatible hook for tests that mock coverage stats
  private async indexCoverageStats(
    entity: string,
    opts: QueryOptions,
    coverageScope?: { tenantId: string | null; organizationId: string | null } | null,
  ): Promise<{ baseCount: number; indexedCount: number } | null> {
    const gap = await this.resolveCoverageGap(entity, opts, coverageScope)
    return gap?.stats ?? null
  }

  private async captureSqlTiming<TResult>(
    label: string,
    entity: EntityId,
    execute: () => Promise<TResult> | TResult,
    extra?: Record<string, unknown>,
    profiler?: Profiler
  ): Promise<TResult> {
    const shouldDebug = this.isSqlDebugEnabled() && this.isDebugVerbosity()
    const shouldProfile = profiler?.enabled === true
    if (!shouldDebug && !shouldProfile) return Promise.resolve(execute())
    const startedAt = process.hrtime.bigint()
    try {
      return await Promise.resolve(execute())
    } finally {
      const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000
      const context: Record<string, unknown> = { entity, durationMs: Math.round(elapsedMs * 1000) / 1000 }
      if (extra) Object.assign(context, extra)
      if (shouldProfile) profiler!.record(label, context.durationMs as number, extra)
      if (shouldDebug) this.debug(`${label}:timing`, context)
    }
  }

  private debug(message: string, context?: Record<string, unknown>): void {
    if (!this.isDebugVerbosity()) return
    if (!this.isSqlDebugEnabled()) return
    if (context) logger.debug(message, context)
    else logger.debug(message)
  }
}
