import type {
  ExpressionBuilder,
  Kysely,
  OperationNodeSource,
  QueryExecutorProvider,
  RawBuilder,
  SelectQueryBuilder,
  Transaction,
} from 'kysely'
import { createPostgresSearchTokenProvider } from '@open-mercato/search-token-provider-postgres'
import { parseBooleanToken } from '../boolean'
import {
  EncryptionUnavailableError,
  isEncryptionUnavailableError,
} from '../encryption/encryptionUnavailableError'
import { createLogger } from '../logger'
import { parseNumberWithDefault } from '../number'
import { reportTelemetryError } from '../telemetry/runtime'
import { warnDeprecatedSearchConfigForCompactV2, type SearchConfig } from './config'
import {
  hashSearchToken,
  hashSearchTokenCandidates,
  resolveSearchTokenReadKeys,
  resolveSearchTokenWriteKeySet,
  type KeyedSearchTokenHash,
  type SearchTokenKeyDeps,
  type SearchTokenKeyDomain,
  type SearchTokenKeyMaterial,
  type SearchTokenKeySet,
} from './tokenKey'
import { hashToken } from './tokenize'
import type { ScopedIdRead } from '../query/scoped-id-read-batch'

export const SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION = 1 as const
export const DEFAULT_SEARCH_TOKEN_PROVIDER_ID = 'open-mercato/postgres' as const
export const SEARCH_TOKEN_PROVIDER_REGISTRY_KEY = Symbol.for('@open-mercato/shared/search-token-provider')

const RESERVED_NAMESPACE = 'open-mercato'
const FIRST_PARTY_PACKAGE_SCOPE = '@open-mercato/'
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/
const PRESENCE_CACHE_DEFAULT_TTL_MS = 30_000

const providerLogger = createLogger('search').child({ component: 'token-provider' })

export type SearchTokenStorageMode = 'compact_v2' | 'legacy_v1_with_shadow' | 'legacy_v1'
export type SearchTokenProviderEdition = 'oss' | 'enterprise'

export type SearchTokenProviderErrorCode =
  | 'invalid_registration'
  | 'duplicate_id'
  | 'reserved_id'
  | 'incompatible_contract'
  | 'descriptor_mismatch'
  | 'invalid_settings'
  | 'load_failed'
  | 'not_registered'
  | 'not_initialized'

export type SearchTokenProviderSettingsIssue = {
  readonly path: ReadonlyArray<PropertyKey>
  readonly code: string
}

/**
 * Sanitized host-authored configuration failure. Never echoes settings values,
 * token text, hashes, tenant identifiers, or raw transport errors.
 */
export class SearchTokenProviderError extends Error {
  readonly code: SearchTokenProviderErrorCode
  readonly issues: ReadonlyArray<SearchTokenProviderSettingsIssue>

  constructor(
    code: SearchTokenProviderErrorCode,
    message: string,
    options: { cause?: unknown; issues?: ReadonlyArray<SearchTokenProviderSettingsIssue> } = {},
  ) {
    super(message)
    this.name = 'SearchTokenProviderError'
    this.code = code
    this.issues = options.issues ?? []
    if (options.cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false, configurable: true })
    }
  }
}

export function isSearchTokenProviderError(error: unknown): error is SearchTokenProviderError {
  return error instanceof SearchTokenProviderError
    || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'SearchTokenProviderError')
}

export type SearchTokenDbExecutor = Kysely<any> | Transaction<any>
export type SearchTokenProbeExecutor = Partial<QueryExecutorProvider> & { isTransaction?: boolean }

export type SearchTokenOrganizationScope = { ids: string[]; includeNull: boolean }
export type SearchTokenSourceRef = { entity: string; recordIdColumn?: string }

type ProbeExpression = object | string | number | readonly string[] | null

export type SearchTokenProbeQueryBuilder = {
  select: (selection: ProbeExpression) => SearchTokenProbeQueryBuilder
  where: (column: ProbeExpression, operator?: string, value?: ProbeExpression) => SearchTokenProbeQueryBuilder
  limit: (count: number) => SearchTokenProbeQueryBuilder
  executeTakeFirst: () => Promise<object | undefined>
}

export type SearchTokenProbeDb = { selectFrom: (table: string) => SearchTokenProbeQueryBuilder }

export type SearchTokenAvailabilityDebugPayload = {
  entity: string
  tenantId: string | null
  organizationScope?: SearchTokenOrganizationScope | null
  recordIdColumn?: string
  hasTokens?: boolean
  error?: string
}

export type SearchTokenAvailabilityDeps = {
  getDb: () => SearchTokenProbeDb
  getConfig: () => { enabled: boolean }
  applyOrganizationScope: (
    query: SearchTokenProbeQueryBuilder,
    column: string,
    scope: SearchTokenOrganizationScope,
  ) => SearchTokenProbeQueryBuilder
  logDebug: (event: string, payload: SearchTokenAvailabilityDebugPayload) => void
}

export type SearchTokenAvailability = {
  staticEnabled: () => Promise<boolean>
  hasTokens: (entity: string, tenantId: string | null, orgScope?: SearchTokenOrganizationScope | null) => Promise<boolean>
  anySourceHasTokens: (
    sources: SearchTokenSourceRef[],
    tenantId: string | null,
    orgScope?: SearchTokenOrganizationScope | null,
  ) => Promise<boolean>
}

export interface SearchTokenHostCallbacks {
  logger: {
    debug(msg: string, meta?: Record<string, unknown>): void
    warn(msg: string, meta?: Record<string, unknown>): void
    error(msg: string, meta?: Record<string, unknown>): void
  }
  reportError(
    error: unknown,
    meta?: {
      module?: string
      code?: string
      attributes?: Record<string, string | number | boolean | undefined>
    },
  ): void
  resolveReadKeys(
    scope: { tenantId: string | null },
    deps?: SearchTokenKeyDeps,
    options?: { domains?: readonly SearchTokenKeyDomain[]; updateScopeWarmCache?: boolean },
  ): Promise<readonly SearchTokenKeyMaterial[]>
  resolveWriteKeySet(
    scope: { tenantId: string | null },
    deps?: SearchTokenKeyDeps,
    context?: { entityType?: string },
  ): Promise<SearchTokenKeySet>
  hashSearchToken(normalizedToken: string, keyMaterial: SearchTokenKeyMaterial): KeyedSearchTokenHash
  hashSearchTokenCandidates(
    normalizedTokens: readonly string[],
    readKeys: readonly SearchTokenKeyMaterial[],
  ): { allHashes: string[]; hashesByWord: string[][] }
  hashLegacyToken(normalizedToken: string, config?: SearchConfig): string
  resolvePresenceCacheTtlMs?(): number
  isDebugEnabled?(): boolean
  onCompactV2Detected?(): void
}

export interface SearchTokenLogicalProjection {
  entityTypeRef: string
  recordIdRef: string
  organizationIdRef: string
  tenantIdRef: string
  recordIdIsUuid: boolean
}

export interface SearchTokenReadContext {
  storageMode: SearchTokenStorageMode
  entityTypeIds: ReadonlyMap<string, number>
  fieldIds: ReadonlyMap<string, number>
  readKeys: readonly SearchTokenKeyMaterial[]
}

export interface PrepareSearchTokenReadInput {
  tenantId: string | null
  entityTypes: Iterable<string>
  fields: Iterable<string>
  keyDeps?: SearchTokenKeyDeps
}

export interface SearchTokenPresenceInput {
  entity: string
  tenantId: string | null
  organizationScope?: SearchTokenOrganizationScope | null
  applyOrganizationScope?: (
    query: SearchTokenProbeQueryBuilder,
    column: string,
    scope: SearchTokenOrganizationScope,
  ) => SearchTokenProbeQueryBuilder
  logDebug?: (event: string, payload: SearchTokenAvailabilityDebugPayload) => void
}

export type SearchTokenSubqueryExpression = OperationNodeSource

export type BuildSearchTokensSubqueryResult =
  | { kind: 'never' }
  | { kind: 'subquery'; subquery: SearchTokenSubqueryExpression; recordIdIsUuid: boolean }

export type SearchTokenDynamicExpressionBuilder = ExpressionBuilder<
  Record<string, Record<string, unknown>>,
  string
>

export type SearchTokenOrganizationScopeQueryBuilder = SelectQueryBuilder<
  Record<string, Record<string, unknown>>,
  string,
  Record<string, unknown>
>

export interface SearchTokenSubqueryInput<Q = any> {
  alias: string
  entity: string
  field: string
  tokens?: readonly string[]
  legacyHashes: readonly string[]
  recordIdIsUuid?: boolean
  tenantId?: string | null
  organizationScope?: SearchTokenOrganizationScope | null
  applyOrganizationScope: (query: Q, column: string, scope: SearchTokenOrganizationScope) => Q
  readContext?: SearchTokenReadContext | null
}

export interface SearchTokenMultiFieldSubqueryInput<
  Q = SearchTokenOrganizationScopeQueryBuilder,
> extends Omit<SearchTokenSubqueryInput<Q>, 'field'> {
  fields: readonly string[]
}

export interface SearchTokenPredicateInput<Q = any> extends SearchTokenSubqueryInput<Q> {
  recordIdColumn: string
}

export interface SearchTokenExclusionInput {
  expression: RawBuilder<unknown>
  entity: string
  field: string
  tokens: readonly string[]
  legacyHashes: readonly string[]
  recordIdColumn: string
  recordIdIsUuid?: boolean
  organizationIdColumn: string | null
  tenantId: string | null
  organizationScope?: SearchTokenOrganizationScope | null
  readContext?: SearchTokenReadContext | null
}

export type SearchTokenScope = {
  tenantId?: string | null
  organizationId?: string | null
  organizationIds?: readonly string[] | null
}

export type SearchTokenLookupSkipReason = 'empty-query' | 'search-disabled' | 'no-tokens'

export type SearchTokenLookupResult =
  | { matched: true; ids: string[] }
  | { matched: false; reason: SearchTokenLookupSkipReason }

export interface LogicalTokenLookupInput {
  entityType: string
  tokens: readonly string[]
  legacyHashes: readonly string[]
  fields?: readonly string[] | null
  scope?: SearchTokenScope
  maxCrossTenantScopes: number
  keyDeps?: SearchTokenKeyDeps
  readScopedIds?: ScopedIdRead
}

export interface LogicalCrossSourceSpec {
  entityType: string
  fields?: readonly string[] | null
  mapToEntityIds?: {
    table: string
    sourceColumn?: string
    targetColumn: string
    tenantColumn?: string
    organizationColumn?: string
  }
}

export interface LogicalCrossSourceLookupInput {
  sources: readonly LogicalCrossSourceSpec[]
  tokens: readonly string[]
  legacyHashes: readonly string[]
  scope?: SearchTokenScope
  maxCrossTenantScopes: number
  keyDeps?: SearchTokenKeyDeps
  readScopedIds?: ScopedIdRead
}

export interface LogicalRankedParentSourceArm {
  profileEntityId: string
  parentEntityId: string
  joinTable: string
  profileIdColumn: string
  parentIdColumn: string
}

export interface LogicalRankedSearchInput {
  tenantId: string
  organizationIds: readonly string[] | null
  tokens: readonly string[]
  legacyHashes: readonly string[]
  requestedEntityTypes?: readonly string[]
  excludedEntityTypes: readonly string[]
  blockedEntityTypes: readonly string[]
  globalEntityTypes: readonly string[]
  parentSourceArms: readonly LogicalRankedParentSourceArm[]
  limit: number
  offset?: number
  keyDeps?: SearchTokenKeyDeps
  buildEligibilityPredicate: (projection: SearchTokenLogicalProjection) => RawBuilder<boolean>
  buildIndexDocPredicate?: (projection: SearchTokenLogicalProjection) => RawBuilder<boolean>
  /** Row access predicate (additive, 2026-12-10), ANDed next to the index-doc predicate before LIMIT/OFFSET. */
  buildAccessPredicate?: (projection: SearchTokenLogicalProjection) => RawBuilder<boolean>
  /**
   * Optional allowlist of indexed field names to match against (additive, 2026-12-27).
   * Omit (`undefined`) to match across all indexed fields; an empty list fails closed (`[]`).
   */
  fields?: readonly string[]
}

export interface RankedTokenCandidate {
  entityType: string
  recordId: string
  organizationId: string | null
  matchCount: number
}

export interface LogicalNormalizedToken {
  field: string
  token: string
  domain: SearchTokenKeyDomain
}

export interface LogicalLegacyTokenRow {
  entity_type: string
  entity_id: string
  organization_id: string | null
  tenant_id: string | null
  field: string
  token_hash: string
  token?: string | null
}

export interface LogicalRecordWriteInput {
  entityType: string
  recordId: string
  organizationId: string | null
  tenantId: string | null
  tokens: readonly LogicalNormalizedToken[]
  legacyRows?: readonly LogicalLegacyTokenRow[]
  buildLegacyRows?: () => readonly LogicalLegacyTokenRow[]
  docFields: readonly string[]
  compactDeleteCandidateFields: readonly string[]
  preservedFields: readonly string[]
  scopeDeleteToDocFields?: boolean
  trx?: SearchTokenDbExecutor
  keyDeps?: SearchTokenKeyDeps
  assertCompactPolicy?: () => void
  onNonUuidSkip?: (entityType: string) => void
}

export interface LogicalBatchRecordEntry {
  entityType: string
  recordId: string
  organizationId: string | null
  tenantId: string | null
  tokens: readonly LogicalNormalizedToken[]
  legacyRows?: readonly LogicalLegacyTokenRow[]
  buildLegacyRows?: () => readonly LogicalLegacyTokenRow[]
  docFields: readonly string[]
  compactDeleteCandidateFields: readonly string[]
  keyDeps?: SearchTokenKeyDeps
  assertCompactPolicy?: () => void
}

export interface LogicalExcludedBatchRecord {
  entityType: string
  recordId: string
  organizationId: string | null
  tenantId: string | null
}

export interface LogicalBatchWriteInput {
  excludedRecords: readonly LogicalExcludedBatchRecord[]
  records: readonly LogicalBatchRecordEntry[]
  preservedRecordCount?: number
  scopeDeleteToDocFields?: boolean
  trx?: SearchTokenDbExecutor
  onNonUuidSkip?: (entityType: string) => void
}

export interface LogicalRecordDeleteInput {
  entityType: string
  recordId: string
  organizationId?: string | null
  tenantId?: string | null
  anyOrganization?: boolean
  trx?: SearchTokenDbExecutor
  onNonUuidSkip?: (entityType: string) => void
}

export interface LogicalEntityPurgeInput {
  entityType: string
  tenantId: string
  organizationId?: string | null
  trx?: SearchTokenDbExecutor
}

export interface LogicalOrphanPurgeInput {
  entityType: string
  tenantId?: string | null
  organizationId?: string | null
  partitionIndex: number | null
  partitionCount: number | null
  startedAt: Date
  excludeRecordIds?: readonly string[]
  buildSurvivingProjectionPredicate: (projection: SearchTokenLogicalProjection) => RawBuilder<boolean>
}

export interface LogicalCatalogueRetireInput {
  entityType: string
  partitionIndex: number | null
  partitionCount: number | null
  excludeRecordIds?: readonly string[]
  buildSurvivingProjectionPredicate: (projection: SearchTokenLogicalProjection) => RawBuilder<boolean>
}

export interface SearchTokenProvider {
  readonly id: string
  readonly contractVersion: typeof SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION

  // Storage-mode detection, retry, cache invalidation, and test hooks
  detectStorageMode(db: SearchTokenProbeExecutor, opts?: { forceRefresh?: boolean }): Promise<SearchTokenStorageMode>
  isSchemaMismatchError(error: unknown, cachedMode?: SearchTokenStorageMode): boolean
  withStorageModeRetry<T>(
    db: SearchTokenProbeExecutor,
    operation: (mode: SearchTokenStorageMode) => Promise<T>,
  ): Promise<T>
  invalidateStorageModeCache(): void
  invalidatePresenceCache(): void
  invalidateDictionaryCache(): void
  invalidateAllSchemaCaches(): void
  setStorageModeForTests(mode: SearchTokenStorageMode | null): void

  // Read-only paths (safe on read replicas; MUST only call dictionary lookup*, never ensure*)
  tableExists(db: SearchTokenDbExecutor): Promise<boolean>
  createAvailability(deps: SearchTokenAvailabilityDeps): SearchTokenAvailability
  prepareReadContext(db: SearchTokenDbExecutor, input: PrepareSearchTokenReadInput): Promise<SearchTokenReadContext>
  hasTokens(db: SearchTokenDbExecutor, input: SearchTokenPresenceInput): Promise<boolean>
  buildPositiveSubquery(eb: ExpressionBuilder<any, any>, input: SearchTokenSubqueryInput): BuildSearchTokensSubqueryResult
  buildMultiFieldPositiveSubquery?(
    eb: SearchTokenDynamicExpressionBuilder,
    input: SearchTokenMultiFieldSubqueryInput,
  ): BuildSearchTokensSubqueryResult
  buildPositivePredicate(eb: ExpressionBuilder<any, any>, input: SearchTokenPredicateInput): RawBuilder<boolean>
  buildExclusionPredicate(input: SearchTokenExclusionInput): RawBuilder<boolean>
  findEntityIds(db: SearchTokenDbExecutor, input: LogicalTokenLookupInput): Promise<SearchTokenLookupResult>
  findEntityIdsAcrossSources(
    db: SearchTokenDbExecutor,
    input: LogicalCrossSourceLookupInput,
  ): Promise<SearchTokenLookupResult>
  searchRankedCandidates(
    db: SearchTokenDbExecutor,
    input: LogicalRankedSearchInput,
  ): Promise<RankedTokenCandidate[]>

  // Write & maintenance paths (primary executor; accept optional `trx` or Transaction executor directly,
  // allocating dictionary IDs on caller trx when supplied and never caching uncommitted trx entries)
  replaceForRecord(db: SearchTokenDbExecutor, input: LogicalRecordWriteInput): Promise<void>
  replaceForBatch(db: SearchTokenDbExecutor, input: LogicalBatchWriteInput): Promise<void>
  deleteForRecord(db: SearchTokenDbExecutor, input: LogicalRecordDeleteInput): Promise<void>
  purgeEntity(db: SearchTokenDbExecutor, input: LogicalEntityPurgeInput): Promise<void>
  purgeOrphans(db: SearchTokenDbExecutor, input: LogicalOrphanPurgeInput): Promise<void>
  retireScopedCatalogue(db: SearchTokenDbExecutor, input: LogicalCatalogueRetireInput): Promise<void>
}

/**
 * PostgreSQL-specific companion support exported by `@open-mercato/search-token-provider-postgres`
 * for thin `shared/dictionary.ts` facades and `query_index` cutover/rekey DDL (`search-tokens-backfill.ts`).
 */
export interface SearchTokenPostgresSupport {
  lookupEntityTypeId(
    db: SearchTokenDbExecutor,
    entityType: string,
    options?: { bypassNegativeCache?: boolean },
  ): Promise<number | null>
  lookupEntityTypeIds(db: SearchTokenDbExecutor, entityTypes: Iterable<string>): Promise<Map<string, number>>
  lookupEntityTypeNamesById(db: SearchTokenDbExecutor, ids: Iterable<number>): Promise<Map<number, string>>
  lookupFieldId(db: SearchTokenDbExecutor, field: string): Promise<number | null>
  lookupFieldIds(db: SearchTokenDbExecutor, fields: Iterable<string>): Promise<Map<string, number>>
  ensureEntityTypeId(db: SearchTokenDbExecutor, entityType: string): Promise<number>
  ensureEntityTypeIds(db: SearchTokenDbExecutor, entityTypes: Iterable<string>): Promise<Map<string, number>>
  ensureFieldIds(db: SearchTokenDbExecutor, fields: Iterable<string>): Promise<Map<string, number>>
  acquireShadowLock(trx: SearchTokenDbExecutor, entityType: string, entityId: string): Promise<void>
  acquireShadowLocks(trx: SearchTokenDbExecutor, entityType: string, entityIds: Iterable<string>): Promise<void>
}

export type SearchTokenProviderWithPostgresSupport = SearchTokenProvider & {
  readonly postgresSupport?: SearchTokenPostgresSupport
}

type SettingsParseResult<TSettings> =
  | { success: true; data: TSettings }
  | { success: false; error: { issues: ReadonlyArray<SearchTokenProviderSettingsIssue> } }

export interface SearchTokenProviderSettingsSchema<TSettings> {
  safeParse(input: unknown): SettingsParseResult<TSettings>
}

export interface SearchTokenProviderDefinition<TSettings = Record<string, never>> {
  readonly contractVersion: typeof SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION
  readonly id: string
  readonly edition: SearchTokenProviderEdition
  readonly packageVersion?: string
  readonly settingsSchema: SearchTokenProviderSettingsSchema<TSettings>
  create(
    settings: TSettings,
    host: SearchTokenHostCallbacks,
  ): SearchTokenProviderWithPostgresSupport
}

export interface SearchTokenProviderPackageMetadata {
  readonly name: string
  readonly version?: string
  readonly openMercato?: {
    readonly searchTokenProvider?: {
      readonly contractVersion?: unknown
      readonly id?: unknown
      readonly edition?: unknown
    }
  }
}

export interface SearchTokenProviderRegistrationInput<TSettings = unknown> {
  readonly packageMetadata: unknown
  readonly load: () => Promise<SearchTokenProviderDefinition<TSettings>>
  readonly settings?: () => unknown
}

export interface SearchTokenProviderRegistration<TSettings = unknown> {
  readonly id: string
  readonly edition: SearchTokenProviderEdition
  readonly contractVersion: typeof SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION
  readonly packageName: string
  readonly packageVersion?: string
  readonly load: () => Promise<SearchTokenProviderDefinition<TSettings>>
  readonly settings: () => unknown
}

export interface SearchTokenProviderManifest {
  readonly searchTokenProviders?: unknown
}

export type SearchTokenProviderManifestLoader = () => Promise<SearchTokenProviderManifest>

type DefaultProviderFactory = (host: SearchTokenHostCallbacks) => SearchTokenProviderWithPostgresSupport

const BUILTIN_DEFAULT_FACTORY: DefaultProviderFactory = (host) => createPostgresSearchTokenProvider(host)

type GlobalSearchTokenProviderState = {
  generation: number
  manifestLoader: SearchTokenProviderManifestLoader | null
  registrations: ReadonlyArray<SearchTokenProviderRegistration> | null
  preparedProvider: SearchTokenProviderWithPostgresSupport | null
  preparedError: SearchTokenProviderError | null
  preparedPromise: Promise<SearchTokenProviderWithPostgresSupport> | null
  defaultProvider: SearchTokenProviderWithPostgresSupport | null
  defaultFactory: DefaultProviderFactory | null
}

function getRegistryState(): GlobalSearchTokenProviderState {
  const g = globalThis as Record<symbol, unknown>
  let state = g[SEARCH_TOKEN_PROVIDER_REGISTRY_KEY] as GlobalSearchTokenProviderState | undefined
  if (!state) {
    state = {
      generation: 0,
      manifestLoader: null,
      registrations: null,
      preparedProvider: null,
      preparedError: null,
      preparedPromise: null,
      defaultProvider: null,
      defaultFactory: BUILTIN_DEFAULT_FACTORY,
    }
    g[SEARCH_TOKEN_PROVIDER_REGISTRY_KEY] = state
  }
  return state
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEdition(value: unknown): value is SearchTokenProviderEdition {
  return value === 'oss' || value === 'enterprise'
}

export function isValidSearchTokenProviderId(value: unknown): value is string {
  return typeof value === 'string' && PROVIDER_ID_PATTERN.test(value)
}

function providerNamespace(id: string): string {
  return id.slice(0, id.indexOf('/'))
}

function assertDescriptorShape(
  value: { contractVersion?: unknown; id?: unknown; edition?: unknown },
  code: SearchTokenProviderErrorCode,
  subject: string,
): { contractVersion: typeof SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION; id: string; edition: SearchTokenProviderEdition } {
  if (value.contractVersion !== SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION) {
    throw new SearchTokenProviderError(
      'incompatible_contract',
      `[internal] ${subject} declares an unsupported search-token provider contract version.`,
    )
  }
  if (!isValidSearchTokenProviderId(value.id)) {
    throw new SearchTokenProviderError(code, `[internal] ${subject} declares an invalid search-token provider id.`)
  }
  if (!isEdition(value.edition)) {
    throw new SearchTokenProviderError(code, `[internal] ${subject} declares an invalid search-token provider edition.`)
  }
  return { contractVersion: SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION, id: value.id, edition: value.edition }
}

export function defineSearchTokenProvider<TSettings = Record<string, never>>(
  definition: SearchTokenProviderDefinition<TSettings>,
): SearchTokenProviderDefinition<TSettings> {
  if (!isRecord(definition)) {
    throw new SearchTokenProviderError('invalid_registration', '[internal] The search-token provider descriptor must be an object.')
  }
  assertDescriptorShape(definition, 'invalid_registration', 'The search-token provider descriptor')
  if (!definition.settingsSchema || typeof definition.settingsSchema.safeParse !== 'function') {
    throw new SearchTokenProviderError(
      'invalid_registration',
      '[internal] The search-token provider descriptor needs a settingsSchema with safeParse().',
    )
  }
  if (typeof definition.create !== 'function') {
    throw new SearchTokenProviderError(
      'invalid_registration',
      '[internal] The search-token provider descriptor needs a create() factory.',
    )
  }
  return Object.freeze({ ...definition })
}

export function defineSearchTokenProviderRegistration<TSettings = unknown>(
  input: SearchTokenProviderRegistrationInput<TSettings>,
): SearchTokenProviderRegistration<TSettings> {
  if (!isRecord(input)) {
    throw new SearchTokenProviderError('invalid_registration', '[internal] A search-token provider registration must be an object.')
  }
  const metadata = input.packageMetadata
  if (!isRecord(metadata) || typeof metadata.name !== 'string' || metadata.name.trim().length === 0) {
    throw new SearchTokenProviderError(
      'invalid_registration',
      '[internal] A search-token provider registration needs the package.json metadata of its package.',
    )
  }
  const packageName = metadata.name
  const packageVersion = typeof metadata.version === 'string' && metadata.version.trim().length > 0
    ? metadata.version.trim()
    : undefined
  const openMercato = isRecord(metadata.openMercato) ? metadata.openMercato : null
  const descriptor = openMercato && isRecord(openMercato.searchTokenProvider) ? openMercato.searchTokenProvider : null
  if (!descriptor) {
    throw new SearchTokenProviderError(
      'invalid_registration',
      `[internal] Package ${packageName} does not declare openMercato.searchTokenProvider metadata.`,
    )
  }
  const identity = assertDescriptorShape(descriptor, 'invalid_registration', `Package ${packageName}`)
  if (providerNamespace(identity.id) === RESERVED_NAMESPACE && !packageName.startsWith(FIRST_PARTY_PACKAGE_SCOPE)) {
    throw new SearchTokenProviderError(
      'reserved_id',
      `[internal] The ${RESERVED_NAMESPACE}/ search-token provider namespace is reserved for first-party packages.`,
    )
  }
  if (typeof input.load !== 'function') {
    throw new SearchTokenProviderError(
      'invalid_registration',
      `[internal] The ${identity.id} registration needs a load() function.`,
    )
  }
  if (input.settings !== undefined && typeof input.settings !== 'function') {
    throw new SearchTokenProviderError(
      'invalid_registration',
      `[internal] The ${identity.id} registration settings option must be a function.`,
    )
  }
  return Object.freeze({
    id: identity.id,
    edition: identity.edition,
    contractVersion: identity.contractVersion,
    packageName,
    ...(packageVersion ? { packageVersion } : {}),
    load: input.load,
    settings: input.settings ?? (() => ({})),
  })
}

function isRegistration(value: unknown): value is SearchTokenProviderRegistration {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.packageName === 'string'
    && typeof value.load === 'function'
    && typeof value.settings === 'function'
}

export function validateSearchTokenProviderRegistrations(
  registrations: ReadonlyArray<unknown>,
): SearchTokenProviderRegistration[] {
  const seen = new Set<string>()
  const valid: SearchTokenProviderRegistration[] = []
  for (const entry of registrations) {
    if (!isRegistration(entry)) {
      throw new SearchTokenProviderError(
        'invalid_registration',
        '[internal] Every searchTokenProviders entry must be created with defineSearchTokenProviderRegistration().',
      )
    }
    const identity = assertDescriptorShape(entry, 'invalid_registration', `The ${String(entry.id)} registration`)
    if (providerNamespace(identity.id) === RESERVED_NAMESPACE && !entry.packageName.startsWith(FIRST_PARTY_PACKAGE_SCOPE)) {
      throw new SearchTokenProviderError(
        'reserved_id',
        `[internal] The ${RESERVED_NAMESPACE}/ search-token provider namespace is reserved for first-party packages.`,
      )
    }
    if (seen.has(identity.id)) {
      throw new SearchTokenProviderError(
        'duplicate_id',
        `[internal] The search-token provider id ${identity.id} is registered more than once.`,
      )
    }
    seen.add(identity.id)
    valid.push(entry)
  }
  return valid
}

export function sanitizeSearchTokenWriteKeyUnavailableError(error: unknown): EncryptionUnavailableError {
  let retryAfterSeconds: number | null = null
  if (isEncryptionUnavailableError(error) && error.headers) {
    try {
      const rawRetryAfter = new Headers(error.headers).get('retry-after')
      const parsed = rawRetryAfter !== null ? Number(rawRetryAfter) : Number.NaN
      if (Number.isFinite(parsed) && parsed > 0) {
        retryAfterSeconds = parsed
      }
    } catch {
      retryAfterSeconds = null
    }
  }
  return new EncryptionUnavailableError({ retryAfterSeconds })
}

export function createDefaultSearchTokenHostCallbacks(): SearchTokenHostCallbacks {
  return {
    logger: {
      debug: (msg, meta) => providerLogger.debug(msg, meta),
      warn: (msg, meta) => providerLogger.warn(msg, meta),
      error: (msg, meta) => providerLogger.error(msg, meta),
    },
    reportError: (error, meta) => {
      try {
        reportTelemetryError(error, meta)
      } catch {
        // Telemetry faults must never mask domain errors or fallback paths.
      }
    },
    resolveReadKeys: (scope, deps, options) => resolveSearchTokenReadKeys(scope, deps, options),
    resolveWriteKeySet: async (scope, deps, context) => {
      try {
        return await resolveSearchTokenWriteKeySet(scope, deps)
      } catch (error) {
        const sanitized = sanitizeSearchTokenWriteKeyUnavailableError(error)
        providerLogger.warn('Search token write failed because HMAC key material is unavailable', {
          entityType: context?.entityType,
          hasTenant: scope.tenantId !== null,
          code: sanitized.code,
        })
        try {
          reportTelemetryError(sanitized, {
            module: 'query_index',
            code: 'query_index.search_token_key_unavailable',
            attributes: context?.entityType ? { entityType: context.entityType } : undefined,
          })
        } catch {
          // Telemetry failures must not mask the sanitized EncryptionUnavailableError.
        }
        throw sanitized
      }
    },
    hashSearchToken: (normalizedToken, keyMaterial) => hashSearchToken(normalizedToken, keyMaterial),
    hashSearchTokenCandidates: (normalizedTokens, readKeys) =>
      hashSearchTokenCandidates(normalizedTokens, readKeys),
    hashLegacyToken: (normalizedToken, config) => hashToken(normalizedToken, config),
    resolvePresenceCacheTtlMs: () =>
      parseNumberWithDefault(process.env.OM_SEARCH_TOKEN_PRESENCE_CACHE_MS, PRESENCE_CACHE_DEFAULT_TTL_MS, {
        integer: true,
        min: 0,
      }),
    isDebugEnabled: () => parseBooleanToken(process.env.OM_SEARCH_DEBUG ?? '') === true,
    onCompactV2Detected: () => {
      warnDeprecatedSearchConfigForCompactV2()
    },
  }
}

export function registerDefaultSearchTokenProviderFactory(factory: DefaultProviderFactory): void {
  const state = getRegistryState()
  state.defaultFactory = factory
  state.defaultProvider = null
}

export function setSearchTokenProviderManifestLoader(loader: SearchTokenProviderManifestLoader | null): void {
  const state = getRegistryState()
  state.generation += 1
  state.manifestLoader = loader
  state.registrations = null
  state.preparedProvider = null
  state.preparedError = null
  state.preparedPromise = null
}

export function setSearchTokenProviderRegistrations(
  registrations: ReadonlyArray<SearchTokenProviderRegistration> | null,
): void {
  const state = getRegistryState()
  state.generation += 1
  state.registrations = registrations
  state.preparedProvider = null
  state.preparedError = null
  state.preparedPromise = null
}

export async function readSearchTokenProviderManifest(): Promise<SearchTokenProviderRegistration[]> {
  const state = getRegistryState()
  if (state.registrations !== null) {
    return validateSearchTokenProviderRegistrations(state.registrations)
  }
  if (!state.manifestLoader) {
    return []
  }
  let manifest: SearchTokenProviderManifest
  try {
    manifest = await state.manifestLoader()
  } catch (error) {
    if (isSearchTokenProviderError(error)) throw error
    throw new SearchTokenProviderError(
      'load_failed',
      '[internal] Failed to load the app search-token provider manifest.',
      { cause: error },
    )
  }
  if (!isRecord(manifest) || !Array.isArray(manifest.searchTokenProviders)) {
    throw new SearchTokenProviderError(
      'invalid_registration',
      '[internal] The app search-token provider manifest must export a searchTokenProviders array.',
    )
  }
  return validateSearchTokenProviderRegistrations(manifest.searchTokenProviders)
}

function validateLoadedDefinition(
  registration: SearchTokenProviderRegistration,
  definition: unknown,
): SearchTokenProviderDefinition<unknown> {
  if (!isRecord(definition)) {
    throw new SearchTokenProviderError(
      'descriptor_mismatch',
      `[internal] Loaded search-token provider ${registration.id} did not export a valid descriptor.`,
    )
  }
  if (definition.contractVersion !== registration.contractVersion) {
    throw new SearchTokenProviderError(
      'incompatible_contract',
      `[internal] Loaded search-token provider ${registration.id} contractVersion does not match package metadata.`,
    )
  }
  if (definition.id !== registration.id || definition.edition !== registration.edition) {
    throw new SearchTokenProviderError(
      'descriptor_mismatch',
      `[internal] Loaded search-token provider ${registration.id} does not match package metadata.`,
    )
  }
  if (
    registration.packageVersion
    && typeof definition.packageVersion === 'string'
    && definition.packageVersion.trim().length > 0
    && definition.packageVersion.trim() !== registration.packageVersion
  ) {
    throw new SearchTokenProviderError(
      'descriptor_mismatch',
      `[internal] Loaded search-token provider ${registration.id} packageVersion does not match package metadata.`,
    )
  }
  if (
    !definition.settingsSchema
    || typeof (definition.settingsSchema as { safeParse?: unknown }).safeParse !== 'function'
    || typeof definition.create !== 'function'
  ) {
    throw new SearchTokenProviderError(
      'descriptor_mismatch',
      `[internal] Loaded search-token provider ${registration.id} is missing settingsSchema or create().`,
    )
  }
  return definition as unknown as SearchTokenProviderDefinition<unknown>
}

export async function prepareSearchTokenProvider(options?: {
  host?: SearchTokenHostCallbacks
  forceReload?: boolean
}): Promise<SearchTokenProviderWithPostgresSupport> {
  const state = getRegistryState()
  if (!options?.forceReload) {
    if (state.preparedError) throw state.preparedError
    if (state.preparedProvider) return state.preparedProvider
    if (state.preparedPromise) return state.preparedPromise
  } else {
    state.generation += 1
    state.preparedProvider = null
    state.preparedError = null
    state.preparedPromise = null
  }

  const generation = state.generation
  let run: Promise<SearchTokenProviderWithPostgresSupport> | null = null
  run = (async (): Promise<SearchTokenProviderWithPostgresSupport> => {
    try {
      const registrations = await readSearchTokenProviderManifest()

      if (registrations.length === 0) {
        const provider = resolveDefaultProvider(options?.host)
        if (state.generation === generation) {
          state.preparedProvider = provider
          state.preparedError = null
        }
        return provider
      }

      const host = options?.host ?? createDefaultSearchTokenHostCallbacks()

      if (registrations.length > 1) {
        throw new SearchTokenProviderError(
          'invalid_registration',
          '[internal] Only one search-token provider may be registered per application in contract version 1.',
        )
      }

      const registration = registrations[0]!
      if (registration.id !== DEFAULT_SEARCH_TOKEN_PROVIDER_ID) {
        throw new SearchTokenProviderError(
          'not_registered',
          `[internal] Unsupported search-token provider id ${registration.id}. Only ${DEFAULT_SEARCH_TOKEN_PROVIDER_ID} is qualified in this release.`,
        )
      }

      let loaded: unknown
      try {
        loaded = await registration.load()
      } catch (error) {
        if (isSearchTokenProviderError(error)) throw error
        throw new SearchTokenProviderError(
          'load_failed',
          `[internal] Failed to load search-token provider ${registration.id}.`,
          { cause: error },
        )
      }

      const definition = validateLoadedDefinition(registration, loaded)

      let rawSettings: unknown
      try {
        rawSettings = registration.settings()
      } catch (error) {
        if (isSearchTokenProviderError(error)) throw error
        throw new SearchTokenProviderError(
          'invalid_settings',
          `[internal] Failed to read settings for search-token provider ${registration.id}.`,
          { cause: error },
        )
      }

      const parsed = definition.settingsSchema.safeParse(rawSettings)
      if (!parsed.success) {
        throw new SearchTokenProviderError(
          'invalid_settings',
          `[internal] Invalid settings for search-token provider ${registration.id}.`,
          { issues: parsed.error.issues },
        )
      }

      const provider = definition.create(parsed.data, host)
      if (!provider || provider.id !== registration.id || provider.contractVersion !== SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION) {
        throw new SearchTokenProviderError(
          'descriptor_mismatch',
          `[internal] Search-token provider ${registration.id} returned an invalid runtime instance.`,
        )
      }

      if (state.generation === generation) {
        state.preparedProvider = provider
        state.preparedError = null
      }
      return provider
    } catch (error) {
      const normalized = isSearchTokenProviderError(error)
        ? error
        : new SearchTokenProviderError(
            'load_failed',
            '[internal] Failed to initialize search-token provider.',
            { cause: error },
          )
      if (state.generation === generation) {
        state.preparedProvider = null
        state.preparedError = normalized
      }
      throw normalized
    } finally {
      if (state.preparedPromise === run) {
        state.preparedPromise = null
      }
    }
  })()

  state.preparedPromise = run
  return run
}

function resolveDefaultProvider(host?: SearchTokenHostCallbacks): SearchTokenProviderWithPostgresSupport {
  const state = getRegistryState()
  if (!host && state.defaultProvider) return state.defaultProvider
  if (!state.defaultFactory) {
    throw new SearchTokenProviderError(
      'not_initialized',
      '[internal] No default search-token provider factory is registered.',
    )
  }
  const instance = state.defaultFactory(host ?? createDefaultSearchTokenHostCallbacks())
  if (!host) {
    state.defaultProvider = instance
  }
  return instance
}

/**
 * Returns the active process-singleton `SearchTokenProvider`.
 *
 * - If an explicit app registration failed during bootstrap, rethrows that sanitized
 *   `SearchTokenProviderError` (never silently selects a fallback).
 * - If an explicit app registration was prepared, returns it.
 * - Otherwise (direct library consumers, unit tests, packed shared-only fixtures),
 *   returns the compatibility default PostgreSQL provider.
 */
export function getActiveSearchTokenProvider(): SearchTokenProviderWithPostgresSupport {
  const state = getRegistryState()
  if (state.preparedError) throw state.preparedError
  if (state.preparedProvider) return state.preparedProvider
  return resolveDefaultProvider()
}

export function getActiveSearchTokenPostgresSupport(): SearchTokenPostgresSupport {
  const provider = getActiveSearchTokenProvider()
  if (!provider.postgresSupport) {
    throw new SearchTokenProviderError(
      'not_initialized',
      `[internal] Active search-token provider ${provider.id} does not expose PostgreSQL support operations.`,
    )
  }
  return provider.postgresSupport
}

export function getPreparedSearchTokenProviderId(): string | null {
  const state = getRegistryState()
  return state.preparedProvider?.id ?? null
}

/** Test-only helper to reset the global registry state between tests. */
export function resetSearchTokenProviderRegistryForTests(options?: { preserveDefaultFactory?: boolean }): void {
  const state = getRegistryState()
  state.generation += 1
  state.manifestLoader = null
  state.registrations = null
  state.preparedProvider = null
  state.preparedError = null
  state.preparedPromise = null
  state.defaultProvider = null
  state.defaultFactory = options?.preserveDefaultFactory === false ? null : BUILTIN_DEFAULT_FACTORY
}
