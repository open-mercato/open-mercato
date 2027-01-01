import { bindNotIlikeValueSource, buildNotIlikeJsonPredicate, buildNotIlikePredicate, prepareNotIlikeFilters } from './not-ilike'
import {
  assertAccentSearchColumnsExist,
  assertSearchRelevanceColumnsExist,
  buildAccentSearchPredicate,
  buildSearchRelevanceOrderExpressions,
} from './accent-search'
import { isReadReplicaEligible, runReadWithFallback } from '../db/read-routing'
import type { AccentSearchPredicate, QueryEngine, QueryOptions, QueryResult, QueryResultMeta, EncryptedSortRowCapWarning, ListCountCapWarning, QueryCustomFieldSource, QueryExtensionsConfig, SearchRelevanceOrder, Sort } from './types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { type ExpressionBuilder, type Kysely, sql, type RawBuilder } from 'kysely'
import {
  applyJoinFilters,
  normalizeFilters,
  buildGroupedJoinFilterPredicates,
  partitionFilters,
  resolveJoins,
  type BaseFilter,
  type NormalizedFilter,
  type ResolvedJoin,
} from './join-utils'
import { resolveSearchConfig } from '../search/config'
import {
  clearSearchTokenPresenceCache,
  createSearchTokenAvailability,
  isSearchFilterOp,
  type SearchTokenAvailability,
  type SearchTokenProbeDb,
  type SearchTokenProbeQueryBuilder,
} from '../search/availability'
import { clearSearchTokenDictionaryCache } from '../search/dictionary'
import {
  buildSearchTokensInPredicate,
  prepareCompactSearchTokenReadContext,
  type CompactSearchTokenReadContext,
} from '../search/tokenLookup'
import {
  detectSearchTokenStorageMode,
  invalidateAllSearchTokenSchemaCaches,
  isSearchTokenSchemaMismatchError,
  type SearchTokenStorageMode,
} from '../search/storageMode'
import { tokenizeQueryForField } from '../search/tokenize'
import {
  isLongTextSearchField,
  isPlaintextBypassField,
  resolveEntitySearchFieldPolicy,
  resolveEntityTokenParentSource,
} from '../search/fieldPolicy'
import { buildContainmentPatterns } from '../search/containment'
import { buildTokenContainmentPatterns, buildTokenContainmentPredicate } from '../search/tokenContainment'
import { fieldNameCandidates } from './encrypted-sort'
import { buildArrayBoundListPredicate, normalizeMembership } from './array-bound-list'
import { isTenantDataEncryptionEnabled } from '../encryption/toggles'
import { isEncryptionUnavailableError } from '../encryption/encryptionUnavailableError'
import {
  isKyselyTransaction,
  type KyselyPolicyExecutor,
  type KyselyPolicyTransaction,
} from '../encryption/policyMemo'
import type { WriteKeyService } from '../encryption/serviceKeys'
import { getTelemetryRuntime } from '../telemetry/runtime'
import { runBeforeQueryPipeline, runAfterQueryPipeline, type QueryExtensionContext } from './query-extension-runner'
import {
  buildCustomFieldDefinitionIndexFromRows,
  isCustomFieldDefinitionInOrganizationScope,
  normalizeDefinitionKey,
  resolveCfDefIndexOrgCandidates,
  resolveCustomFieldQueryOrganizationScope,
  resolveCustomFieldSearchMetaFromDefinitions,
  stripInvisibleCustomFieldKeysFromRecords,
  type CustomFieldDefinitionRow,
  type CustomFieldDefinitionSummary,
  type ResolvedCustomFieldDefinitions,
} from '../crud/custom-field-definition-index'
import { warnOnCiphertextLikeFallback, warnOnQueryCiphertextEqualityFilters, type CiphertextSearchWarning } from './ciphertext-search-warning'
import {
  matchEncryptedSortFields,
  resolveEncryptedFieldNames,
  resolveEncryptedSortFields,
  resolveEncryptedSortMaxRows,
  selectSortedPage,
} from './encrypted-sort'
import { LIST_COUNT_ALIAS, resolveListCountCap, takeListCount } from './count-cap'
import { registerExportContinuation, type ExportPage } from './export-continuation'
import type { ScopedIdRead } from './scoped-id-read-batch'
import { getSortFields, resolveBaseSortExpression } from './sort-fields'
import { decryptSortCandidatesLean, mapWithConcurrency, mapWithConcurrencyYielding } from './bounded-decrypt'
import { emptyQueryResult, prepareQueryRowAccess, resolveAccessScopeQueryHook, type AccessScopeQueryHookResolver } from './row-access'
import { resolveAccessScopeFieldHook, validateQueryFieldAccess, type AccessScopeFieldHookResolver } from './field-access'
import {
  DECLINED_ENCRYPTED_SORT_LOG_MESSAGE,
  DECRYPT_REFUSAL_LOG_MESSAGE,
  DecryptRefusalTally,
  resolveDecryptEnabled,
  resolveRowDecryptScope,
} from '../encryption/decryptScope'
import type { TenantFieldDecryptor } from '../encryption/tenantDataEncryptionService'
import { parseNumberWithDefault } from '../number'
import { createLogger } from '../logger'
import { listEntityMetadataFromRegistry } from '../db/entityMetadata'
import {
  prepareOverlapFilters,
  buildArrayColumnNoOverlapPredicate,
  buildArrayColumnOverlapPredicate,
  buildJsonbNoOverlapPredicate,
  buildJsonbOverlapPredicate,
  buildScalarOverlapPredicate,
} from './overlap'

const logger = createLogger('shared').child({ component: 'query' })

const DECRYPT_CONCURRENCY = 8

type AnyDb = Kysely<any>
type AnyBuilder = any

const entityTableCache = new Map<string, string>()

type EncryptionServiceLike = {
  decryptEntityPayload?: (
    entityId: EntityId,
    payload: Record<string, unknown>,
    tenantId?: string | null,
    organizationId?: string | null,
    options?: { em?: EntityManager; trx?: KyselyPolicyExecutor },
  ) => Promise<Record<string, unknown>>
  createFieldDecryptor?: (
    entityId: EntityId,
    tenantId?: string | null,
    organizationId?: string | null,
    options?: { em?: EntityManager; trx?: KyselyPolicyExecutor },
  ) => Promise<TenantFieldDecryptor>
  getEncryptedFieldNames?: (
    entityId: EntityId,
    tenantId?: string | null,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean; em?: EntityManager; trx?: KyselyPolicyExecutor },
  ) => Promise<readonly string[]>
  getEncryptedFieldNamesBatch?: (
    entityIds: readonly EntityId[],
    tenantId?: string | null,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean; em?: EntityManager; trx?: KyselyPolicyExecutor },
  ) => Promise<ReadonlyMap<string, readonly string[]>>
  isEnabled?: () => boolean
}

type EncryptionResolver = () => EncryptionServiceLike | null

/**
 * Membership across name shapes: encryption maps may declare a field as `displayName` or
 * `display_name` (TenantDataEncryptionService resolves both), while query filters carry real
 * column names. Both sides expand through `fieldNameCandidates` at set-build and lookup time.
 */
export function isEncryptedLikeField(encrypted: ReadonlySet<string>, field: string): boolean {
  return fieldNameCandidates(field).some((candidate) => encrypted.has(candidate))
}

// The all-orgs union behind `getEncryptedFieldNames(..., organizationId: null)` reads
// `encryption_maps`. The service caches that aggregate since #5949, but this set is per-search
// hot and also spans the name-shape expansion below, so a short TTL keeps the whole resolved
// set out of the request path without meaningfully delaying a map rollout.
const ENCRYPTED_LIKE_FIELDS_TTL_MS = 60_000
const ENCRYPTED_LIKE_FIELDS_CACHE_CAP = 500
const encryptedLikeFieldsCache = new Map<string, { at: number; fields: Set<string> }>()

export async function resolveEncryptedLikeFieldSet(
  read: () => Promise<readonly string[]>,
  entity: string,
  tenantId: string | null,
  options?: { bypassCache?: boolean },
): Promise<Set<string>> {
  const bypassCache = options?.bypassCache === true
  const key = `${entity}|${tenantId ?? ''}`
  if (!bypassCache) {
    const hit = encryptedLikeFieldsCache.get(key)
    if (hit && Date.now() - hit.at < ENCRYPTED_LIKE_FIELDS_TTL_MS) return hit.fields
  }
  const names = await read()
  const fields = new Set<string>()
  for (const name of names ?? []) {
    for (const candidate of fieldNameCandidates(String(name))) fields.add(candidate)
  }
  if (!bypassCache) {
    if (encryptedLikeFieldsCache.size >= ENCRYPTED_LIKE_FIELDS_CACHE_CAP) encryptedLikeFieldsCache.clear()
    encryptedLikeFieldsCache.set(key, { at: Date.now(), fields })
  }
  return fields
}

/** Test-only: the TTL memo would otherwise leak state across specs. */
export function clearEncryptedLikeFieldsCache(): void {
  encryptedLikeFieldsCache.clear()
}

// Module-scoped on purpose: `createRequestContainer` builds a fresh `BasicQueryEngine`
// per request, so an instance field alone re-pays the `information_schema` probe on
// every request (#5605). Schema shape (does a table have this column?) is not
// per-request state — unlike `tenantEncryptionService` — so sharing the answer across
// requests is safe. One map per module instance rather than a true process singleton:
// standalone builds can duplicate this package, which for a memo is harmless (two
// caches, both correct), so nothing may be built on top of singleton semantics here.
//
// Bounded and TTL'd for two reasons. `columnExists` is reached with caller-supplied
// field names via `resolveBaseColumn` (sort fields and base filter keys arrive raw from
// the HTTP layer), so an unbounded map would grow monotonically on request input. And a
// cached `false` is consumed where the tenant/organization/soft-delete predicates are
// applied, so a schema change that adds one of those columns must not stay invisible
// until the process restarts — a migration applied against a running `yarn dev` or
// not-yet-recycled pods converges within the TTL instead. The TTL still removes
// essentially all of the traffic: a hot column is probed twelve times an hour rather
// than tens of thousands. Set OM_QUERY_COLUMN_EXISTS_CACHE_MS=0 to disable and probe
// per request again; OM_QUERY_COLUMN_EXISTS_CACHE_MAX_ENTRIES tunes the bound.
const COLUMN_EXISTS_CACHE_DEFAULT_TTL_MS = 300_000
const COLUMN_EXISTS_CACHE_DEFAULT_MAX_ENTRIES = 10_000
const columnExistsCache = new Map<string, { value: boolean; expiresAt: number; dataType?: string | null }>()

function resolveColumnExistsCacheTtlMs(): number {
  return parseNumberWithDefault(process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MS, COLUMN_EXISTS_CACHE_DEFAULT_TTL_MS, { integer: true, min: 0 })
}

function resolveColumnExistsCacheMaxEntries(): number {
  return parseNumberWithDefault(process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MAX_ENTRIES, COLUMN_EXISTS_CACHE_DEFAULT_MAX_ENTRIES, { integer: true, min: 1 })
}

function storeColumnExists(key: string, value: boolean, ttlMs: number, dataType?: string | null): void {
  const maxEntries = resolveColumnExistsCacheMaxEntries()
  if (columnExistsCache.size >= maxEntries) {
    const now = Date.now()
    for (const [entryKey, entry] of columnExistsCache) {
      if (entry.expiresAt <= now) columnExistsCache.delete(entryKey)
    }
    if (columnExistsCache.size >= maxEntries) columnExistsCache.clear()
  }
  columnExistsCache.set(key, { value, expiresAt: Date.now() + ttlMs, dataType })
}

/** Test-only: the module-scoped memo would otherwise leak state across specs. */
export function clearColumnExistsCache(): void {
  columnExistsCache.clear()
}

/** Test-only: entry count of the column-existence memo, for the cap regression test. */
export function columnExistsCacheSize(): number {
  return columnExistsCache.size
}

type ResolvedCustomFieldSource = {
  entityId: EntityId
  alias: string
  table: string
  recordIdExpr: RawBuilder<string>
  /**
   * The base→source join edge for joined sources (absent on the base source).
   * The count projection uses it to correlate cf-value EXISTS subqueries
   * without attaching the source join to the outer query.
   */
  hop?: { fromField: string; toField: string; recordIdColumn: string; type: 'left' | 'inner' }
}

type ResultRow = Record<string, unknown>

/**
 * Canonical `module:entity` entity-id shape (both segments snake_case,
 * starting with a lowercase letter). Used to validate caller-supplied entity
 * ids at security-sensitive boundaries before they reach table resolution.
 */
export const ENTITY_ID_PATTERN = /^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$/

export const isValidEntityIdShape = (value: string): boolean => ENTITY_ID_PATTERN.test(value)

const pluralizeBaseName = (name: string): string => {
  if (!name) return name
  if (name.endsWith('s')) return name
  if (name.endsWith('y')) return `${name.slice(0, -1)}ies`
  return `${name}s`
}

/**
 * Accepts a module-declared `EntityExtension.table` only when it is a bare SQL
 * identifier. The value is interpolated into a join clause, so anything else is
 * ignored in favour of the derived table name.
 */
const PLAIN_TABLE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

const isPlainTableIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && PLAIN_TABLE_IDENTIFIER_PATTERN.test(value)

const toPascalCase = (value: string): string => {
  return value
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('')
}

const candidateClassNames = (rawName: string): string[] => {
  const base = toPascalCase(rawName)
  const candidates = new Set<string>()
  if (base) candidates.add(base)
  if (base && !base.endsWith('Entity')) candidates.add(`${base}Entity`)
  return Array.from(candidates)
}

/**
 * Resolve an entity id to a table name strictly via registered MikroORM metadata.
 *
 * Unlike {@link resolveEntityTableName}, this never falls back to a pluralized
 * guess: it returns `null` when no registered entity matches. Use it for
 * security-sensitive call sites (e.g. the reindexer) that must refuse to read
 * arbitrary, attacker-chosen tables that happen to exist in the schema.
 */
export function resolveRegisteredEntityTableName(
  em: EntityManager | undefined,
  entity: EntityId,
): string | null {
  const parts = String(entity || '').split(':')
  const rawName = (parts[1] && parts[1].trim().length > 0) ? parts[1] : (parts[0] || '').trim()
  const metadata = (em as any)?.getMetadata?.()

  if (!metadata || !rawName) return null

  const candidates = candidateClassNames(rawName)
  for (const candidate of candidates) {
    try {
      const meta = metadata.find?.(candidate)
      if (meta?.tableName) {
        return String(meta.tableName)
      }
    } catch {}
  }

  // Secondary lookup: search ORM metadata by candidate table names
  const modulePrefix = parts[0] ?? ''
  const candidateTables = [
    `${modulePrefix}_${rawName}`,
    pluralizeBaseName(rawName),
    `${modulePrefix}_${pluralizeBaseName(rawName)}`,
  ]
  try {
    for (const meta of listEntityMetadataFromRegistry(metadata)) {
      if (meta?.tableName && candidateTables.includes(String(meta.tableName))) {
        return String(meta.tableName)
      }
    }
  } catch {}

  return null
}

export function resolveEntityTableName(em: EntityManager | undefined, entity: EntityId): string {
  if (entityTableCache.has(entity)) {
    return entityTableCache.get(entity)!
  }
  const parts = String(entity || '').split(':')
  const rawName = (parts[1] && parts[1].trim().length > 0) ? parts[1] : (parts[0] || '').trim()

  const registered = resolveRegisteredEntityTableName(em, entity)
  if (registered) {
    entityTableCache.set(entity, registered)
    return registered
  }

  const fallback = pluralizeBaseName(rawName || '')
  logger.warn('Could not resolve entity via ORM metadata; falling back to table name — ensure the entity ID segment matches the class name convention', { entity, fallback })
  entityTableCache.set(entity, fallback)
  return fallback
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

/** Custom field kinds stored numerically (`custom_field_values.value_int`/`value_float`) — sort numerically, not as text (#5674). */
const NUMERIC_CF_SORT_KINDS = new Set(['integer', 'float'])

/**
 * `cf:*` operators whose answer depends on the record's whole value set rather than on one
 * `custom_field_values` row, so the projection shape compiles them to the same correlated
 * EXISTS predicate as the count shape instead of filtering the left-joined value rows.
 * A multi-value field stores one row per value: filtering rows would let `ne 'a'` match a
 * record holding `a` and `b` through its `b` row (#10168).
 */
function cfOpNeedsValueSetPredicate(op: string): boolean {
  return op === 'overlap' || op === 'not_ilike' || op === 'ne' || op === 'nin'
}

/**
 * Pick the winning `kind` for a `cf:` sort key from an already-resolved
 * definition list — org-scoped beats tenant-wide beats global, same
 * precedence as the dedicated sort-kind lookup (#5674 review).
 */
function pickCfSortKind(defs: CustomFieldDefinitionSummary[] | undefined): string | null {
  if (!defs || !defs.length) return null
  let winner: { kind: string; specificity: number } | null = null
  for (const def of defs) {
    if (!def.kind) continue
    const specificity = def.organizationId != null ? 2 : def.tenantId != null ? 1 : 0
    if (!winner || specificity >= winner.specificity) winner = { kind: def.kind, specificity }
  }
  return winner?.kind ?? null
}

function computeCustomFieldScore(cfg: Record<string, unknown>, kind: string, entityIndex: number) {
  const listVisibleScore = cfg.listVisible === false ? 0 : 1
  const formEditableScore = cfg.formEditable === false ? 0 : 1
  const filterableScore = cfg.filterable ? 1 : 0
  const kindScore = (() => {
    switch (kind) {
      case 'dictionary': return 8
      case 'relation': return 6
      case 'select': return 4
      case 'multiline': return 3
      case 'boolean':
      case 'integer':
      case 'float': return 2
      default: return 1
    }
  })()
  const optionsBonus = Array.isArray(cfg.options) && cfg.options.length ? 2 : 0
  const dictionaryBonus = typeof cfg.dictionaryId === 'string' && (cfg.dictionaryId as string).trim().length ? 5 : 0
  const base = (listVisibleScore * 16) + (formEditableScore * 8) + (filterableScore * 4) + kindScore + optionsBonus + dictionaryBonus
  const penalty = typeof cfg.priority === 'number' ? cfg.priority : 0
  return { base, penalty, entityIndex }
}

/**
 * BasicQueryEngine — Kysely-backed fallback query engine.
 *
 * Resolves base tables via MikroORM metadata, applies tenant/organization/
 * deleted_at scoping, handles custom field (cf:*) selection and filtering,
 * and performs entity-extension joins. Used as the fallback for
 * {@link HybridQueryEngine} when the query index is unavailable or incomplete.
 */
export class BasicQueryEngine implements QueryEngine {
  static readonly #originalQuery = BasicQueryEngine.prototype.query

  private searchAliasSeq = 0
  private searchAvailabilityInstance: SearchTokenAvailability | null = null

  constructor(
    private em: EntityManager,
    private getDbFn?: () => AnyDb,
    private resolveEncryptionService?: EncryptionResolver,
    private resolveAccessScopeQueryHookFn?: AccessScopeQueryHookResolver,
    private resolveAccessScopeFieldHookFn?: AccessScopeFieldHookResolver,
  ) {
    if (new.target === BasicQueryEngine) {
      registerExportContinuation(this, BasicQueryEngine.#originalQuery, (entity, opts, readIds) => runReadWithFallback(() => this.executeQuery(entity, opts, true, readIds)))
    }
  }

  private tryGetDb(): AnyDb | undefined {
    if (this.getDbFn) return this.getDbFn()
    const emWithKysely = this.em as { getKysely?: () => AnyDb } | null | undefined
    if (typeof emWithKysely?.getKysely === 'function') return emWithKysely.getKysely()
    return undefined
  }

  private getActiveTransaction(): KyselyPolicyTransaction | undefined {
    const db = this.tryGetDb()
    return isKyselyTransaction(db) ? db : undefined
  }

  private getEncryptionService(): EncryptionServiceLike | null {
    let service: EncryptionServiceLike | null
    try {
      service = this.resolveEncryptionService?.() ?? null
    } catch {
      return null
    }
    if (!service) return null
    const trx = this.getActiveTransaction()
    if (!trx) return service
    const em = this.em
    return new Proxy(service, {
      get(target, prop, receiver) {
        if (prop === 'decryptEntityPayload' && typeof target.decryptEntityPayload === 'function') {
          const decrypt = target.decryptEntityPayload.bind(target)
          return (
            entityId: EntityId,
            payload: Record<string, unknown>,
            tenantId?: string | null,
            organizationId?: string | null,
            options?: { em?: EntityManager; trx?: KyselyPolicyExecutor },
          ) => decrypt(
            entityId,
            payload,
            tenantId,
            organizationId,
            { ...options, em: options?.em ?? em, trx: options?.trx ?? trx },
          )
        }
        if (prop === 'createFieldDecryptor' && typeof target.createFieldDecryptor === 'function') {
          const createFieldDecryptor = target.createFieldDecryptor.bind(target)
          return (
            entityId: EntityId,
            tenantId?: string | null,
            organizationId?: string | null,
            options?: { em?: EntityManager; trx?: KyselyPolicyExecutor },
          ) => createFieldDecryptor(
            entityId,
            tenantId,
            organizationId,
            { ...options, em: options?.em ?? em, trx: options?.trx ?? trx },
          )
        }
        if (prop === 'getEncryptedFieldNames' && typeof target.getEncryptedFieldNames === 'function') {
          const getFieldNames = target.getEncryptedFieldNames.bind(target)
          return (
            entityId: EntityId,
            tenantId?: string | null,
            organizationId?: string | null,
            options?: { ignoreRuntimeHealth?: boolean; em?: EntityManager; trx?: KyselyPolicyExecutor },
          ) => getFieldNames(
            entityId,
            tenantId,
            organizationId,
            { ...options, em: options?.em ?? em, trx: options?.trx ?? trx },
          )
        }
        if (prop === 'getEncryptedFieldNamesBatch' && typeof target.getEncryptedFieldNamesBatch === 'function') {
          const getFieldNamesBatch = target.getEncryptedFieldNamesBatch.bind(target)
          return (
            entityIds: readonly EntityId[],
            tenantId?: string | null,
            organizationId?: string | null,
            options?: { ignoreRuntimeHealth?: boolean; em?: EntityManager; trx?: KyselyPolicyExecutor },
          ) => getFieldNamesBatch(
            entityIds,
            tenantId,
            organizationId,
            { ...options, em: options?.em ?? em, trx: options?.trx ?? trx },
          )
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  private getDb(): AnyDb {
    if (this.getDbFn) return this.getDbFn()
    const emWithKysely = this.em as { getKysely?: (options?: { type: 'read' }) => AnyDb } | null | undefined
    if (typeof emWithKysely?.getKysely === 'function') {
      return isReadReplicaEligible() ? emWithKysely.getKysely({ type: 'read' }) : emWithKysely.getKysely()
    }
    throw new Error('BasicQueryEngine requires an EntityManager exposing getKysely() (MikroORM v7)')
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

  /**
   * Reads may be served by a read replica inside a `withReadReplica` scope; a
   * replica failure re-runs the query once on the primary.
   */
  query<T = any>(entity: EntityId, opts: QueryOptions = {}): Promise<QueryResult<T>> {
    return runReadWithFallback(() => this.executeQuery<T>(entity, opts))
  }

  private executeQuery<T>(entity: EntityId, opts: QueryOptions): Promise<QueryResult<T>>
  private executeQuery<T>(entity: EntityId, opts: QueryOptions, rowsOnly: true, readIds?: ScopedIdRead): Promise<ExportPage<T>>
  private async executeQuery<T>(entity: EntityId, opts: QueryOptions, rowsOnly = false, readIds?: ScopedIdRead): Promise<ExportPage<T>> {
    await validateQueryFieldAccess(
      resolveAccessScopeFieldHook(this.resolveAccessScopeFieldHookFn),
      String(entity),
      opts,
      (entityId) => resolveAccessScopeQueryHook(this.resolveAccessScopeQueryHookFn)?.governs(entityId) === true,
    )
    // --- UMES query extension: before-query pipeline ---
    const ext = opts.extensions
    let effectiveOpts = opts
    let extensionCtx: QueryExtensionContext | null = null
    const noop = { resolve: <R = unknown>(_name: string): R => { throw new Error('No DI context') } }

    if (ext) {
      extensionCtx = {
        entity: String(entity),
        engine: 'basic',
        tenantId: opts.tenantId ?? '',
        organizationId: opts.organizationId,
        userId: ext.userId,
        em: this.em,
        container: ext.container,
        userFeatures: ext.userFeatures,
      }
      const diCtx = ext.resolve ? { resolve: ext.resolve } : noop
      const beforeResult = await runBeforeQueryPipeline(opts, extensionCtx, diCtx)
      if (beforeResult.blocked) {
        throw new Error(beforeResult.errorMessage ?? 'Query blocked by extension subscriber')
      }
      effectiveOpts = beforeResult.query
    }
    // Strip extensions from effectiveOpts so they don't propagate to sub-queries
    const { extensions: _ext, ...coreOpts } = effectiveOpts
    if (rowsOnly) return this.queryCore<T>(entity, coreOpts, false, true, readIds)
    let queryResult = await this.queryCore<T>(entity, coreOpts, false)

    // --- UMES query extension: after-query pipeline ---
    if (ext && extensionCtx) {
      const diCtx = ext.resolve ? { resolve: ext.resolve } : noop
      const savedCfDefs = queryResult.customFieldDefinitions
      const savedWarnings = queryResult.meta?.ciphertextSearchWarnings
      queryResult = await runAfterQueryPipeline(
        queryResult as QueryResult<Record<string, unknown>>,
        coreOpts,
        extensionCtx,
        diCtx,
      ) as QueryResult<T>
      if (savedCfDefs) {
        queryResult.customFieldDefinitions = savedCfDefs
      }
      if (savedWarnings?.length) {
        queryResult.meta = { ...queryResult.meta, ciphertextSearchWarnings: savedWarnings }
      }
    }

    return queryResult
  }

  private queryCore<T>(entity: EntityId, opts: QueryOptions, retriedSearchTokenMode: boolean): Promise<QueryResult<T>>
  private queryCore<T>(entity: EntityId, opts: QueryOptions, retriedSearchTokenMode: boolean, rowsOnly: boolean, readIds?: ScopedIdRead): Promise<ExportPage<T>>
  private async queryCore<T = any>(
    entity: EntityId,
    opts: QueryOptions,
    retriedSearchTokenMode: boolean,
    rowsOnly = false,
    readIds?: ScopedIdRead,
  ): Promise<ExportPage<T>> {
    // Heuristic: map '<module>:user' -> table 'users'
    const table = resolveEntityTableName(this.em, entity)
    const db = this.getDb()
    let usedSearchTokens = false
    const observedSearchTokenModes = new Set<SearchTokenStorageMode>()
    const recordSearchTokenMode = (mode: SearchTokenStorageMode | undefined): void => {
      if (mode !== undefined) observedSearchTokenModes.add(mode)
    }
    try {

    const qualify = (col: string) => `${table}.${col}`
    const orgScope = this.resolveOrganizationScope(opts)
    this.searchAliasSeq = 0
    // Require tenant scope for all queries
    if (!opts.tenantId) {
      throw new Error(
        'QueryEngine: tenantId is now required for all queries (breaking change). ' +
        'Please provide a tenantId in QueryOptions, e.g., query(entity, { tenantId: ... }). ' +
        'See migration guide or documentation for details.'
      )
    }
    const normalizedFilters = normalizeFilters(opts.filters)
    const skipAutoScope = opts.omitAutomaticTenantOrgScope === true
    if (!skipAutoScope && !await this.columnExists(table, 'tenant_id') && !await this.columnExists(table, 'organization_id')) {
      throw new Error('[internal] QueryEngine: unscoped base table requires explicit scope opt-out')
    }
    for (const filter of normalizedFilters) {
      if (filter.op === 'accent_search') {
        const payload = filter.value as AccentSearchPredicate
        await assertAccentSearchColumnsExist(payload.columns, (col) => this.columnExists(table, col))
      }
    }
    const validatedPreferredSearchOrder: SearchRelevanceOrder | null = opts.preferredSearchOrder
      ? await assertSearchRelevanceColumnsExist(opts.preferredSearchOrder, (col) => this.columnExists(table, col))
      : null
    const baseTableQualifier = table.split('.').pop() ?? table

    const resolvedJoins = resolveJoins(
      table,
      [...(opts.joins ?? []), ...buildFilterableCustomFieldJoins(opts.customFieldSources)],
      (entityId) => resolveEntityTableName(this.em, entityId as any),
    )
    const joinMap = new Map<string, ResolvedJoin>()
    const aliasTables = new Map<string, string>()
    aliasTables.set(table, table)
    aliasTables.set('base', table)
    for (const join of resolvedJoins) {
      joinMap.set(join.alias, join)
      aliasTables.set(join.alias, join.table)
    }
    const rowAccess = await prepareQueryRowAccess(
      resolveAccessScopeQueryHook(this.resolveAccessScopeQueryHookFn),
      String(entity),
      opts,
    )
    if (rowAccess?.rootDenied) return emptyQueryResult<T>(opts)
    await prepareOverlapFilters(normalizedFilters, async (field) => {
      const separator = field.indexOf('.')
      const alias = separator > 0 ? field.slice(0, separator) : table
      const column = separator > 0 ? field.slice(separator + 1) : field
      const targetTable = aliasTables.get(alias)
      if (!targetTable) return null
      return this.getColumnType(targetTable, column)
    })
    let resolvedBaseIdIsUuid: boolean | undefined
    const getBaseIdIsUuid = async (): Promise<boolean> => {
      if (resolvedBaseIdIsUuid === undefined) {
        resolvedBaseIdIsUuid = (await this.getColumnType(table, 'id')) === 'uuid'
      }
      return resolvedBaseIdIsUuid
    }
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
      usedSearchTokens = true
      recordSearchTokenMode(sharedNotIlikeCompactContext?.storageMode)
      return sharedNotIlikeCompactContext
    }

    let preloadedCfMeta: { encryptedKeys: Set<string> | null; multilineKeys: Set<string> } | null = null
    const ensureCfSearchMeta = async () => {
      if (preloadedCfMeta !== null) return preloadedCfMeta
      const cfEntityIds = Array.from(new Set([
        String(entity),
        ...(opts.customFieldSources ?? []).map((src) => String(src.entityId)),
      ]))
      preloadedCfMeta = await this.resolveCustomFieldSearchMeta(cfEntityIds, opts.tenantId ?? null, orgScope)
      return preloadedCfMeta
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
      const activeTrx = this.getActiveTransaction()
      const encryptedFields = field.startsWith('cf:') ? null : service?.getEncryptedFieldNames
        ? await service.getEncryptedFieldNames(
            targetEntity,
            opts.tenantId ?? null,
            null,
            activeTrx ? { ignoreRuntimeHealth: true, em: this.em, trx: activeTrx } : { ignoreRuntimeHealth: true },
          )
        : isTenantDataEncryptionEnabled() ? null : []
      const negationSearchEnabled = !skipAutoScope && await this.searchAvailability().staticEnabled()
      const targetCandidates = fieldNameCandidates(targetField)
      const isPlaintextTarget = !field.startsWith('cf:')
        && encryptedFields !== null
        && !encryptedFields.some((enc) => fieldNameCandidates(enc).some((candidate) => targetCandidates.includes(candidate)))
      const compactContext = negationSearchEnabled && !isPlaintextTarget
        ? await getNotIlikeCompactContext()
        : null
      const isLongTextField = field.startsWith('cf:')
        ? (await ensureCfSearchMeta()).multilineKeys.has(field.slice(3))
        : undefined
      const recordIdIsUuid = join ? (await this.getColumnType(join.table, 'id')) === 'uuid' : await getBaseIdIsUuid()
      const joinOrgScope = join?.organizationScoped === false ? null : orgScope
      return {
        entity: String(targetEntity), field: targetField,
        recordIdColumn: join ? `${join.alias}.id` : qualify('id'),
        recordIdIsUuid,
        organizationIdColumn: await this.columnExists(join?.table ?? table, 'organization_id')
          ? join ? `${join.alias}.organization_id` : qualify('organization_id') : null,
        tenantId: opts.tenantId ?? null, organizationScope: joinOrgScope,
        searchEnabled: negationSearchEnabled,
        searchConfig: resolveSearchConfig(), encryptedFields,
        isLongTextField,
        storageMode: compactContext?.storageMode,
        entityTypeIds: compactContext?.entityTypeIds,
        fieldIds: compactContext?.fieldIds,
        readKeys: compactContext?.readKeys,
      }
    })
    const partitionedFilters = partitionFilters(table, normalizedFilters, joinMap)
    const { baseFilters, joinFilters, groupedJoinFilters } = partitionedFilters
    await warnOnQueryCiphertextEqualityFilters({
      ...partitionedFilters, entity, tenantId: opts.tenantId, joinMap,
      getService: () => this.getEncryptionService(),
    })
    const cfFilters = normalizedFilters.filter((filter) => String(filter.field).startsWith('cf:'))
    // Custom-field leaves carrying an orGroup belong to an OR disjunct; applying them
    // one `.where()` at a time would AND them onto every disjunct (#5039).
    const regularCfFilters = cfFilters.filter((filter) => !filter.orGroup)
    const orGroupCfFilters = cfFilters.filter((filter) => filter.orGroup)
    const searchConfig = resolveSearchConfig()
    const searchFilters = [...baseFilters, ...cfFilters].filter((filter) => isSearchFilterOp(filter.op))
    // Callers that opt out of automatic tenant/org scoping own the full
    // visibility predicate. Search-token filtering has its own tenant/org
    // guards, so it must be disabled on this direct-query path as documented
    // by QueryOptions.omitAutomaticTenantOrgScope.
    const searchEnabled = !skipAutoScope && await this.searchAvailability().staticEnabled()
    // Probe `search_tokens` only when this query actually searches (#4723): every consumer of
    // `searchActive` sits behind a like/ilike guard, so on a plain list load the answer is never
    // read — and the probe is a `LIMIT 1` the planner can resolve as a seq scan over a large
    // `search_tokens`. The join path below already probes lazily for the same reason.
    const hasSearchTokens = searchEnabled && searchFilters.length
      ? await this.searchAvailability().hasTokens(String(entity), opts.tenantId ?? null, orgScope)
      : false
    const searchActive = searchEnabled && hasSearchTokens
    // Gated on OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS (default false per #5383; set it to
    // true to opt into the #5803 fix ahead of that follow-up). When enabled, base-column
    // like/ilike is rerouted through search tokens ONLY for encrypted columns, where
    // ILIKE against ciphertext cannot match. On a plaintext column SQL ILIKE is exact, and the token
    // rewrite silently changes the result set: tokenization splits on non-alphanumerics and drops
    // tokens shorter than minTokenLength, so a document-number search like "ZK 1/2026" degrades to
    // the tokens {202, 2026} and matches every record from that year instead of the one document.
    // `ignoreRuntimeHealth` asks the on-disk question -- a column holds ciphertext even while the
    // KMS is down -- so an outage keeps encrypted columns on the token path (#4622).
    // `organizationId: null` is deliberate, not an omission: the service then unions in every
    // organization's map, so a field any org encrypts stays on the token path -- a wider set
    // fails safe. Passing the request's org instead would silently break encrypted-column search
    // for orgs without their own map. The service caches that union (#5949), and the TTL cache
    // above keeps even the cache lookup off the request path. `null` means
    // the encryption service could not answer at all; keep the pre-existing rewrite-everything
    // behavior then, because guessing "plaintext" would turn encrypted-column search into an
    // ILIKE-on-ciphertext that matches nothing.
    //
    // The map is resolved with the switch OFF too, into `knownEncryptedLikeFields` only: the token
    // rewrite then stays in place for every column, but a column the map reports as plaintext gets
    // the token match ANDed with a folded containment predicate (lib/search/tokenContainment), which
    // removes the wrong-record results of #5803 without ever widening the token result. An
    // unknown map (`null`) skips that narrowing, exactly like the reroute above.
    let knownEncryptedLikeFields: Set<string> | null = null
    if (
      searchActive &&
      searchFilters.some((filter) => !String(filter.field).startsWith('cf:'))
    ) {
      knownEncryptedLikeFields = await this.resolveKnownEncryptedLikeFields(String(entity), opts.tenantId ?? null)
    }
    const entityFieldPolicy = resolveEntitySearchFieldPolicy(String(entity), searchConfig)
    let encryptedCustomFieldKeys: Set<string> | null = isTenantDataEncryptionEnabled() ? null : new Set()
    let multilineCustomFieldKeys = new Set<string>()
    if (
      searchActive &&
      searchFilters.some((filter) => String(filter.field).startsWith('cf:'))
    ) {
      const cfMeta = await ensureCfSearchMeta()
      encryptedCustomFieldKeys = cfMeta.encryptedKeys
      multilineCustomFieldKeys = cfMeta.multilineKeys
    }
    const encryptedLikeFields: Set<string> | null = searchConfig.useIlikeForNonEncryptedFields === true
      ? knownEncryptedLikeFields
      : null
    const isKnownEncryptedLikeField = (fieldName: string): boolean =>
      knownEncryptedLikeFields !== null && isEncryptedLikeField(knownEncryptedLikeFields, fieldName)
    const isBasePlaintextPolicyBypass = (fieldName: string): boolean => {
      if (searchConfig.useIlikeForNonEncryptedFields === true) return false
      if (knownEncryptedLikeFields === null) return false
      if (isEncryptedLikeField(knownEncryptedLikeFields, fieldName)) return false
      return fieldNameCandidates(fieldName).some((candidate) => isPlaintextBypassField(entityFieldPolicy, candidate))
    }
    const isCfPlaintextPolicyBypass = (fieldName: string): boolean => {
      if (encryptedCustomFieldKeys === null) return false
      const bareKey = fieldName.replace(/^cf[:_]/, '')
      if (encryptedCustomFieldKeys.has(bareKey)) return false
      return isPlaintextBypassField(entityFieldPolicy, fieldName)
    }
    const isLongTextField = (fieldName: string): boolean => {
      if (fieldName.startsWith('cf:')) {
        const bareKey = fieldName.slice(3)
        if (multilineCustomFieldKeys.has(bareKey)) return true
        return isLongTextSearchField(entityFieldPolicy, fieldName)
      }
      return fieldNameCandidates(fieldName).some((candidate) => isLongTextSearchField(entityFieldPolicy, candidate))
    }
    const resolvePlaintextNarrowingPatterns = (fieldName: string, value: string): string[] => {
      if (searchConfig.useIlikeForNonEncryptedFields === true) return []
      if (knownEncryptedLikeFields === null || isEncryptedLikeField(knownEncryptedLikeFields, fieldName)) return []
      return buildTokenContainmentPatterns(value)
    }
    let needsBaseOrCfTokenRead = false
    if (searchActive) {
      for (const filter of searchFilters) {
        if (typeof filter.value !== 'string') continue
        const fieldName = String(filter.field)
        if (fieldName.startsWith('cf:')) {
          if (isCfPlaintextPolicyBypass(fieldName)) continue
        } else {
          if (isBasePlaintextPolicyBypass(fieldName)) continue
          if (
            encryptedLikeFields !== null
            && !isEncryptedLikeField(encryptedLikeFields, fieldName)
            && (await this.resolveBaseColumn(table, fieldName)) !== null
          ) {
            continue
          }
        }
        if (tokenizeQueryForField(filter.value, searchConfig, { isLongText: isLongTextField(fieldName) }).tokens.length > 0) {
          needsBaseOrCfTokenRead = true
          break
        }
      }
    }
    let baseIdIsUuid = false
    let compactTokenContext: CompactSearchTokenReadContext | null = null
    if (needsBaseOrCfTokenRead) {
      baseIdIsUuid = await getBaseIdIsUuid()
      compactTokenContext = await prepareCompactSearchTokenReadContext({
        db,
        tenantId: opts.tenantId ?? null,
        entityTypes: Array.from(new Set([
          String(entity),
          ...(opts.customFieldSources ?? []).map((src) => String(src.entityId)),
        ])),
        fields: searchFilters.map((filter) => String(filter.field)),
        keyDeps: { encryptionService: this.getEncryptionService() as WriteKeyService | null },
      })
      usedSearchTokens = true
      recordSearchTokenMode(compactTokenContext?.storageMode)
    }
    const ciphertextSearchWarnings: CiphertextSearchWarning[] = []
    if (searchFilters.length) {
      const fields = searchFilters.map((filter) => String(filter.field))
      this.logSearchDebug('search:init', {
        entity: String(entity),
        table,
        tenantId: opts.tenantId ?? null,
        organizationScope: orgScope,
        fields,
        searchEnabled,
        hasSearchTokens,
        searchActive,
        searchConfig: {
          enabled: searchConfig.enabled,
          minTokenLength: searchConfig.minTokenLength,
          enablePartials: searchConfig.enablePartials,
          hashAlgorithm: searchConfig.hashAlgorithm,
          blocklistedFields: searchConfig.blocklistedFields,
        },
      })
      if (!searchEnabled) {
        this.logSearchDebug('search:disabled', { entity: String(entity), table })
      } else if (!hasSearchTokens) {
        this.logSearchDebug('search:no-search-tokens', {
          entity: String(entity),
          table,
          tenantId: opts.tenantId ?? null,
          organizationScope: orgScope,
        })
      }
      const fallbackFields = searchFilters
        .filter((filter) => !searchActive || typeof filter.value !== 'string' || tokenizeQueryForField(filter.value, searchConfig, { isLongText: isLongTextField(String(filter.field)) }).hashes.length === 0)
        .map((filter) => String(filter.field))
      if (fallbackFields.length) {
        await warnOnCiphertextLikeFallback({
          entity: String(entity),
          fields: fallbackFields,
          tenantId: opts.tenantId ?? null,
          // `searchEnabled` also folds in the missing-table and
          // omitAutomaticTenantOrgScope cases, which are "no usable tokens"
          // rather than "the operator switched search off".
          reason: searchActive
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
        ? await this.searchAvailability().hasTokens(join.entityId, opts.tenantId ?? null, joinOrgScope)
        : false
      const joinedPolicy = resolveEntitySearchFieldPolicy(join.entityId, searchConfig)
      const fallbackFields = filters
        .filter((filter) => !hasJoinedTokens || typeof filter.value !== 'string' || tokenizeQueryForField(filter.value, searchConfig, { isLongText: fieldNameCandidates(filter.column).some((candidate) => isLongTextSearchField(joinedPolicy, candidate)) }).hashes.length === 0)
        .map((filter) => filter.column)
      if (!fallbackFields.length) continue
      await warnOnCiphertextLikeFallback({
        entity: join.entityId,
        fields: fallbackFields,
        tenantId: opts.tenantId ?? null,
        reason: hasJoinedTokens
          ? 'no-indexable-tokens'
          : searchConfig.enabled ? 'no-search-tokens' : 'search-disabled',
        service: this.getEncryptionService(),
        onDiagnostic: (warning) => ciphertextSearchWarnings.push(warning),
      })
    }
    const recordIdColumn = qualify('id')

    const applyFilterOp = (builder: AnyBuilder, column: string | RawBuilder<unknown>, op: string, value: unknown, fieldName?: string): AnyBuilder => {
      if (
        (op === 'like' || op === 'ilike') &&
        searchActive &&
        typeof value === 'string' &&
        fieldName &&
        typeof column === 'string' &&
        !isBasePlaintextPolicyBypass(fieldName) &&
        // Plaintext columns keep exact SQL ILIKE -- see the encryptedLikeFields note above. cf:*
        // filters never reach this path (they are applied by the custom-field branches), so this
        // gate only decides base columns. Membership is tested across name-shape candidates --
        // encryption maps may declare `displayName` while the filter carries the column name
        // `display_name`, and a raw comparison would misread that ciphertext column as plaintext.
        (encryptedLikeFields === null || isEncryptedLikeField(encryptedLikeFields, fieldName))
      ) {
        const tokens = tokenizeQueryForField(String(value), searchConfig, { isLongText: isLongTextField(fieldName) })
        const hashes = tokens.hashes
        if (hashes.length) {
          const result = this.applySearchTokens(builder, {
            entity: String(entity),
            field: fieldName,
            hashes,
            recordIdColumn,
            recordIdIsUuid: baseIdIsUuid,
            tenantId: opts.tenantId ?? null,
            organizationScope: orgScope,
            tokens: tokens.tokens,
            compactContext: compactTokenContext,
          })
          this.logSearchDebug('search:filter', {
            entity: String(entity),
            field: fieldName,
            tokens: tokens.tokens,
            hashes,
            applied: result.applied,
            tenantId: opts.tenantId ?? null,
            organizationScope: orgScope,
          })
          if (result.applied) {
            const narrowing = resolvePlaintextNarrowingPatterns(fieldName, value)
            return narrowing.length
              ? result.builder.where(buildTokenContainmentPredicate(column, narrowing))
              : result.builder
          }
        } else {
          this.logSearchDebug('search:skip-empty-hashes', {
            entity: String(entity),
            field: fieldName,
            value,
          })
          // A term too short to tokenize on a column the map KNOWS is encrypted: the ILIKE below
          // would run against ciphertext, so match nothing instead of dropping the filter (#11748).
          if (isKnownEncryptedLikeField(fieldName)) return builder.where(sql<boolean>`false`)
        }
      }
      // A PLAINTEXT base column the gate above kept off the token path: apply the declared
      // containment once per word so the token subquery's word-order-independent matching survives
      // the reroute (#5803 / TC-RESO-009). Chained `where`s ARE the AND the token
      // `having count(distinct)` did. `fieldName` is required, so this never fires for a JOINed
      // column — `applyJoinFilters` calls `applyFilterOp` without it (below), and that predicate
      // keeps its pre-existing literal-containment behavior unchanged.
      if (
        (op === 'like' || op === 'ilike') &&
        typeof value === 'string' &&
        searchActive &&
        fieldName &&
        encryptedLikeFields !== null &&
        !isEncryptedLikeField(encryptedLikeFields, fieldName)
      ) {
        const patterns = buildContainmentPatterns(value)
        if (patterns.length > 1) {
          let next = builder
          for (const pattern of patterns) next = this.applyColumnOp(next, column, op, pattern)
          return next
        }
      }
      return this.applyColumnOp(builder, column, op, value)
    }

    const applyJoinFilterOp = async (
      builder: AnyBuilder,
      filter: { column: string; op: string; value?: unknown },
      _qualified: string,
      join: ResolvedJoin,
    ): Promise<{ applied: boolean; builder: AnyBuilder }> => {
      if (!searchEnabled || !join.entityId) return { applied: false, builder }
      if (!['like', 'ilike'].includes(filter.op)) return { applied: false, builder }
      if (typeof filter.value !== 'string' || filter.value.trim().length === 0) return { applied: false, builder }

      const joinOrgScope = join.organizationScoped === false ? null : orgScope
      const searchAvailable = await this.searchAvailability().hasTokens(join.entityId, opts.tenantId ?? null, joinOrgScope)
      if (!searchAvailable) return { applied: false, builder }

      const joinedPolicy = resolveEntitySearchFieldPolicy(join.entityId, searchConfig)
      if (
        searchConfig.useIlikeForNonEncryptedFields !== true &&
        fieldNameCandidates(filter.column).some((candidate) => isPlaintextBypassField(joinedPolicy, candidate))
      ) {
        const joinedEncrypted = await this.resolveKnownEncryptedLikeFields(join.entityId, opts.tenantId ?? null)
        if (joinedEncrypted !== null && !isEncryptedLikeField(joinedEncrypted, filter.column)) {
          return { applied: false, builder }
        }
      }

      const joinedIsLongText = fieldNameCandidates(filter.column).some((candidate) => isLongTextSearchField(joinedPolicy, candidate))
      const tokens = tokenizeQueryForField(String(filter.value), searchConfig, { isLongText: joinedIsLongText })
      if (!tokens.hashes.length) {
        // Same rule as the base columns: a joined column the joined entity's map KNOWS is
        // encrypted cannot answer the ILIKE fallback, so the term matches nothing (#11748).
        const joinedEncrypted = await this.resolveKnownEncryptedLikeFields(join.entityId, opts.tenantId ?? null)
        return joinedEncrypted !== null && isEncryptedLikeField(joinedEncrypted, filter.column)
          ? { applied: true, builder: builder.where(sql<boolean>`false`) }
          : { applied: false, builder }
      }

      const joinedCompactContext = await prepareCompactSearchTokenReadContext({
        db,
        tenantId: opts.tenantId ?? null,
        entityTypes: [join.entityId],
        fields: [filter.column],
        keyDeps: { encryptionService: this.getEncryptionService() as WriteKeyService | null },
      })
      usedSearchTokens = true
      recordSearchTokenMode(joinedCompactContext?.storageMode)
      const joinedIdIsUuid = (await this.getColumnType(join.table, 'id')) === 'uuid'
      const result = this.applySearchTokens(builder, {
        entity: join.entityId,
        field: filter.column,
        hashes: tokens.hashes,
        recordIdColumn: `${join.alias}.id`,
        recordIdIsUuid: joinedIdIsUuid,
        tenantId: opts.tenantId ?? null,
        organizationScope: joinOrgScope,
        tokens: tokens.tokens,
        compactContext: joinedCompactContext,
      })
      return { applied: result.applied, builder: result.builder }
    }

    const regularBaseFilters = baseFilters.filter((f) => !f.orGroup)
    const orGroupFilters = baseFilters.filter((f) => f.orGroup)

    const applyAliasScopes = async (builder: AnyBuilder, aliasName: string): Promise<AnyBuilder> => {
      const targetTable = aliasTables.get(aliasName)
      if (!targetTable) return builder
      let next = builder
      if (!skipAutoScope && orgScope && joinMap.get(aliasName)?.organizationScoped !== false && await this.columnExists(targetTable, 'organization_id')) {
        next = this.applyOrganizationScope(next, `${aliasName}.organization_id`, orgScope)
      }
      if (!skipAutoScope && opts.tenantId && await this.columnExists(targetTable, 'tenant_id')) {
        next = next.where(`${aliasName}.tenant_id`, '=', opts.tenantId)
      }
      if (rowAccess) {
        const aliasPredicate = await rowAccess.predicateFor(joinMap.get(aliasName)?.entityId, aliasName)
        if (aliasPredicate) next = next.where(aliasPredicate)
      }
      return next
    }

    const groupedJoinPredicates = await buildGroupedJoinFilterPredicates({
      db, baseTable: table, joinMap, groupedJoinFilters, aliasTables,
      qualifyBase: qualify,
      applyAliasScope: (builder, alias) => applyAliasScopes(builder, alias),
      applyFilterOp: (builder, column, op, value) => applyFilterOp(builder, column, op, value),
      applyJoinFilterOp,
      columnExists: (targetTable, column) => this.columnExists(targetTable, column),
    })

    const fallbackOrgId =
      opts.organizationId
      ?? (Array.isArray(opts.organizationIds) && opts.organizationIds.length === 1 ? opts.organizationIds[0] : null)
    const decryptEnabled = resolveDecryptEnabled(opts)
    const encryptionService = decryptEnabled ? this.getEncryptionService() : null
    const resolvedSorts: Sort[] = []
    for (const s of opts.sort || []) {
      if (s.field.startsWith('cf:')) {
        resolvedSorts.push({ field: s.field, dir: s.dir })
      } else {
        const column = await this.resolveBaseColumn(table, s.field)
        if (!column) continue
        const fallbackFields = s.fallbackFields?.length
          ? await Promise.all(s.fallbackFields.map((field) => this.resolveBaseColumn(table, field)))
          : undefined
        resolvedSorts.push({
          ...s,
          field: column,
          fallbackFields: fallbackFields?.filter((field) => field !== null),
        })
      }
    }
    const plainSortFields = getSortFields(resolvedSorts.filter((sort) => !sort.field.startsWith('cf:')))
    const encryptedFieldNames = await resolveEncryptedFieldNames(
      encryptionService,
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
      encryptionService != null
      && requestedFields != null
      && !requestedFields.includes('tenant_id')
      && !requestedFields.includes('tenantId')
      && (encryptedFieldNames === null || encryptedFieldNames.length > 0)
      && await this.columnExists(table, 'tenant_id')
    const injectsIdForDecrypt =
      encryptionService != null
      && requestedFields != null
      && !requestedFields.includes('id')
      && (encryptedFieldNames === null || encryptedFieldNames.length > 0)
      && await this.columnExists(table, 'id')
    const injectsOrganizationIdForCfStrip =
      opts.includeCustomFields === true
      && requestedFields != null
      && !requestedFields.includes('organization_id')
      && await this.columnExists(table, 'organization_id')

    const tenantId = opts.tenantId
    const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_]/g, '_')

    type BuiltQuery = {
      builder: AnyBuilder
      hasJoinedAggregates: boolean
      cfJsonAliases: Set<string>
      cfMultiAliasByAlias: Map<string, string>
      cfSortAliases: string[]
      resolvedCustomFieldDefinitions: ResolvedCustomFieldDefinitions | undefined
    }

    // Builds the fully-scoped query from a fresh root. `projection: 'full'` reproduces
    // today's complete selection (base fields + CF projections + extension joins).
    // `projection: 'sortKeys'` selects only `id` + the sort columns — the slim phase-1
    // candidate scan used when `requiresPlaintextSort`. `projection: 'count'` carries
    // scope + filters only: projection joins (CF defs/values, extensions) are omitted
    // and cf filters are expressed as correlated EXISTS semi-joins, so nothing can
    // multiply base rows and a LIMIT above the query is an enforceable bound.
    // Re-running the WHERE/JOIN logic per projection is cheap: every `columnExists`
    // check is memoized on the module-scoped `columnExistsCache`, so later passes
    // hit no extra DB calls.
    const buildQuery = async (projection: 'full' | 'sortKeys' | 'count'): Promise<BuiltQuery> => {
      const isSortKeysProjection = projection === 'sortKeys'
      const isCountProjection = projection === 'count'
      let q: AnyBuilder = db.selectFrom(table as any)

      // Tenant/org/soft-delete scope
      if (!skipAutoScope && orgScope && await this.columnExists(table, 'organization_id')) {
        q = this.applyOrganizationScope(q, qualify('organization_id'), orgScope)
      }
      if (!skipAutoScope && await this.columnExists(table, 'tenant_id')) {
        q = q.where(qualify('tenant_id'), '=', opts.tenantId)
      }
      if (!opts.withDeleted && await this.columnExists(table, 'deleted_at')) {
        q = q.where(qualify('deleted_at'), 'is', null)
      }
      const rootAccessPredicate = rowAccess?.rootPredicate(table) ?? null
      if (rootAccessPredicate) q = q.where(rootAccessPredicate)

      for (const filter of regularBaseFilters) {
        if (filter.op === 'accent_search') {
          const payload = filter.value as AccentSearchPredicate
          q = q.where(buildAccentSearchPredicate(payload.columns, payload.term, baseTableQualifier))
          continue
        }
        const fieldName = String(filter.field)
        let qualified = filter.qualified ?? null
        if (!qualified) {
          const column = await this.resolveBaseColumn(table, fieldName)
          if (!column) {
            q = this.applyIndexDocFilter(q, {
              entity: String(entity),
              field: fieldName,
              op: filter.op,
              value: filter.value,
              recordIdColumn,
              recordIdIsUuid: baseIdIsUuid,
              tenantId: opts.tenantId ?? null,
              organizationScope: orgScope,
              withDeleted: opts.withDeleted === true,
              searchActive,
              searchConfig,
              knownEncrypted: isKnownEncryptedLikeField(fieldName),
              bypassPlaintext: isBasePlaintextPolicyBypass(fieldName),
              isLongText: isLongTextField(fieldName),
              compactContext: compactTokenContext,
            })
            continue
          }
          qualified = qualify(column)
        }
        q = applyFilterOp(q, qualified, filter.op, filter.value, fieldName)
      }

      // OR-grouped filters: AND within each group (one $or disjunct), OR between groups.
      // Resolution happens here (it needs async column lookups); the WHERE itself is
      // applied further down, once the cf:* value expressions exist — an OR group may
      // contain custom-field leaves whose SQL is only available then (#5039).
      type ResolvedOrClause =
        | { kind: 'column'; qualified: string; op: NormalizedFilter['op']; value: unknown }
        | { kind: 'doc'; field: string; op: NormalizedFilter['op']; value: unknown }
        | { kind: 'cf'; key: string; op: NormalizedFilter['op']; value: unknown }
        | { kind: 'predicate'; expression: RawBuilder<boolean> }
      const resolvedGroupFilters: ResolvedOrClause[][] = []
      if (orGroupFilters.length > 0 || orGroupCfFilters.length > 0 || groupedJoinPredicates.size > 0) {
        const groups = new Map<string, NormalizedFilter[]>()
        for (const f of [...orGroupFilters, ...orGroupCfFilters]) {
          const group = groups.get(f.orGroup!) ?? []
          group.push(f as NormalizedFilter)
          groups.set(f.orGroup!, group)
        }
        for (const groupId of groupedJoinPredicates.keys()) {
          if (!groups.has(groupId)) groups.set(groupId, [])
        }
        for (const [groupId, groupFilters] of groups) {
          const predicate = groupedJoinPredicates.get(groupId)
          const resolved: ResolvedOrClause[] = predicate ? [{ kind: 'predicate', expression: predicate }] : []
          for (const filter of groupFilters) {
            if (filter.op === 'accent_search') {
              const payload = filter.value as AccentSearchPredicate
              resolved.push({
                kind: 'predicate',
                expression: buildAccentSearchPredicate(payload.columns, payload.term, baseTableQualifier),
              })
              continue
            }
            const field = String(filter.field)
            if (field.startsWith('cf:')) {
              resolved.push({ kind: 'cf', key: field.slice(3), op: filter.op, value: filter.value })
              continue
            }
            const column = await this.resolveBaseColumn(table, field)
            if (column) {
              resolved.push({ kind: 'column', qualified: qualify(column), op: filter.op, value: filter.value })
            } else {
              // Field is not a base column — for custom-entity records it lives in
              // entity_indexes.doc. Build an EXISTS sub-filter so `$or` searches
              // across doc fields resolve instead of being silently dropped (#3229).
              resolved.push({ kind: 'doc', field, op: filter.op, value: filter.value })
            }
          }
          if (resolved.length > 0) resolvedGroupFilters.push(resolved)
        }
      }

      q = await applyJoinFilters({
        db,
        baseTable: table,
        builder: q,
        joinMap,
        joinFilters,
        aliasTables,
        qualifyBase: (column) => qualify(column),
        applyAliasScope: (builder, alias) => applyAliasScopes(builder, alias),
        applyFilterOp: (builder, column, op, value) => applyFilterOp(builder, column, op, value),
        applyJoinFilterOp,
        columnExists: (tbl, column) => this.columnExists(tbl, column),
      })

      // Selection (base columns only here; cf:* handled later)
      if (isCountProjection) {
        // The caller owns the count query's SELECT (a constant inside the
        // bounded subquery, or the aggregate itself when the cap is off).
      } else if (isSortKeysProjection) {
        q = q.select(sql.ref(qualify('id')).as('id'))
        if (await this.columnExists(table, 'tenant_id')) {
          q = q.select(sql.ref(qualify('tenant_id')).as('tenant_id'))
        }
        if (await this.columnExists(table, 'organization_id')) {
          q = q.select(sql.ref(qualify('organization_id')).as('organization_id'))
        }
        for (const field of plainSortFields) {
          q = q.select(sql.ref(qualify(field)).as(field))
        }
      } else if (opts.fields && opts.fields.length) {
        const cols = new Set(opts.fields.filter((f) => !f.startsWith('cf:')))
        if (requiresPlaintextSort) {
          for (const field of encryptedSortFields) cols.add(field)
        }
        if (injectsTenantIdForDecrypt) cols.add('tenant_id')
        if (injectsIdForDecrypt) cols.add('id')
        if (injectsOrganizationIdForCfStrip) {
          cols.add('organization_id')
        }
        for (const c of cols) {
          // Qualify and alias to base names to avoid ambiguity
          q = q.select(sql.ref(qualify(c)).as(c))
        }
      } else {
        // Default to selecting only base table columns to avoid ambiguity when joining
        q = q.select(sql`${sql.ref(table)}.*`.as('__all'))
      }

      // Resolve which custom fields to include
      const cfSourcesResult = this.configureCustomFieldSources(q, table, entity, db, opts, qualify, !isCountProjection)
      q = cfSourcesResult.builder
      const cfSources = cfSourcesResult.sources
      const entityIdToSource = new Map<string, ResolvedCustomFieldSource>()
      for (const source of cfSources) {
        entityIdToSource.set(String(source.entityId), source)
      }
      const requestedCustomFieldKeys = (projection === 'full' && Array.isArray(opts.includeCustomFields))
        ? opts.includeCustomFields.map((key) => String(key))
        : []
      const cfKeys = new Set<string>()
      const keySource = new Map<string, ResolvedCustomFieldSource>()
      // Custom-field definition index threaded onto the result so the CRUD factory
      // can decorate list rows without reloading definitions from the DB (#2133).
      // Output-only — never resolved for the slim sortKeys projection.
      let resolvedCustomFieldDefinitions: ResolvedCustomFieldDefinitions | undefined
      // Explicit in fields/filters
      if (projection === 'full') {
        for (const f of (opts.fields || [])) {
          if (typeof f === 'string' && f.startsWith('cf:')) cfKeys.add(f.slice(3))
        }
      }
      for (const f of cfFilters) {
        if (typeof f.field === 'string' && f.field.startsWith('cf:')) cfKeys.add(f.field.slice(3))
      }
      // A `cf:` sort needs the same joins and value expression as a `cf:` field or
      // filter: the sort loop below orders by an aggregated alias that only exists
      // once the key reached `cfKeys`. Without this, a sort-only custom-field query
      // emitted `ORDER BY "cf_<key>"` against a column it never selected (#5521).
      // The count shape never sorts, so it stays out of this.
      if (!isCountProjection) {
        for (const s of (opts.sort || [])) {
          if (typeof s.field === 'string' && s.field.startsWith('cf:')) cfKeys.add(s.field.slice(3))
        }
      }
      if (!isSortKeysProjection) for (const key of requestedCustomFieldKeys) cfKeys.add(key)
      const expandsCustomFieldProjection = projection === 'full' && opts.includeCustomFields === true
      const cfDefOrgCandidates = resolveCustomFieldQueryOrganizationScope(opts.organizationIds, opts.organizationId ?? null)
      if (expandsCustomFieldProjection || cfFilters.some((filter) => filter.op === 'not_ilike')) {
        if (entityIdToSource.size > 0) {
          const entityIdList = Array.from(entityIdToSource.keys())
          const entityOrder = new Map<string, number>()
          entityIdList.forEach((id, idx) => entityOrder.set(id, idx))
          const rows = await db
            .selectFrom('custom_field_defs' as any)
            .select([
              'key' as any,
              'entity_id' as any,
              'config_json' as any,
              'kind' as any,
              'organization_id' as any,
              'tenant_id' as any,
              'updated_at' as any,
              'deleted_at' as any,
            ])
            .where('entity_id' as any, 'in', entityIdList)
            .where((expression: import('kysely').ExpressionBuilder<Record<string, Record<string, unknown>>, string>) =>
              expandsCustomFieldProjection ? expression.val(true) : expression('key', 'in', [...cfKeys]))
            .where('is_active' as any, '=', true)
            .where((eb: any) => eb.or([
              eb('tenant_id' as any, '=', tenantId),
              eb('tenant_id' as any, 'is', null),
            ]))
            .where((eb: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) => cfDefOrgCandidates == null
              ? eb.val(true)
              : cfDefOrgCandidates.length
                ? eb.or([
                    eb('organization_id', 'is', null),
                    eb('organization_id', 'in', cfDefOrgCandidates),
                  ])
                : eb('organization_id', 'is', null))
            .execute() as Array<{
              key: string
              entity_id: string
              config_json: unknown
              kind: string
              organization_id: string | null
              tenant_id: string | null
              updated_at: Date | string | number | null
              deleted_at: Date | string | number | null
            }>
          // Build the decoration index from the same rows, scoped exactly like the
          // factory's loadCustomFieldDefinitionIndex (tenant + is_active already
          // applied in SQL; org + soft-delete applied in the shared builder).
          const scopedRows = rows.filter((row) =>
            isCustomFieldDefinitionInOrganizationScope(row.organization_id, cfDefOrgCandidates))
          const orgCandidates = cfDefOrgCandidates ?? Array.from(new Set(
            scopedRows
              .map((row) => (row.organization_id == null ? null : String(row.organization_id)))
              .filter((id): id is string => typeof id === 'string' && id.length > 0),
          ))
          const definitionRows: CustomFieldDefinitionRow[] = scopedRows.map((row) => ({
            key: String(row.key),
            entityId: String(row.entity_id),
            kind: row.kind == null ? null : String(row.kind),
            configJson: row.config_json,
            organizationId: row.organization_id == null ? null : String(row.organization_id),
            tenantId: row.tenant_id == null ? null : String(row.tenant_id),
            deletedAt: row.deleted_at ?? null,
            updatedAt: row.updated_at ?? null,
          }))
          if (expandsCustomFieldProjection) {
            resolvedCustomFieldDefinitions = {
              index: buildCustomFieldDefinitionIndexFromRows(definitionRows, { organizationIds: orgCandidates }),
              entityIds: entityIdList,
              tenantId: tenantId ?? null,
              organizationIds: orgCandidates,
            }
          }
          type ScoredCustomFieldRow = {
            key: string
            entityId: string
            kind: string
            config: Record<string, unknown>
          }
          const sorted: ScoredCustomFieldRow[] = scopedRows.map((row) => {
            const raw = row.config_json
            let cfg: Record<string, any> = {}
            if (raw && typeof raw === 'string') {
              try { cfg = JSON.parse(raw) } catch { cfg = {} }
            } else if (raw && typeof raw === 'object') {
              cfg = raw as Record<string, any>
            }
            return {
              key: String(row.key),
              entityId: String(row.entity_id),
              kind: String(row.kind || ''),
              config: cfg,
            }
          })
          sorted.sort((a, b) => {
            const ai = entityOrder.get(a.entityId) ?? Number.MAX_SAFE_INTEGER
            const bi = entityOrder.get(b.entityId) ?? Number.MAX_SAFE_INTEGER
            if (ai !== bi) return ai - bi
            return a.key.localeCompare(b.key)
          })
          const selectedSources = new Map<string, { source: ResolvedCustomFieldSource; score: number; penalty: number; entityIndex: number }>()
          for (const row of sorted) {
            if (!expandsCustomFieldProjection && !cfKeys.has(row.key)) continue
            if (opts.authorizedCustomFields && !opts.authorizedCustomFields[row.entityId]?.includes(row.key)) continue
            const source = entityIdToSource.get(row.entityId)
            if (!source) continue
            const cfg = row.config || {}
            const entityIndex = entityOrder.get(row.entityId) ?? Number.MAX_SAFE_INTEGER
            const scores = computeCustomFieldScore(cfg, row.kind, entityIndex)
            const existing = selectedSources.get(row.key)
            if (!existing || scores.base > existing.score || (scores.base === existing.score && (scores.penalty < existing.penalty || (scores.penalty === existing.penalty && scores.entityIndex < existing.entityIndex)))) {
              selectedSources.set(row.key, { source, score: scores.base, penalty: scores.penalty, entityIndex: scores.entityIndex })
            }
            if (expandsCustomFieldProjection) cfKeys.add(row.key)
          }
          for (const [key, entry] of selectedSources.entries()) {
            keySource.set(key, entry.source)
          }
        }
      }
      const unresolvedKeys = Array.from(cfKeys).filter((key) => !keySource.has(key))
      if (unresolvedKeys.length > 0 && entityIdToSource.size > 0) {
        const rows = await db
          .selectFrom('custom_field_defs' as any)
          .select(['key' as any, 'entity_id' as any, 'organization_id'])
          .where('entity_id' as any, 'in', Array.from(entityIdToSource.keys()))
          .where('key' as any, 'in', unresolvedKeys)
          .where('is_active' as any, '=', true)
          .where((eb: any) => eb.or([
            eb('tenant_id' as any, '=', tenantId),
            eb('tenant_id' as any, 'is', null),
          ]))
          .where((eb: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) => cfDefOrgCandidates == null
            ? eb.val(true)
            : cfDefOrgCandidates.length
              ? eb.or([
                  eb('organization_id', 'is', null),
                  eb('organization_id', 'in', cfDefOrgCandidates),
                ])
              : eb('organization_id', 'is', null))
          .execute() as Array<{ key: string; entity_id: string; organization_id: string | null }>
        for (const row of rows) {
          if (!isCustomFieldDefinitionInOrganizationScope(row.organization_id, cfDefOrgCandidates)) continue
          const source = entityIdToSource.get(String(row.entity_id))
          if (!source || (opts.authorizedCustomFields && !opts.authorizedCustomFields[String(row.entity_id)]?.includes(row.key))) continue
          if (!keySource.has(row.key)) keySource.set(row.key, source)
        }
      }

      // A `cf:` sort needs to know the field's declared `kind` so the ORDER BY
      // expression can cast numeric kinds instead of ordering by jsonb text
      // (#5674). Org-scoped beats tenant-wide beats global for the same key —
      // a same-key definition from an unrelated organization in the tenant
      // never gets to decide the kind (#5674 review).
      const cfSortKeys = Array.from(new Set(
        resolvedSorts.filter((sort) => sort.field.startsWith('cf:')).map((sort) => sort.field.slice(3))
      ))
      const cfSortKinds = new Map<string, string>()
      if (cfSortKeys.length > 0) {
        // `includeCustomFields === true` already resolved every definition for
        // these entities into `resolvedCustomFieldDefinitions` above — reuse it
        // instead of a second `custom_field_defs` round trip (#5674 review).
        const keysNeedingQuery: string[] = []
        for (const key of cfSortKeys) {
          const kind = resolvedCustomFieldDefinitions
            ? pickCfSortKind(resolvedCustomFieldDefinitions.index.get(normalizeDefinitionKey(key)))
            : null
          if (kind) cfSortKinds.set(key, kind)
          else keysNeedingQuery.push(key)
        }
        if (keysNeedingQuery.length > 0) {
          const sortEntityIds = Array.from(new Set(
            keysNeedingQuery
              .map((key) => keySource.get(key)?.entityId)
              .filter((id): id is EntityId => Boolean(id))
              .map((id) => String(id))
          ))
          if (sortEntityIds.length > 0) {
            const cfSortOrgCandidates = resolveCfDefIndexOrgCandidates(opts.organizationIds, opts.organizationId ?? null)
            const kindRows = await db
              .selectFrom('custom_field_defs' as any)
              .select(['key' as any, 'kind' as any, 'organization_id' as any, 'tenant_id' as any])
              .where('entity_id' as any, 'in', sortEntityIds)
              .where('key' as any, 'in', keysNeedingQuery)
              .where('is_active' as any, '=', true)
              .where((eb: any) => eb.or([
                eb('tenant_id' as any, '=', tenantId),
                eb('tenant_id' as any, 'is', null),
              ]))
              .where((eb: any) => cfSortOrgCandidates.length
                ? eb.or([
                    eb('organization_id' as any, 'is', null),
                    eb('organization_id' as any, 'in', cfSortOrgCandidates),
                  ])
                : eb('organization_id' as any, 'is', null))
              .execute() as Array<{ key: string; kind: string | null; organization_id: string | null; tenant_id: string | null }>
            const winners = new Map<string, { kind: string; specificity: number }>()
            for (const row of kindRows) {
              if (!row.kind) continue
              const specificity = row.organization_id != null ? 2 : row.tenant_id != null ? 1 : 0
              const existing = winners.get(row.key)
              if (!existing || specificity >= existing.specificity) winners.set(row.key, { kind: row.kind, specificity })
            }
            for (const [key, entry] of winners) cfSortKinds.set(key, entry.kind)
          }
        }
      }

      const cfValueExprByKey: Record<string, RawBuilder<string | null>> = {}
      const cfSelectedAliases: string[] = []
      const cfJsonAliases = new Set<string>()
      const cfMultiAliasByAlias = new Map<string, string>()
      const cfSortAliases: string[] = []
      for (const key of cfKeys) {
        const source = keySource.get(key)
        if (!source) continue
        // The count shape never joins defs/values — cf filters are applied as
        // correlated EXISTS semi-joins below, so no join can multiply base rows.
        if (isCountProjection) continue
        const entityIdForKey = source.entityId
        const recordIdExpr = source.recordIdExpr
        const sourceAliasSafe = sanitize(source.alias || 'src')
        const keyAliasSafe = sanitize(key)
        const defAlias = `cfd_${sourceAliasSafe}_${keyAliasSafe}`
        const valAlias = `cfv_${sourceAliasSafe}_${keyAliasSafe}`
        // Join definitions for kind resolution
        q = q.leftJoin(`custom_field_defs as ${defAlias}` as any, (jb: any) =>
          jb.on(`${defAlias}.entity_id`, '=', String(entityIdForKey))
            .on(`${defAlias}.key`, '=', key)
            .on(`${defAlias}.is_active`, '=', true)
            .on((eb: any) => eb.or([
              eb(`${defAlias}.tenant_id`, '=', tenantId),
              eb(`${defAlias}.tenant_id`, 'is', null),
            ]))
        )
        // Join values with record match
        q = q.leftJoin(`custom_field_values as ${valAlias}` as any, (jb: any) =>
          jb.on(`${valAlias}.entity_id`, '=', String(entityIdForKey))
            .on(`${valAlias}.field_key`, '=', key)
            .onRef(`${valAlias}.record_id`, '=', recordIdExpr as any)
            .on((eb: any) => eb.or([
              eb(`${valAlias}.tenant_id`, '=', tenantId),
              eb(`${valAlias}.tenant_id`, 'is', null),
            ]))
        )
        // Force a common SQL type across branches to avoid Postgres CASE type conflicts
        const caseExpr = sql<string | null>`CASE ${sql.ref(`${defAlias}.kind`)}
             WHEN 'integer' THEN (${sql.ref(`${valAlias}.value_int`)})::text
             WHEN 'float' THEN (${sql.ref(`${valAlias}.value_float`)})::text
             WHEN 'boolean' THEN (${sql.ref(`${valAlias}.value_bool`)})::text
             WHEN 'multiline' THEN (${sql.ref(`${valAlias}.value_multiline`)})::text
             ELSE (${sql.ref(`${valAlias}.value_text`)})::text
           END`
        cfValueExprByKey[key] = caseExpr
        const alias = sanitize(`cf:${key}`)
        // Project as aggregated to avoid duplicates when multi values exist
        if (!isSortKeysProjection && ((opts.fields || []).includes(`cf:${key}`) || opts.includeCustomFields === true || (requestedCustomFieldKeys.length > 0 && requestedCustomFieldKeys.includes(key)))) {
          const multiAlias = `${alias}__is_multi`
          const isMultiExpr = sql<boolean>`bool_or(coalesce((${sql.ref(`${defAlias}.config_json`)}->>'multi')::boolean, false))`
          const aggregatedArray = sql<unknown>`array_remove(array_agg(DISTINCT ${caseExpr}), NULL)`
          const projExpr = sql<unknown>`CASE WHEN ${isMultiExpr}
                  THEN to_jsonb(${aggregatedArray})
                  ELSE to_jsonb(max(${caseExpr}))
             END`
          q = q.select(projExpr.as(alias))
          q = q.select(isMultiExpr.as(multiAlias))
          cfSelectedAliases.push(alias)
          cfJsonAliases.add(alias)
          cfMultiAliasByAlias.set(alias, multiAlias)
        }
      }

      if (cfFilters.some((filter) => filter.op === 'not_ilike' && (
        !keySource.has(filter.field.slice(3)) || (!isCountProjection && !cfValueExprByKey[filter.field.slice(3)])
      ))) {
        throw new TypeError('[internal] QueryEngine: custom-field text negation requires a resolved field source')
      }

      // Apply cf:* filters (on raw expressions; as EXISTS semi-joins for the count
      // shape). OR-grouped ones are excluded here and combined with their
      // disjunct's other leaves right below.
      for (const f of regularCfFilters) {
        if (!f.field.startsWith('cf:')) continue
        const key = f.field.slice(3)
        const filterSource = keySource.get(key)
        if (!filterSource) {
          if (opts.authorizedCustomFields) q = q.where(sql<boolean>`false`)
          continue
        }
        const expr = cfValueExprByKey[key]
        if (!isCountProjection && !expr) continue
        if ((f.op === 'like' || f.op === 'ilike') && searchActive && typeof f.value === 'string' && !isCfPlaintextPolicyBypass(f.field)) {
          const tokens = tokenizeQueryForField(String(f.value), searchConfig, { isLongText: isLongTextField(f.field) })
          const hashes = tokens.hashes
          if (hashes.length) {
            const result = this.applySearchTokens(q, {
              entity: String(entity),
              field: f.field,
              hashes,
              recordIdColumn,
              recordIdIsUuid: baseIdIsUuid,
              tenantId: opts.tenantId ?? null,
              organizationScope: orgScope,
              tokens: tokens.tokens,
              compactContext: compactTokenContext,
            })
            this.logSearchDebug('search:cf-filter', {
              entity: String(entity),
              field: f.field,
              tokens: tokens.tokens,
              hashes,
              applied: result.applied,
              tenantId: opts.tenantId ?? null,
              organizationScope: orgScope,
            })
            if (result.applied) {
              q = result.builder
              continue
            }
          } else {
            this.logSearchDebug('search:cf-skip-empty-hashes', {
              entity: String(entity),
              field: f.field,
              value: f.value,
            })
            if (encryptedCustomFieldKeys === null || encryptedCustomFieldKeys.has(key)) {
              q = q.where(sql<boolean>`false`)
              continue
            }
          }
        }
        if (isCountProjection || cfOpNeedsValueSetPredicate(f.op)) {
          q = this.applyCfValueExistsFilter(q, {
            source: filterSource,
            qualify,
            tenantId: tenantId ?? null,
            key,
            op: f.op,
            value: f.value,
          })
          continue
        }
        q = f.op === 'noverlap'
          ? q.where(sql<boolean>`false`)
          : this.applyColumnOp(q, expr, f.op, f.value)
      }

      // OR groups are applied here, after the cf:* value expressions exist, so a
      // disjunct mixing base/doc and custom-field leaves is united rather than
      // intersected. A cf leaf whose key resolved no value expression yields no
      // predicate and is dropped; a disjunct left empty by that is dropped too,
      // because an empty AND would read as TRUE and widen the result.
      //
      // Known limitation, shared with the `doc` clause kind above: a leaf inside an OR
      // group compares against the stored value directly and does not route `like` /
      // `ilike` through the search-token index the way the ungrouped path does. On a
      // field covered by an encryption map such a leaf therefore compares against
      // ciphertext and will not match.
      //
      // This also means the #5803 plaintext-containment split (lib/search/containment) does not
      // apply here: `buildColumnOpExpression` below keeps a multi-word `like`/`ilike` leaf as one
      // literal pattern, so an OR-grouped search (e.g. `customers/api/people`'s multi-field
      // fallback) loses word-order independence on Basic while the Hybrid engine's OR groups
      // apply the split. Pre-existing divergence between the two engines; not tracked by an issue.
      //
      // The count shape never populates cfValueExprByKey (it joins no cf tables), so
      // its applicability test is key resolution itself — the same condition that
      // gates the full shape's expression map — and a cf leaf compiles to a
      // correlated EXISTS instead of a value-expression comparison. Dropping it
      // instead would narrow the OR and undercount relative to the display query.
      const cfLeafApplicable = (key: string): boolean =>
        isCountProjection ? keySource.has(key) : Boolean(cfValueExprByKey[key])
      const applicableGroupFilters = resolvedGroupFilters
        .map((group) => group.filter((rf) => rf.kind !== 'cf' || opts.authorizedCustomFields || cfLeafApplicable(rf.key)))
        .filter((group) => group.length > 0)
      if (applicableGroupFilters.length > 0) {
        q = q.where((eb: any) => {
          const disjuncts = applicableGroupFilters.map((group) => {
            const parts = group.map((rf) => {
              if (rf.kind === 'predicate') return rf.expression
              if (rf.kind === 'column') return this.buildColumnOpExpression(eb, rf.qualified, rf.op, rf.value)
              if (rf.kind === 'cf') {
                if (!cfLeafApplicable(rf.key)) return sql<boolean>`false`
                if (isCountProjection || cfOpNeedsValueSetPredicate(rf.op)) {
                  return this.buildCfValueExistsExpression(eb, {
                    source: keySource.get(rf.key)!,
                    qualify,
                    tenantId: tenantId ?? null,
                    key: rf.key,
                    op: rf.op,
                    value: rf.value,
                  })
                }
                if (rf.op === 'noverlap') return sql<boolean>`false`
                return this.buildColumnOpExpression(eb, cfValueExprByKey[rf.key], rf.op, rf.value)
              }
              return this.buildIndexDocOpExpression(eb, {
                entity: String(entity),
                field: rf.field,
                op: rf.op,
                value: rf.value,
                recordIdColumn,
                tenantId: opts.tenantId ?? null,
                organizationScope: orgScope,
                withDeleted: opts.withDeleted === true,
              })
            })
            return parts.length === 1 ? parts[0] : eb.and(parts)
          })
          return disjuncts.length === 1 ? disjuncts[0] : eb.or(disjuncts)
        })
      }

      // Entity extensions joins (no selection yet; enables future filters/projections).
      // Projection-only, so the count shape omits them.
      if (opts.includeExtensions && !isCountProjection) {
        const { getModules } = await import('@open-mercato/shared/lib/i18n/server')
        const allMods = getModules() as any[]
        const allExts = allMods.flatMap((m) => (m as any).entityExtensions || [])
        const exts = allExts.filter((e: any) => e.base === entity)
        const chosen = Array.isArray(opts.includeExtensions)
          ? exts.filter((e: any) => (opts.includeExtensions as string[]).includes(e.extension))
          : exts
        for (const e of chosen) {
          const [, extName] = (e.extension as string).split(':')
          // Uses the SAME derivation as every other table-name fallback in this file
          // (`pluralizeBaseName`, also called at the resolveEntityTableName sites above)
          // rather than a separate inline one. The inline version handled only `+s`, so
          // `example_customer_priority` derived `example_customer_prioritys` against the
          // real `example_customer_priorities`. Behaviour is unchanged for every name that
          // does not end in `y`; `table` below remains the escape hatch for irregular
          // plurals no guesser can win (`person` → `people`).
          const derivedTable = pluralizeBaseName(extName)
          const extTable = isPlainTableIdentifier(e.table) ? e.table : derivedTable
          const alias = `ext_${sanitize(extName)}`
          q = q.leftJoin(`${extTable} as ${alias}` as any, (jb: any) =>
            jb.onRef(`${alias}.${e.join.extensionKey}`, '=', `${table}.${e.join.baseKey}`)
          )
        }
      }

      // Sorting: base fields and cf:* (a dedicated scalar alias, never the jsonb
      // projection alias — ordering by `to_jsonb(...)` compares arrays after every
      // scalar string regardless of contents, and a numeric kind must cast to
      // numeric instead of ordering the text CASE expression lexicographically (#5674)).
      let needsIdTiebreak = false
      // Deduplicate if we joined CFs or extensions by grouping on base id. The count
      // shape has neither, and must stay barrier-free for its LIMIT to bind.
      const hasJoinedAggregates = !isCountProjection && (
        (opts.includeExtensions && (Array.isArray(opts.includeExtensions) ? (opts.includeExtensions.length > 0) : true)) ||
        Object.keys(cfValueExprByKey).length > 0
      )
      const preferredIdOrder = !isCountProjection && !requiresPlaintextSort && Array.isArray(opts.preferredIdOrder) && opts.preferredIdOrder.length > 0
        ? opts.preferredIdOrder
        : null
      const preferredSearchOrder = !isCountProjection && !requiresPlaintextSort && !preferredIdOrder
        && validatedPreferredSearchOrder && validatedPreferredSearchOrder.term.trim().length > 0
        ? validatedPreferredSearchOrder
        : null
      if (preferredIdOrder) {
        q = q.leftJoin(
          sql`unnest(${sql.val(preferredIdOrder)}::text[]) WITH ORDINALITY AS _om_id_order(_id, _pos)` as any,
          (join: any) => join.on(sql`_om_id_order._id = (${sql.ref(qualify('id'))})::text`),
        )
        q = q.orderBy(hasJoinedAggregates ? sql`min(_om_id_order._pos) asc nulls last` : sql`_om_id_order._pos asc nulls last`)
        q = q.orderBy(qualify('id'), 'asc' as any)
      } else if (preferredSearchOrder) {
        const { rankExpr, tiebreakExpr } = buildSearchRelevanceOrderExpressions(preferredSearchOrder, qualify, {
          wrapAggregate: hasJoinedAggregates,
        })
        q = q.orderBy(rankExpr, 'asc' as any)
        q = q.orderBy(tiebreakExpr, 'asc' as any)
        q = q.orderBy(qualify('id'), 'asc' as any)
      } else {
        for (const s of isCountProjection ? [] : resolvedSorts) {
          if (s.field.startsWith('cf:')) {
            const key = s.field.slice(3)
            const sortAlias = sanitize(`cf:${key}__sort`)
            if (!cfSortAliases.includes(sortAlias)) {
              const source = keySource.get(key)
              const kind = cfSortKinds.get(key)
              let sortExpr: RawBuilder<unknown> | null = null
              if (source && kind && NUMERIC_CF_SORT_KINDS.has(kind)) {
                const sourceAliasSafe = sanitize(source.alias || 'src')
                const keyAliasSafe = sanitize(key)
                const valAlias = `cfv_${sourceAliasSafe}_${keyAliasSafe}`
                const numericColumn = kind === 'integer' ? 'value_int' : 'value_float'
                sortExpr = sql<string | null>`max((${sql.ref(`${valAlias}.${numericColumn}`)})::numeric)`
              } else {
                const expr = cfValueExprByKey[key]
                if (expr) sortExpr = sql<string | null>`max(${expr})`
              }
              if (sortExpr) {
                q = q.select(sortExpr.as(sortAlias))
                cfSortAliases.push(sortAlias)
              }
            }
            // Only order by an alias the query actually selects. A key that resolved
            // to no expression is dropped rather than emitted as an unselected alias,
            // which is what the base-column branch below already does when
            // `resolveBaseColumn` returns null.
            if (!requiresPlaintextSort && cfSortAliases.includes(sortAlias)) {
              const direction = sql.raw((s.dir ?? 'asc') === 'desc' ? 'desc' : 'asc')
              q = q.orderBy(sql`${sql.ref(sortAlias)} ${direction} NULLS LAST`)
              needsIdTiebreak = true
            }
          } else {
            if (!requiresPlaintextSort) {
              q = q.orderBy(resolveBaseSortExpression(s, qualify), s.dir ?? 'asc')
              needsIdTiebreak = s.field !== 'id' || Boolean(s.fallbackFields?.length)
            }
          }
        }
        // Stable tiebreak so ties (or NULLs) don't reorder arbitrarily across pages
        // (#5674). Only appended when a sort term actually made it into the ORDER
        // BY — an entirely unresolved cf sort must stay a no-op, not gain an
        // incidental `id` ordering the caller never asked for.
        if (needsIdTiebreak) {
          q = q.orderBy(qualify('id'), 'asc' as any)
        }
      }

      if (hasJoinedAggregates) {
        q = q.groupBy(`${table}.id`)
      }

      return { builder: q, hasJoinedAggregates, cfJsonAliases, cfMultiAliasByAlias, cfSortAliases, resolvedCustomFieldDefinitions }
    }

    // Pagination
    const page = opts.page?.page ?? 1
    const pageSize = opts.page?.pageSize ?? 20

    const {
      builder: qFull,
      hasJoinedAggregates,
      cfJsonAliases,
      cfMultiAliasByAlias,
      cfSortAliases,
      resolvedCustomFieldDefinitions,
    } = await buildQuery('full')

    // The count is built independently of the display query (the `'count'`
    // projection): scope + filters only, cf filters as correlated EXISTS
    // semi-joins, no projection joins. Nothing can multiply base rows, so
    // `count(*)` needs no DISTINCT (completing #2227) and — when the cap is
    // active — the LIMIT sits on a row-producing inner query with no
    // aggregate/sort barrier below it, so it actually bounds the scan.
    const prepareCount = async () => {
      const countCap = resolveListCountCap()
      const { builder: countShape } = await buildQuery('count')
      const probe = countCap !== null
        ? db.selectFrom(countShape.select(sql<number>`1`.as('one')).limit(countCap + 1).as('om_count_probe') as any)
        : countShape
      const countQuery = probe.select(sql<string>`count(*)`.as('count'))
      const run = async () => {
        const countRow = await countQuery.executeTakeFirst() as { count: unknown } | undefined
        return Number(countRow?.count ?? 0)
      }
      const result = (probed: number): { total: number; warning?: ListCountCapWarning } => {
        if (countCap !== null && probed > countCap) {
          return { total: countCap, warning: { entity, cap: countCap } }
        }
        return { total: probed }
      }
      return { countQuery, run, result }
    }
    const count = rowsOnly && !requiresPlaintextSort && !opts.forceCustomEntityStorage ? null : await prepareCount()
    // An uncorrelated scalar retains the independent capped probe and its row-access
    // predicates. An empty page has no scalar to read, so execute the same probe alone.
    const inlineCount = count && opts.inlineListCount && !requiresPlaintextSort && !rowsOnly ? count : null
    let counted = count && !inlineCount ? count.result(await count.run()) : null

    const svc = encryptionService
    const activeDecryptTrx = this.getActiveTransaction()
    const decryptPayload = svc?.decryptEntityPayload?.bind(svc) ?? null

    const refusalTally = new DecryptRefusalTally()
    const resolveRowScope = (item: ResultRow) =>
      resolveRowDecryptScope(item, { tenantId: opts.tenantId, organizationId: fallbackOrgId }, refusalTally)

    const decryptRow = async (item: ResultRow): Promise<ResultRow> => {
      if (!decryptPayload) return item
      const decision = resolveRowScope(item)
      if (!decision.decrypt) return item
      try {
        const decrypted = activeDecryptTrx
          ? await decryptPayload(entity, item, decision.tenantId, decision.organizationId, { em: this.em, trx: activeDecryptTrx })
          : await decryptPayload(entity, item, decision.tenantId, decision.organizationId)
        return { ...item, ...decrypted }
      } catch (err) {
        if (isEncryptionUnavailableError(err)) throw err
        logger.error('Error decrypting entity payload', { err })
        return item
      }
    }

    const reportDecryptRefusals = () => {
      if (refusalTally.refused === 0) return
      logger.warn(DECRYPT_REFUSAL_LOG_MESSAGE, refusalTally.toLogContext(String(entity)))
    }

    const normalizeCfJsonAliases = (rows: ResultRow[]) => {
      if (cfJsonAliases.size === 0) return
      for (const row of rows) {
        for (const alias of cfJsonAliases) {
          const multiAlias = cfMultiAliasByAlias.get(alias)
          const isMulti = multiAlias ? Boolean(row[multiAlias]) : false
          let raw = row[alias]
          if (typeof raw === 'string') {
            try { raw = JSON.parse(raw) } catch { /* ignore malformed json */ }
          }
          if (isMulti) {
            if (raw == null) row[alias] = []
            else if (Array.isArray(raw)) row[alias] = raw
            else row[alias] = [raw]
          } else {
            if (Array.isArray(raw)) row[alias] = raw.length > 0 ? raw[0] : null
            else row[alias] = raw
          }
          if (multiAlias) delete row[multiAlias]
        }
      }
    }

    // The `cf:<key>__sort` alias exists only to give a `cf:` sort's ORDER BY
    // something to reference (and, for a numeric kind, to host the cast) — it
    // is never a requested output field. Strip it before rows leave this
    // function so it doesn't leak into API responses as a phantom custom field
    // `<key>__sort` (unlike `__is_multi`, which `normalizeCfJsonAliases`
    // already deletes) (#5674 review).
    const stripCfSortAliases = (rows: ResultRow[]) => {
      if (cfSortAliases.length === 0) return
      for (const row of rows) {
        for (const alias of cfSortAliases) delete row[alias]
      }
    }

    let pagedItems: ResultRow[]
    let encryptedSortRowCapWarning: EncryptedSortRowCapWarning | undefined

    if (requiresPlaintextSort) {
      // Phase 1: slim id+sort-columns candidate scan, decrypt with one decryptor per scope
      // (per row when the service has none), then select the page's ids from all candidates.
      const cap = resolveEncryptedSortMaxRows()
      let qSort = (await buildQuery('sortKeys')).builder
      if (cap !== null) {
        // Probe one row past the cap: truncation is detected from the candidate
        // scan itself, not by comparing against `total` — which may itself be
        // capped (`OM_LIST_COUNT_CAP`) and would then never exceed the sort cap.
        qSort = qSort.limit(cap + 1).orderBy(qualify('id'), 'asc' as any)
      }
      const candidateRowsRaw = await qSort.execute() as ResultRow[]
      const sortTruncated = cap !== null && candidateRowsRaw.length > cap
      const candidateRows = sortTruncated && cap !== null ? candidateRowsRaw.slice(0, cap) : candidateRowsRaw
      const createFieldDecryptor = svc?.createFieldDecryptor?.bind(svc) ?? null
      const decryptedCandidates = !decryptPayload
        ? candidateRows
        : createFieldDecryptor
          ? await decryptSortCandidatesLean(candidateRows, {
            resolveScope: resolveRowScope,
            createDecryptor: (tenantId, organizationId) => activeDecryptTrx
              ? createFieldDecryptor(entity, tenantId, organizationId, { em: this.em, trx: activeDecryptTrx })
              : createFieldDecryptor(entity, tenantId, organizationId),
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
          sortFields: resolvedSorts.map((s) => s.field),
          maxRows: cap,
          totalMatched: counted?.total ?? candidateRowsRaw.length,
        }
      }

      // Phase 2: fetch + decrypt full rows for just the page's ids, then reassemble
      // in phase-1's order (SQL `WHERE id IN (...)` order is unspecified — never
      // trust it for ordering).
      if (pageIds.length === 0) {
        pagedItems = []
      } else {
        const pageRows = await qFull.where(qualify('id'), 'in', pageIds).execute() as ResultRow[]
        normalizeCfJsonAliases(pageRows)
        stripCfSortAliases(pageRows)
        const decryptedPageRows = decryptPayload
          ? await mapWithConcurrency(pageRows, DECRYPT_CONCURRENCY, decryptRow)
          : pageRows
        const byId = new Map(decryptedPageRows.map((row) => [String(row.id), row]))
        pagedItems = pageIds
          .map((id) => byId.get(String(id)))
          .filter((row): row is ResultRow => row != null)
      }
    } else {
      const pageQuery = inlineCount ? qFull.select(inlineCount.countQuery.as(LIST_COUNT_ALIAS)) : qFull
      const dataQuery = pageQuery.limit(pageSize).offset((page - 1) * pageSize)
      const items = readIds && opts.decryptEncryptedFields === false && requestedFields?.length === 1 && requestedFields[0] === 'id'
        ? (await readIds(db, dataQuery, 'id', async () =>
          (await dataQuery.execute() as ResultRow[]).map((row) => row.id).filter((id): id is string => typeof id === 'string')))
          .map((id) => ({ id }))
        : await dataQuery.execute() as ResultRow[]
      if (inlineCount) counted = inlineCount.result(takeListCount(items) ?? await inlineCount.run())
      normalizeCfJsonAliases(items)
      stripCfSortAliases(items)
      pagedItems = decryptPayload
        ? await mapWithConcurrency(items, DECRYPT_CONCURRENCY, decryptRow)
        : items
    }

    reportDecryptRefusals()

    if (injectsTenantIdForDecrypt) {
      for (const row of pagedItems) delete row.tenant_id
    }
    if (injectsIdForDecrypt) {
      for (const row of pagedItems) delete row.id
    }

    if (resolvedCustomFieldDefinitions) {
      const retainedKeys = new Set(
        (opts.fields || [])
          .filter((field) => typeof field === 'string' && field.startsWith('cf:'))
          .map((field) => String(field).slice(3)),
      )
      stripInvisibleCustomFieldKeysFromRecords(
        pagedItems,
        resolvedCustomFieldDefinitions.index,
        fallbackOrgId,
        tenantId ?? null,
        { dropUnknownKeys: true, retainedKeys },
      )
    }
    if (injectsOrganizationIdForCfStrip) {
      for (const row of pagedItems) delete row.organization_id
    }

    const items = pagedItems as unknown as T[]
    if (!counted) return { items, customFieldDefinitions: resolvedCustomFieldDefinitions }

    const { total, warning: listCountCapWarning } = counted
    let queryResult: QueryResult<T> = { items, page, pageSize, total }

    if (encryptedSortRowCapWarning || listCountCapWarning) {
      const meta: QueryResultMeta = {}
      if (encryptedSortRowCapWarning) meta.encryptedSortRowCapWarning = encryptedSortRowCapWarning
      if (listCountCapWarning) meta.listCountCapWarning = listCountCapWarning
      queryResult.meta = meta
    }

    if (resolvedCustomFieldDefinitions) {
      queryResult.customFieldDefinitions = resolvedCustomFieldDefinitions
    }

    if (ciphertextSearchWarnings.length) {
      queryResult.meta = { ...queryResult.meta, ciphertextSearchWarnings }
    }
    return queryResult
    } catch (err) {
      if (
        !retriedSearchTokenMode
        && usedSearchTokens
        && observedSearchTokenModes.size > 0
        && Array.from(observedSearchTokenModes).some((m) => isSearchTokenSchemaMismatchError(err, m))
      ) {
        if ((db as { isTransaction?: boolean }).isTransaction === true) {
          this.searchAvailabilityInstance = null
          invalidateAllSearchTokenSchemaCaches()
          throw err
        }
        const nextMode = await detectSearchTokenStorageMode(db, { forceRefresh: true })
        if (observedSearchTokenModes.size > 1 || !observedSearchTokenModes.has(nextMode)) {
          this.searchAvailabilityInstance = null
          clearSearchTokenDictionaryCache()
          clearSearchTokenPresenceCache()
          return this.queryCore<T>(entity, opts, true, rowsOnly, readIds)
        }
      }
      throw err
    }
  }

  private applyColumnOp(builder: AnyBuilder, column: string | RawBuilder<unknown>, op: string, value: unknown): AnyBuilder {
    switch (op) {
      case 'eq':
        return value === null
          ? builder.where(column as any, 'is', null)
          : builder.where(column as any, '=', value as any)
      case 'ne':
        return value === null
          ? builder.where(column as any, 'is not', null)
          : builder.where(column as any, '!=', value as any)
      case 'gt':
        return builder.where(column as any, '>', value as any)
      case 'gte':
        return builder.where(column as any, '>=', value as any)
      case 'lt':
        return builder.where(column as any, '<', value as any)
      case 'lte':
        return builder.where(column as any, '<=', value as any)
      case 'in':
      case 'nin': {
        const { values, operator, constant } = normalizeMembership(op, value)
        if (constant !== undefined) return builder.where(constant ? sql<boolean>`true` : sql<boolean>`false`)
        const predicate = buildArrayBoundListPredicate(column, op, values)
        return predicate ? builder.where(predicate) : builder.where(column as any, operator, values)
      }
      case 'like':
        return builder.where(column as any, 'like', value as any)
      case 'ilike':
        return builder.where(column as any, 'ilike', value as any)
      case 'not_ilike':
        return builder.where(buildNotIlikePredicate(column, value))
      case 'exists':
        return value
          ? builder.where(column as any, 'is not', null)
          : builder.where(column as any, 'is', null)
      case 'overlap':
        return builder.where(buildArrayColumnOverlapPredicate(column, value))
      case 'noverlap':
        return builder.where(buildArrayColumnNoOverlapPredicate(column, value))
      default:
        return builder
    }
  }

  /**
   * Apply a `cf:*` filter as a correlated EXISTS semi-join over
   * `custom_field_values` (+ `custom_field_defs` for kind-based coercion) —
   * the count shape's equivalent of the projection path's leftJoin + WHERE.
   * A semi-join returns each base row at most once, so the count query needs
   * no DISTINCT or GROUP BY and stays boundable by an outer LIMIT. The projection
   * shape uses it too for the value-set operators (`cfOpNeedsValueSetPredicate`).
   *
   * Predicates satisfied by the *absence* of a value row (`eq null`,
   * `exists: false`) become `NOT EXISTS(value) OR EXISTS(null value)`,
   * matching the leftJoin form where a missing row yields a NULL expression.
   */
  private applyCfValueExistsFilter(
    q: AnyBuilder,
    opts: {
      source: ResolvedCustomFieldSource
      qualify: (column: string) => string
      tenantId: string | null
      key: string
      op: NormalizedFilter['op']
      value: unknown
    },
  ): AnyBuilder {
    return q.where((eb: any) => this.buildCfValueExistsExpression(eb, opts))
  }

  /**
   * Expression-returning core of `applyCfValueExistsFilter`, so a cf leaf
   * inside an OR group can compile to an EXISTS predicate on the count shape
   * instead of being dropped for lacking a `cfValueExprByKey` entry.
   */
  private buildCfValueExistsExpression(
    eb: any,
    opts: {
      source: ResolvedCustomFieldSource
      qualify: (column: string) => string
      tenantId: string | null
      key: string
      op: NormalizedFilter['op']
      value: unknown
    },
  ): any {
    const { source, qualify, tenantId, key, op, value } = opts
    const seq = this.searchAliasSeq++
    const valAlias = `cfev_${seq}`
    const defAlias = `cfed_${seq}`
    const srcAlias = `cfes_${seq}`
    const caseExpr = sql<string | null>`CASE ${sql.ref(`${defAlias}.kind`)}
         WHEN 'integer' THEN (${sql.ref(`${valAlias}.value_int`)})::text
         WHEN 'float' THEN (${sql.ref(`${valAlias}.value_float`)})::text
         WHEN 'boolean' THEN (${sql.ref(`${valAlias}.value_bool`)})::text
         WHEN 'multiline' THEN (${sql.ref(`${valAlias}.value_multiline`)})::text
         ELSE (${sql.ref(`${valAlias}.value_text`)})::text
       END`

    const buildSub = (eb: any): AnyBuilder => {
      let sub: AnyBuilder = eb
        .selectFrom(`custom_field_values as ${valAlias}`)
        .select(sql<number>`1`.as('one'))
        .leftJoin(`custom_field_defs as ${defAlias}`, (jb: any) =>
          jb.on(`${defAlias}.entity_id`, '=', String(source.entityId))
            .on(`${defAlias}.key`, '=', key)
            .on(`${defAlias}.is_active`, '=', true)
            .on((jeb: any) => jeb.or([
              jeb(`${defAlias}.tenant_id`, '=', tenantId),
              jeb(`${defAlias}.tenant_id`, 'is', null),
            ])))
        .where(`${valAlias}.entity_id`, '=', String(source.entityId))
        .where(`${valAlias}.field_key`, '=', key)
        .where((web: any) => web.or([
          web(`${valAlias}.tenant_id`, '=', tenantId),
          web(`${valAlias}.tenant_id`, 'is', null),
        ]))
      if (source.hop) {
        sub = sub
          .innerJoin(`${source.table} as ${srcAlias}`, (jb: any) =>
            jb.on(sql<boolean>`${sql.ref(`${valAlias}.record_id`)} = (${sql.ref(`${srcAlias}.${source.hop!.recordIdColumn}`)})::text`))
          .whereRef(`${srcAlias}.${source.hop.toField}`, '=', qualify(source.hop.fromField))
      } else {
        sub = sub.where(sql<boolean>`${sql.ref(`${valAlias}.record_id`)} = ${source.recordIdExpr}`)
      }
      return sub
    }

    if (op === 'not_ilike') {
      const textExpression = sql`coalesce(${caseExpr}, ${sql.ref(`${valAlias}.value_text`)})`
      const sourceValue = bindNotIlikeValueSource(value, {
        entity: String(source.entityId), field: `cf:${key}`,
        recordIdColumn: `${valAlias}.record_id`, organizationIdColumn: `${valAlias}.organization_id`,
        recordIdIsUuid: false,
      })
      return eb.and([
        eb.exists(buildSub(eb).where(sql<boolean>`${textExpression} is not null`)),
        eb.not(eb.exists(buildSub(eb).where(eb.not(buildNotIlikePredicate(textExpression, sourceValue))))),
      ])
    }

    const absenceSatisfiable = (op === 'eq' && value === null) || (op === 'exists' && !value)
    if (absenceSatisfiable) {
      return eb.or([
        eb.not(eb.exists(buildSub(eb))),
        eb.exists(buildSub(eb).where(sql<boolean>`${caseExpr} is null`)),
      ])
    }

    // `ne` / `nin` hold when the field is set (some non-null value row) and no value row
    // equals any excluded value, the same set semantics as the query-index predicate and
    // the in-memory custom-document matcher. One row per value means a per-row `!=` /
    // `not in` would let another stored value satisfy the predicate (#10168).
    // A null in the list adds nothing: the field must already be set, so `nin: [null]`
    // means the same as `ne: null`. The query-index engine applies the same rule.
    const excludesValues = (excluded: unknown[]) => {
      const isSet = eb.exists(buildSub(eb).where(sql<boolean>`${caseExpr} is not null`))
      const nonNullExcluded = excluded.filter((excludedValue) => excludedValue != null)
      if (nonNullExcluded.length === 0) return isSet
      return eb.and([
        isSet,
        eb.not(eb.exists(buildSub(eb).where(
          sql<boolean>`${caseExpr} in (${sql.join(nonNullExcluded.map((excludedValue) => sql`${excludedValue}`), sql`, `)})`,
        ))),
      ])
    }

    let predicate: RawBuilder<boolean> | null = null
    switch (op) {
      case 'eq':
        predicate = sql<boolean>`${caseExpr} = ${value}`
        break
      case 'ne':
        if (value !== null) return excludesValues([value])
        predicate = sql<boolean>`${caseExpr} is not null`
        break
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const operator = sql.raw(op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=')
        predicate = sql<boolean>`${caseExpr} ${operator} ${value}`
        break
      }
      case 'in': {
        // Empty list: `in ()` is invalid SQL (#7637); never-match, mirroring applyColumnOp (#7502).
        const vals = Array.isArray(value) ? value : [value]
        if (vals.length === 0) return sql<boolean>`false`
        predicate = sql<boolean>`${caseExpr} in (${sql.join(vals.map((v) => sql`${v}`), sql`, `)})`
        break
      }
      case 'nin': {
        // Empty list excludes nothing — the same always-match the projection shape's applyColumnOp yields.
        const vals = Array.isArray(value) ? value : [value]
        if (vals.length === 0) return sql<boolean>`true`
        return excludesValues(vals)
      }
      case 'like':
        predicate = sql<boolean>`${caseExpr} like ${value}`
        break
      case 'ilike':
        predicate = sql<boolean>`${caseExpr} ilike ${value}`
        break
      case 'exists':
        predicate = sql<boolean>`${caseExpr} is not null`
        break
      case 'overlap':
        predicate = buildScalarOverlapPredicate(caseExpr, value)
        break
      case 'noverlap':
        return sql<boolean>`false`
      default:
        // Mirrors buildColumnOpExpression's unknown-op fallback: a neutral
        // predicate, so full and count shapes drop the same leaves.
        return eb.val(true)
    }
    const captured = predicate
    return eb.exists(buildSub(eb).where(captured))
  }

  private buildColumnOpExpression(eb: any, column: string | RawBuilder<unknown>, op: string, value: unknown): any {
    switch (op) {
      case 'eq': return value === null ? eb(column, 'is', null) : eb(column, '=', value)
      case 'ne': return value === null ? eb(column, 'is not', null) : eb(column, '!=', value)
      case 'gt': return eb(column, '>', value)
      case 'gte': return eb(column, '>=', value)
      case 'lt': return eb(column, '<', value)
      case 'lte': return eb(column, '<=', value)
      case 'in':
      case 'nin': {
        const { values, operator, constant } = normalizeMembership(op, value)
        if (constant !== undefined) return eb.val(constant)
        return buildArrayBoundListPredicate(column, op, values) ?? eb(column, operator, values)
      }
      case 'like': return eb(column, 'like', value)
      case 'ilike': return eb(column, 'ilike', value)
      case 'not_ilike': return buildNotIlikePredicate(column, value)
      case 'exists': return value ? eb(column, 'is not', null) : eb(column, 'is', null)
      case 'overlap': return buildArrayColumnOverlapPredicate(column, value)
      case 'noverlap': return buildArrayColumnNoOverlapPredicate(column, value)
      default: return eb.val(true)
    }
  }

  private async resolveBaseColumn(table: string, field: string): Promise<string | null> {
    if (await this.columnExists(table, field)) return field
    if (field === 'organization_id' && await this.columnExists(table, 'id')) return 'id'
    return null
  }

  private async getColumnType(table: string, column: string): Promise<string | null> {
    const key = `${table}.${column}`
    const cached = columnExistsCache.get(key)
    if (cached && cached.expiresAt > Date.now() && cached.dataType !== undefined) return cached.dataType
    const row = await this.getDb().selectFrom('information_schema.columns')
      .select('data_type').where('table_name', '=', table.split('.').pop() ?? table).where('column_name', '=', column)
      .where(sql<boolean>`table_schema = (select nspname from pg_namespace where oid = (
        select relnamespace from pg_class where oid = to_regclass(${table})
      ))`)
      .limit(1).executeTakeFirst()
    const dataType = typeof row?.data_type === 'string' ? row.data_type : null
    const ttlMs = resolveColumnExistsCacheTtlMs()
    if (ttlMs > 0) storeColumnExists(key, !!row, ttlMs, dataType)
    return dataType
  }

  private async columnExists(table: string, column: string): Promise<boolean> {
    const key = `${table}.${column}`
    const ttlMs = resolveColumnExistsCacheTtlMs()
    const cached = columnExistsCache.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.value
    const db = this.getDb()
    const exists = await db
      .selectFrom('information_schema.columns')
      .select(sql<number>`1`.as('one'))
      .where('table_name', '=', table.split('.').pop() ?? table)
      .where('column_name', '=', column)
      .where(sql<boolean>`table_schema = (select nspname from pg_namespace where oid = (
        select relnamespace from pg_class where oid = to_regclass(${table})
      ))`)
      .limit(1)
      .executeTakeFirst()
    const present = !!exists
    if (ttlMs > 0) storeColumnExists(key, present, ttlMs)
    return present
  }

  // The entity's encrypted-field map, resolved whether or not OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
  // is on. `null` = unknown (service unreachable or failing); an empty set = encryption disabled.
  private async resolveKnownEncryptedLikeFields(entity: string, tenantId: string | null): Promise<Set<string> | null> {
    try {
      const service = this.getEncryptionService()
      const activeTrx = this.getActiveTransaction()
      const readEncryptedFieldNames = service?.getEncryptedFieldNames?.bind(service)
      if (readEncryptedFieldNames) {
        const parentEntityId = resolveEntityTokenParentSource(entity)?.entityId
          ?? (entity === 'customers:customer_person_profile' || entity === 'customers:customer_company_profile'
            ? 'customers:customer_entity'
            : null)
        const cacheEntityKey = parentEntityId && parentEntityId !== entity
          ? `${entity}+${parentEntityId}`
          : entity
        const lookupOptions = activeTrx
          ? { ignoreRuntimeHealth: true, em: this.em, trx: activeTrx }
          : { ignoreRuntimeHealth: true }
        return await resolveEncryptedLikeFieldSet(
          async () => {
            const ownNames = await readEncryptedFieldNames(
              entity,
              tenantId,
              null,
              lookupOptions,
            )
            if (!parentEntityId || parentEntityId === entity) return ownNames
            const parentNames = await readEncryptedFieldNames(
              parentEntityId,
              tenantId,
              null,
              lookupOptions,
            )
            return [...ownNames, ...parentNames]
          },
          cacheEntityKey,
          tenantId,
          activeTrx ? { bypassCache: true } : undefined,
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
      if ((this.getDb() as { isTransaction?: boolean }).isTransaction === true) {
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
    const uniqueEntityIds = Array.from(new Set(entityIds.filter(Boolean)))
    if (!uniqueEntityIds.length) {
      return { encryptedKeys: new Set(), multilineKeys: new Set() }
    }
    if (organizationScope && organizationScope.ids.length === 0 && !organizationScope.includeNull) {
      return { encryptedKeys: new Set(), multilineKeys: new Set() }
    }
    type CustomFieldDefsMetaDatabase = {
      custom_field_defs: {
        key: string
        kind: string
        config_json: unknown
        entity_id: string
        is_active: boolean
        deleted_at: Date | string | number | null
        organization_id: string | null
        tenant_id: string | null
        updated_at: Date | string | number | null
      }
    }
    try {
      const db = this.getDb() as unknown as Kysely<CustomFieldDefsMetaDatabase>
      let query = db
        .selectFrom('custom_field_defs')
        .select(['entity_id', 'key', 'kind', 'config_json', 'organization_id', 'tenant_id', 'updated_at'])
        .where('entity_id', 'in', uniqueEntityIds)
        .where('is_active', '=', true)
        .where('deleted_at', 'is', null)
      if (tenantId != null) {
        query = query.where((eb) => eb.or([
          eb('tenant_id', '=', tenantId),
          eb('tenant_id', 'is', null),
        ]))
      } else {
        query = query.where('tenant_id', 'is', null)
      }
      if (organizationScope !== null) {
        if (organizationScope.ids.length > 0) {
          query = query.where((eb) => eb.or([
            eb('organization_id', 'in', organizationScope.ids),
            eb('organization_id', 'is', null),
          ]))
        } else {
          query = query.where('organization_id', 'is', null)
        }
      }
      const rows = await query.execute()
      const mappedRows: CustomFieldDefinitionRow[] = rows.map((row) => ({
        key: typeof row.key === 'string' ? row.key : '',
        entityId: typeof row.entity_id === 'string' ? row.entity_id : uniqueEntityIds[0] ?? '',
        kind: typeof row.kind === 'string' ? row.kind : null,
        configJson: row.config_json,
        organizationId: typeof row.organization_id === 'string' ? row.organization_id : null,
        tenantId: typeof row.tenant_id === 'string' ? row.tenant_id : null,
        deletedAt: null,
        updatedAt: row.updated_at ?? null,
      }))
      return resolveCustomFieldSearchMetaFromDefinitions(mappedRows, {
        tenantId,
        organizationScope,
        encryptionEnabled,
      })
    } catch (err) {
      if ((this.getDb() as { isTransaction?: boolean }).isTransaction === true) {
        throw err
      }
      logger.warn('search: custom-field definitions unavailable; keeping token rewrite for custom fields', {
        entity: uniqueEntityIds,
        error: err instanceof Error ? err.message : String(err),
      })
      try {
        getTelemetryRuntime()?.reportError(err, {
          module: 'query',
          code: 'query.custom_field_defs_lookup_failed',
        })
      } catch {
        // Telemetry reporting must not disrupt fail-closed query execution.
      }
      return {
        encryptedKeys: encryptionEnabled ? null : new Set(),
        multilineKeys: new Set(),
      }
    }
  }

  /**
   * Bare keys of the custom fields stored encrypted on these entities (`config_json.encrypted`).
   * An empty set when encryption is off; `null` when definitions cannot be read (fail closed).
   */
  protected async resolveEncryptedCustomFieldKeys(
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
      recordIdColumn: string
      recordIdIsUuid?: boolean
      tenantId?: string | null
      organizationScope?: { ids: string[]; includeNull: boolean } | null
      combineWith?: 'and' | 'or'
      tokens?: string[]
      compactContext?: CompactSearchTokenReadContext | null
    }
  ): { applied: boolean; builder: AnyBuilder } {
    if (!opts.hashes.length && !(opts.tokens?.length)) {
      this.logSearchDebug('search:skip-no-hashes', {
        entity: opts.entity,
        field: opts.field,
        tenantId: opts.tenantId ?? null,
        organizationScope: opts.organizationScope,
      })
      return { applied: false, builder: q }
    }
    const alias = `st_${this.searchAliasSeq++}`
    const engine = this
    this.logSearchDebug('search:apply-search-tokens', {
      entity: opts.entity,
      field: opts.field,
      alias,
      tokenCount: opts.tokens?.length ?? opts.hashes.length,
      tokens: opts.tokens,
      tenantId: opts.tenantId ?? null,
      organizationScope: opts.organizationScope,
      combineWith: opts.combineWith ?? 'and',
    })
    const buildPredicate = (expressionBuilder: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) =>
      buildSearchTokensInPredicate({
        eb: expressionBuilder,
        alias,
        entity: opts.entity,
        field: opts.field,
        tokens: opts.tokens,
        legacyHashes: opts.hashes,
        recordIdColumn: opts.recordIdColumn,
        recordIdIsUuid: opts.recordIdIsUuid,
        tenantId: opts.tenantId,
        organizationScope: opts.organizationScope,
        applyOrganizationScope: (sub, col, scope) => engine.applyOrganizationScope(sub, col, scope),
        compactContext: opts.compactContext,
      })
    const combiner = opts.combineWith === 'or' ? 'or' : 'and'
    if (combiner === 'or') {
      const next = q.where((expressionBuilder: ExpressionBuilder<Record<string, Record<string, unknown>>, string>) =>
        expressionBuilder.or([buildPredicate(expressionBuilder)]),
      )
      return { applied: true, builder: next }
    }
    const next = q.where(buildPredicate)
    return { applied: true, builder: next }
  }

  private applyIndexDocFilter(
    q: AnyBuilder,
    opts: {
      entity: string
      field: string
      op: NormalizedFilter['op']
      value: unknown
      recordIdColumn: string
      recordIdIsUuid?: boolean
      tenantId?: string | null
      organizationScope?: { ids: string[]; includeNull: boolean } | null
      withDeleted: boolean
      searchActive: boolean
      searchConfig: ReturnType<typeof resolveSearchConfig>
      knownEncrypted?: boolean
      bypassPlaintext?: boolean
      isLongText?: boolean
      compactContext?: CompactSearchTokenReadContext | null
    }
  ): AnyBuilder {
    if ((opts.op === 'like' || opts.op === 'ilike') && opts.searchActive && typeof opts.value === 'string' && !opts.bypassPlaintext) {
      const tokens = tokenizeQueryForField(String(opts.value), opts.searchConfig, { isLongText: opts.isLongText })
      const hashes = tokens.hashes
      if (hashes.length) {
        const result = this.applySearchTokens(q, {
          entity: opts.entity,
          field: opts.field,
          hashes,
          recordIdColumn: opts.recordIdColumn,
          recordIdIsUuid: opts.recordIdIsUuid,
          tenantId: opts.tenantId ?? null,
          organizationScope: opts.organizationScope,
          tokens: tokens.tokens,
          compactContext: opts.compactContext,
        })
        this.logSearchDebug('search:index-doc-filter', {
          entity: opts.entity,
          field: opts.field,
          tokens: tokens.tokens,
          hashes,
          applied: result.applied,
          tenantId: opts.tenantId ?? null,
          organizationScope: opts.organizationScope,
        })
        if (result.applied) return result.builder
      } else {
        this.logSearchDebug('search:index-doc-skip-empty-hashes', {
          entity: opts.entity,
          field: opts.field,
          value: opts.value,
        })
        if (opts.knownEncrypted) return q.where(sql<boolean>`false`)
      }
      return q
    }

    return q.where((eb: any) => this.buildIndexDocOpExpression(eb, opts))
  }

  // Builds the entity_indexes EXISTS expression for a single doc-field operator,
  // shared by the regular doc-filter path (applyIndexDocFilter) and the OR-group
  // path so `$or` queries over custom-entity doc fields resolve instead of being
  // silently dropped (#3229).
  private buildIndexDocOpExpression(
    eb: any,
    opts: {
      entity: string
      field: string
      op: NormalizedFilter['op']
      value: unknown
      recordIdColumn: string
      tenantId?: string | null
      organizationScope?: { ids: string[]; includeNull: boolean } | null
      withDeleted: boolean
    }
  ): any {
    // Empty in/nin lists would compile to invalid `in ()` SQL (#7637): never-match / always-match,
    // mirroring the base-column guard in applyColumnOp (#7502).
    if ((opts.op === 'in' || opts.op === 'nin') && (Array.isArray(opts.value) ? opts.value : [opts.value]).length === 0) {
      return opts.op === 'in' ? sql<boolean>`false` : sql<boolean>`true`
    }
    const alias = `ei_${this.searchAliasSeq++}`
    const engine = this
    return eb.exists((() => {
      let sub: AnyBuilder = eb
        .selectFrom(`entity_indexes as ${alias}`)
        .select(sql<number>`1`.as('one'))
        .where(`${alias}.entity_type`, '=', opts.entity)
        .where(sql<boolean>`${sql.ref(`${alias}.entity_id`)} = ${sql.ref(opts.recordIdColumn)}::text`)
      if (opts.tenantId !== undefined) {
        sub = sub.where(sql<boolean>`${sql.ref(`${alias}.tenant_id`)} is not distinct from ${opts.tenantId ?? null}`)
      }
      if (opts.organizationScope) {
        sub = engine.applyOrganizationScope(sub, `${alias}.organization_id`, opts.organizationScope)
      }
      if (!opts.withDeleted) {
        sub = sub.where(`${alias}.deleted_at`, 'is', null)
      }

      const textExpr = sql<string | null>`(${sql.ref(`${alias}.doc`)} ->> ${opts.field})`
      switch (opts.op) {
        case 'eq':
          sub = opts.value === null
            ? sub.where(sql<boolean>`${textExpr} is null`)
            : sub.where(sql<boolean>`${textExpr} = ${opts.value}`)
          break
        case 'ne':
          sub = opts.value === null
            ? sub.where(sql<boolean>`${textExpr} is not null`)
            : sub.where(sql<boolean>`${textExpr} <> ${opts.value}`)
          break
        case 'gt':
        case 'gte':
        case 'lt':
        case 'lte': {
          const operator = sql.raw(opts.op === 'gt' ? '>' : opts.op === 'gte' ? '>=' : opts.op === 'lt' ? '<' : '<=')
          sub = sub.where(sql<boolean>`${textExpr} ${operator} ${opts.value}`)
          break
        }
        case 'in': {
          const vals = Array.isArray(opts.value) ? opts.value : [opts.value]
          sub = sub.where(sql<boolean>`${textExpr} in (${sql.join(vals.map((v) => sql`${v}`), sql`, `)})`)
          break
        }
        case 'nin': {
          const vals = Array.isArray(opts.value) ? opts.value : [opts.value]
          sub = sub.where(sql<boolean>`${textExpr} not in (${sql.join(vals.map((v) => sql`${v}`), sql`, `)})`)
          break
        }
        case 'like':
          sub = sub.where(sql<boolean>`${textExpr} like ${opts.value}`); break
        case 'ilike':
          sub = sub.where(sql<boolean>`${textExpr} ilike ${opts.value}`); break
        case 'not_ilike':
          sub = sub.where(buildNotIlikeJsonPredicate(sql`${sql.ref(`${alias}.doc`)} -> ${opts.field}`, opts.value)); break
        case 'exists':
          sub = opts.value
            ? sub.where(sql<boolean>`${textExpr} is not null`)
            : sub.where(sql<boolean>`${textExpr} is null`)
          break
        case 'overlap':
          sub = sub.where(buildJsonbOverlapPredicate(`${alias}.doc`, opts.field, opts.value))
          break
        case 'noverlap':
          sub = sub.where(buildJsonbNoOverlapPredicate(`${alias}.doc`, opts.field, opts.value))
          break
        default:
          break
      }
      return sub
    })())
  }

  private configureCustomFieldSources(
    q: AnyBuilder,
    baseTable: string,
    baseEntity: EntityId,
    db: AnyDb,
    opts: QueryOptions,
    qualify: (column: string) => string,
    attachJoins: boolean = true,
  ): { builder: AnyBuilder; sources: ResolvedCustomFieldSource[] } {
    const sources: ResolvedCustomFieldSource[] = [
      {
        entityId: baseEntity,
        alias: 'base',
        table: baseTable,
        recordIdExpr: sql<string>`${sql.ref(`${baseTable}.id`)}::text`,
      },
    ]
    const extras: QueryCustomFieldSource[] = opts.customFieldSources ?? []
    let next = q
    extras.forEach((srcOpt, index) => {
      const joinTable = srcOpt.table ?? resolveEntityTableName(this.em, srcOpt.entityId)
      const alias = srcOpt.alias ?? `cfs_${index}`
      const join = srcOpt.join
      if (!join) {
        throw new Error(`QueryEngine: customFieldSources entry for ${String(srcOpt.entityId)} requires a join configuration`)
      }
      const joinType: 'left' | 'inner' = (join.type ?? 'left') === 'inner' ? 'inner' : 'left'
      if (attachJoins) {
        const joinFn = joinType === 'inner' ? 'innerJoin' : 'leftJoin'
        next = (next as any)[joinFn](`${joinTable} as ${alias}`, (jb: any) =>
          jb.onRef(`${alias}.${join.toField}`, '=', qualify(join.fromField)))
      } else if (joinType === 'inner') {
        // The count projection carries no projection joins, but an inner-typed
        // source join restricts the result set — preserve that as a semi-join.
        next = next.where((eb: any) => eb.exists(
          eb
            .selectFrom(`${joinTable} as ${alias}`)
            .select(sql<number>`1`.as('one'))
            .whereRef(`${alias}.${join.toField}`, '=', qualify(join.fromField)),
        ))
      }
      const recordColumn = srcOpt.recordIdColumn ?? 'id'
      sources.push({
        entityId: srcOpt.entityId,
        alias,
        table: joinTable,
        recordIdExpr: sql<string>`${sql.ref(`${alias}.${recordColumn}`)}::text`,
        hop: { fromField: join.fromField, toField: join.toField, recordIdColumn: recordColumn, type: joinType },
      })
    })
    return { builder: next, sources }
  }

  private logSearchDebug(event: string, payload: Record<string, unknown>) {
    try {
      logger.debug(event, payload)
    } catch {}
  }

  private resolveOrganizationScope(opts: QueryOptions): { ids: string[]; includeNull: boolean } | null {
    if (opts.organizationIds !== undefined) {
      const raw = (opts.organizationIds ?? []).map((id) => (typeof id === 'string' ? id.trim() : id))
      const includeNull = raw.some((id) => id == null || id === '')
      const ids = raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
      return { ids: Array.from(new Set(ids)), includeNull }
    }
    if (typeof opts.organizationId === 'string' && opts.organizationId.trim().length > 0) {
      return { ids: [opts.organizationId], includeNull: false }
    }
    return null
  }

  private applyOrganizationScope(q: AnyBuilder, column: string, scope: { ids: string[]; includeNull: boolean }): AnyBuilder {
    if (!scope) return q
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
}
