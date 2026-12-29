import type {
  ExpressionBuilder,
  Kysely,
  OperationNodeSource,
  QueryExecutorProvider,
  RawBuilder,
  SelectQueryBuilder,
  Transaction,
} from 'kysely'

export type SearchTokenStorageMode = 'compact_v2' | 'legacy_v1_with_shadow' | 'legacy_v1'
export type SearchTokenKeyDomain = 'plaintext' | 'encrypted'
export type SearchTokenDictionaryKind = 'entity_type' | 'field'

export type SearchTokenDbExecutor = Kysely<any> | Transaction<any>
export type SearchTokenProbeExecutor = Partial<QueryExecutorProvider> & { isTransaction?: boolean }

type ScopedIdRead = (
  executor: QueryExecutorProvider,
  statement: OperationNodeSource,
  column: string,
  readDirectly: () => Promise<string[]>,
) => Promise<string[]>

export type SearchTokenKeyMaterial = {
  key: Buffer
  keyVersion: number
  scope: 'tenant' | 'instance'
  domain?: SearchTokenKeyDomain
}

export type SearchTokenKeySet = {
  plaintext: SearchTokenKeyMaterial
  encrypted: SearchTokenKeyMaterial
  keyVersion: number
  scope: 'tenant' | 'instance'
}

export type KeyedSearchTokenHash = {
  hash: string
  keyVersion: number
}

export type SearchTokenKeyDeps = {
  encryptionService?: unknown
  kmsService?: unknown
}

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
  hashLegacyToken(normalizedToken: string, config?: unknown): string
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

export interface SearchTokenProvider {
  readonly id: string
  readonly contractVersion: 1
  readonly postgresSupport: SearchTokenPostgresSupport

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

  replaceForRecord(db: SearchTokenDbExecutor, input: LogicalRecordWriteInput): Promise<void>
  replaceForBatch(db: SearchTokenDbExecutor, input: LogicalBatchWriteInput): Promise<void>
  deleteForRecord(db: SearchTokenDbExecutor, input: LogicalRecordDeleteInput): Promise<void>
  purgeEntity(db: SearchTokenDbExecutor, input: LogicalEntityPurgeInput): Promise<void>
  purgeOrphans(db: SearchTokenDbExecutor, input: LogicalOrphanPurgeInput): Promise<void>
  retireScopedCatalogue(db: SearchTokenDbExecutor, input: LogicalCatalogueRetireInput): Promise<void>
}
