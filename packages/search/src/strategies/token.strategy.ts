import { type Kysely, sql } from 'kysely'
import type {
  SearchStrategy,
  SearchStrategyId,
  SearchOptions,
  SearchResult,
  IndexableRecord,
} from '../types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import type { WriteKeyService } from '@open-mercato/shared/lib/encryption/serviceKeys'
import type { SearchTokenKeyDeps } from '@open-mercato/shared/lib/search/tokenKey'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { getActiveSearchTokenProvider } from '@open-mercato/shared/lib/search/tokenProvider'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  buildCustomFieldDefinitionIndexFromRows,
  normalizeDefinitionKey,
  selectDefinitionForRecord,
  type CustomFieldDefinitionRow,
} from '@open-mercato/shared/lib/crud/custom-field-definition-index'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { runReadWithFallback } from '@open-mercato/shared/lib/db/read-routing'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildIndexDocFilterExists } from '../lib/index-doc-filter'
import { buildSearchAccessPredicate } from '../lib/access-restrictions'

const logger = createLogger('search').child({ component: 'token-strategy' })

type SearchTokenEncryptionLookupService = WriteKeyService & {
  getEncryptedFieldNames?: (
    entityId: string,
    tenantId?: string | null,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean },
  ) => Promise<string[]>
}

type CustomFieldDefsDatabase = {
  custom_field_defs: {
    key: string
    entity_id: string
    kind: string | null
    config_json: unknown
    organization_id: string | null
    tenant_id: string | null
    is_active: boolean
    deleted_at: Date | null
    updated_at: Date | null
  }
}

type SearchTokensTablesDatabase = {
  search_tokens: {
    entity_type: string
    entity_id: string
    tenant_id: string | null
    organization_id: string | null
    field: string
    token_hash: string
    token: string | null
  }
  search_tokens_v2: {
    entity_type_id: number
    entity_id: string
    tenant_id: string | null
    organization_id: string | null
    field_id: number
    token_hash: string
  }
  search_token_entity_types: {
    id: number
    name: string
  }
  search_token_fields: {
    id: number
    name: string
  }
  custom_entities_storage: {
    entity_type: string
    entity_id: string
    tenant_id: string | null
    organization_id: string | null
  }
}

export type TokenStrategyReadDatabase = SearchTokensTablesDatabase & {
  entity_indexes: {
    entity_type: string
    entity_id: string
    doc: Record<string, unknown>
    tenant_id: string | null
    organization_id: string | null
    deleted_at: Date | null
  }
}

export type TokenStrategyWriteDatabase = SearchTokensTablesDatabase & CustomFieldDefsDatabase

/**
 * Configuration for TokenSearchStrategy.
 */
export type TokenStrategyConfig = {
  /**
   * Share of query words a record must match (0-1 ratio, default 1 = every word). Each word is
   * looked up as one full-word hash, which also matches longer indexed words it prefixes. Records
   * below that share are returned too, after the full matches and flagged `partialMatch`; callers
   * keep them only when no full match survives their own filters (`preferFullMatches`).
   */
  minMatchRatio?: number
  /** Default limit for search results */
  defaultLimit?: number
  /** Optional tenant encryption service for per-tenant search-token HKDF key resolution */
  encryptionService?: SearchTokenEncryptionLookupService | null
  /** Optional KMS service for instance/system search-token HKDF key resolution */
  kmsService?: KmsService | null
  /** Optional read-replica-aware Kysely resolver used for search reads only */
  readDb?: () => Kysely<TokenStrategyReadDatabase>
}

const SQL_IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i

function assertSafeSqlIdentifier(value: string, label: string): string {
  if (!SQL_IDENTIFIER_RE.test(value)) {
    throw new Error(`[internal] TokenSearchStrategy: invalid SQL identifier for ${label}: ${value}`)
  }
  return value
}

function normalizeOrganizationIds(options: SearchOptions): string[] | null {
  const single = typeof options.organizationId === 'string' ? options.organizationId.trim() : ''
  if (single) return [single]
  if (!Array.isArray(options.organizationIds)) return null
  return Array.from(new Set(
    options.organizationIds
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter((value) => value.length > 0),
  ))
}

const CF_ALIAS_PREFIX = 'cf_'
const CF_CANONICAL_PREFIX = 'cf:'
const TOKEN_STRATEGY_CF_DEFS_SAVEPOINT = 'om_token_strategy_cf_defs'

function normalizeCustomFieldKeys(
  fields: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!fields) return fields
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (!key.startsWith(CF_ALIAS_PREFIX)) {
      normalized[key] = value
      continue
    }
    const canonical = `${CF_CANONICAL_PREFIX}${key.slice(CF_ALIAS_PREFIX.length)}`
    if (canonical in fields) continue
    normalized[canonical] = value
  }
  return normalized
}

/**
 * TokenSearchStrategy provides hash-based search backed by the active `SearchTokenProvider`.
 * This strategy is always available and serves as a fallback when other strategies fail.
 */
export class TokenSearchStrategy implements SearchStrategy {
  readonly id: SearchStrategyId = 'tokens'
  readonly name = 'Token Search'
  readonly priority = 10 // Lowest priority, always available as fallback
  readonly supportsIndexDocFilter = true
  readonly supportsAccessTerms = true
  readonly supportsFieldFilter = true

  private readonly minMatchRatio: number
  private readonly defaultLimit: number
  private readonly keyDeps?: SearchTokenKeyDeps
  private readonly encryptionService?: SearchTokenEncryptionLookupService | null
  private readonly dbSource: Kysely<TokenStrategyWriteDatabase> | (() => Kysely<TokenStrategyWriteDatabase>)
  private readonly readDbResolver?: () => Kysely<TokenStrategyReadDatabase>

  constructor(
    db: Kysely<TokenStrategyWriteDatabase> | (() => Kysely<TokenStrategyWriteDatabase>),
    config?: TokenStrategyConfig,
  ) {
    this.dbSource = db
    this.readDbResolver = config?.readDb
    this.minMatchRatio = config?.minMatchRatio ?? 1
    this.defaultLimit = config?.defaultLimit ?? 50
    this.encryptionService = config?.encryptionService ?? null
    if (config?.encryptionService !== undefined || config?.kmsService !== undefined) {
      this.keyDeps = {
        encryptionService: config.encryptionService ?? null,
        kmsService: config.kmsService ?? null,
      }
    }
  }

  private getWriteDb(): Kysely<TokenStrategyWriteDatabase> {
    return typeof this.dbSource === 'function' ? this.dbSource() : this.dbSource
  }

  private getReadDb(): Kysely<TokenStrategyReadDatabase> | Kysely<TokenStrategyWriteDatabase> {
    return this.readDbResolver ? this.readDbResolver() : this.getWriteDb()
  }

  async isAvailable(): Promise<boolean> {
    return resolveSearchConfig().enabled
  }

  async ensureReady(): Promise<void> {
    // No initialization needed
  }

  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const config = resolveSearchConfig()
    if (!config.enabled) return []

    const organizationIds = normalizeOrganizationIds(options)
    if (organizationIds && organizationIds.length === 0) return []
    const allowedFields = options.fields !== undefined
      ? Array.from(new Set(
          options.fields
            .map((value) => (typeof value === 'string' ? value.trim() : ''))
            .filter((value) => value.length > 0),
        ))
      : undefined
    if (allowedFields !== undefined && allowedFields.length === 0) return []

    // Dynamically import tokenization to avoid circular dependencies
    const { tokenizeQuery } = await import('@open-mercato/shared/lib/search/tokenize')
    const { resolveSearchMaxQueryTerms } = await import('@open-mercato/shared/lib/search/config')
    const { getSearchModuleConfigs } = await import('@open-mercato/shared/modules/search')
    const {
      CUSTOMERS_BASE_ENTITY_TYPE,
      indexesCustomerBaseEntity,
      listSearchTokenExcludedEntityTypes,
    } = await import(
      '@open-mercato/core/modules/query_index/lib/search-entity-policy'
    )
    const { resolveQueryIndexSearchScope, buildQueryIndexSearchScopePredicate } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    const globalTypes = new Set(scope.tenantGlobalEntityTypes)

    const moduleConfigs = getSearchModuleConfigs()
    const enabledConfiguredEntityTypes = new Set<string>()
    const disabledConfiguredEntityTypes = new Set<string>()
    for (const moduleConfig of moduleConfigs) {
      for (const entityConfig of moduleConfig.entities) {
        const entityId = String(entityConfig.entityId)
        if (entityConfig.enabled === false) {
          disabledConfiguredEntityTypes.add(entityId)
        } else {
          enabledConfiguredEntityTypes.add(entityId)
        }
      }
    }
    const customerBaseOptIn = indexesCustomerBaseEntity()
    const excludedEntityTypeSet = new Set<string>(listSearchTokenExcludedEntityTypes())
    for (const entityId of disabledConfiguredEntityTypes) {
      if (enabledConfiguredEntityTypes.has(entityId)) continue
      if (customerBaseOptIn && entityId === CUSTOMERS_BASE_ENTITY_TYPE) continue
      excludedEntityTypeSet.add(entityId)
    }

    const excludedEntityTypes = Array.from(excludedEntityTypeSet)
    const requestedEntityTypes = options.entityTypes?.length
      ? options.entityTypes.filter((entityType) => !excludedEntityTypes.includes(entityType))
      : undefined
    if (options.entityTypes?.length && !requestedEntityTypes?.length) return []

    const { tokens, hashes } = tokenizeQuery(query, config, { maxTerms: resolveSearchMaxQueryTerms(config) })
    if (tokens.length === 0) return []

    const minMatches = Math.min(tokens.length, Math.max(1, Math.ceil(tokens.length * this.minMatchRatio)))
    const limit = options.limit ?? this.defaultLimit

    const globalEntityTypes = requestedEntityTypes
      ? requestedEntityTypes.filter((entityType) => globalTypes.has(entityType))
      : scope.tenantGlobalEntityTypes.filter((entityType) => !excludedEntityTypes.includes(entityType))

    const blockedSet = new Set<string>(scope.blockedEntityTypes)
    const excludedSet = new Set<string>(excludedEntityTypes)

    const parentSourceArms: Array<{
      profileEntityId: string
      parentEntityId: string
      joinTable: string
      profileIdColumn: string
      parentIdColumn: string
    }> = []
    for (const moduleConfig of moduleConfigs) {
      for (const entityConfig of moduleConfig.entities) {
        if (entityConfig.enabled === false || !entityConfig.tokenParentSource) continue
        const profileEntityId = String(entityConfig.entityId)
        const parentEntityId = String(entityConfig.tokenParentSource.entityId)
        if (excludedSet.has(profileEntityId) || blockedSet.has(profileEntityId)) continue
        if (requestedEntityTypes !== undefined && !requestedEntityTypes.includes(profileEntityId)) continue
        parentSourceArms.push({
          profileEntityId,
          parentEntityId,
          joinTable: assertSafeSqlIdentifier(entityConfig.tokenParentSource.joinTable, 'tokenParentSource.joinTable'),
          profileIdColumn: assertSafeSqlIdentifier(
            entityConfig.tokenParentSource.profileIdColumn ?? 'id',
            'tokenParentSource.profileIdColumn',
          ),
          parentIdColumn: assertSafeSqlIdentifier(
            entityConfig.tokenParentSource.parentIdColumn,
            'tokenParentSource.parentIdColumn',
          ),
        })
      }
    }

    const candidates = await runReadWithFallback(() => getActiveSearchTokenProvider().searchRankedCandidates(this.getReadDb(), {
      tenantId: options.tenantId,
      organizationIds,
      tokens,
      legacyHashes: hashes,
      requestedEntityTypes,
      excludedEntityTypes,
      blockedEntityTypes: scope.blockedEntityTypes,
      globalEntityTypes,
      parentSourceArms,
      limit,
      offset: options.offset,
      ...(allowedFields !== undefined ? { fields: allowedFields } : {}),
      keyDeps: this.keyDeps,
      buildEligibilityPredicate: (projection) =>
        buildQueryIndexSearchScopePredicate(
          scope,
          {
            entityTypeRef: projection.entityTypeRef,
            recordIdRef: projection.recordIdRef,
            organizationIdRef: projection.organizationIdRef,
          },
          options.tenantId,
        ),
      ...(options.indexDocFilter
        ? {
            buildIndexDocPredicate: (projection) =>
              buildIndexDocFilterExists(options.indexDocFilter!, {
                entityTypeRef: projection.entityTypeRef,
                recordIdRef: projection.recordIdRef,
                tenantIdRef: projection.tenantIdRef,
                tenantGlobalEntityTypes: globalEntityTypes,
              }),
          }
        : {}),
      ...(options.accessRestrictions?.length
        ? {
            buildAccessPredicate: (projection) =>
              buildSearchAccessPredicate(options.accessRestrictions, {
                entityTypeRef: projection.entityTypeRef,
                recordIdRef: projection.recordIdRef,
                recordIdIsUuid: projection.recordIdIsUuid,
              }) ?? sql<boolean>`true`,
          }
        : {}),
    }))

    return candidates.map((candidate) => ({
      entityId: candidate.entityType as EntityId,
      recordId: candidate.recordId,
      score: candidate.matchCount / tokens.length,
      source: this.id,
      organizationId: candidate.organizationId,
      ...(candidate.matchCount < minMatches ? { partialMatch: true } : {}),
    }))
  }

  private isInTransaction(db: Kysely<TokenStrategyWriteDatabase>): boolean {
    return (db as { isTransaction?: boolean }).isTransaction === true
  }

  private async resolvePolicyMetadataForDocs(
    records: ReadonlyArray<{
      entityType: string
      tenantId: string | null
      organizationId: string | null
      doc: Record<string, unknown> | null | undefined
    }>,
  ): Promise<Array<{ encryptedFields: Set<string> | null; multilineCustomFields: Set<string> }>> {
    const { resolveEncryptedFieldsForTokenPolicy } = await import(
      '@open-mercato/core/modules/query_index/lib/search-tokens'
    )
    const { resolveEntitySearchFieldPolicy } = await import(
      '@open-mercato/shared/lib/search/fieldPolicy'
    )

    const cfKeysByEntity = new Map<string, {
      keys: Set<string>
      tenantIds: Set<string>
      organizationIds: Set<string>
    }>()
    for (const record of records) {
      if (!record.doc) continue
      for (const key of Object.keys(record.doc)) {
        if (!key.startsWith('cf:')) continue
        const bare = key.slice(3)
        if (!bare) continue
        let bucket = cfKeysByEntity.get(record.entityType)
        if (!bucket) {
          bucket = {
            keys: new Set<string>(),
            tenantIds: new Set<string>(),
            organizationIds: new Set<string>(),
          }
          cfKeysByEntity.set(record.entityType, bucket)
        }
        bucket.keys.add(bare)
        if (record.tenantId) bucket.tenantIds.add(record.tenantId)
        if (record.organizationId) bucket.organizationIds.add(record.organizationId)
      }
    }

    const defIndexByEntity = new Map<string, ReturnType<typeof buildCustomFieldDefinitionIndexFromRows> | null>()
    const writeDb = this.getWriteDb()
    const typedDb: Kysely<CustomFieldDefsDatabase> = writeDb
    const inTransaction = this.isInTransaction(writeDb)
    const canUseSavepoint = inTransaction && typeof (typedDb as { getExecutor?: unknown })?.getExecutor === 'function'
    for (const [entityType, bucket] of cfKeysByEntity.entries()) {
      if (typeof typedDb?.selectFrom !== 'function') {
        defIndexByEntity.set(entityType, null)
        continue
      }
      let savepointCreated = false
      try {
        if (canUseSavepoint) {
          await sql.raw(`SAVEPOINT ${TOKEN_STRATEGY_CF_DEFS_SAVEPOINT}`).execute(typedDb)
          savepointCreated = true
        }
        let defQuery = typedDb
          .selectFrom('custom_field_defs')
          .select(['key', 'kind', 'config_json', 'organization_id', 'tenant_id', 'updated_at'])
          .where('entity_id', '=', entityType)
          .where('key', 'in', Array.from(bucket.keys))
          .where('is_active', '=', true)
          .where('deleted_at', 'is', null)
        const tenantList = Array.from(bucket.tenantIds)
        if (tenantList.length > 0) {
          defQuery = defQuery.where((eb) => eb.or([
            eb('tenant_id', 'in', tenantList),
            eb('tenant_id', 'is', null),
          ]))
        } else {
          defQuery = defQuery.where('tenant_id', 'is', null)
        }
        const organizationList = Array.from(bucket.organizationIds)
        if (organizationList.length > 0) {
          defQuery = defQuery.where((eb) => eb.or([
            eb('organization_id', 'in', organizationList),
            eb('organization_id', 'is', null),
          ]))
        } else {
          defQuery = defQuery.where('organization_id', 'is', null)
        }
        const defRows = await defQuery.execute()
        if (savepointCreated) {
          await sql.raw(`RELEASE SAVEPOINT ${TOKEN_STRATEGY_CF_DEFS_SAVEPOINT}`).execute(typedDb)
          savepointCreated = false
        }
        defIndexByEntity.set(
          entityType,
          buildCustomFieldDefinitionIndexFromRows(
            defRows.map((row): CustomFieldDefinitionRow => ({
              key: String(row.key ?? ''),
              entityId: entityType,
              kind: typeof row.kind === 'string' ? row.kind : null,
              configJson: row.config_json,
              organizationId: row.organization_id ?? null,
              tenantId: row.tenant_id ?? null,
              deletedAt: null,
              updatedAt: row.updated_at ?? null,
            })),
            { organizationIds: organizationList },
          ),
        )
      } catch (error) {
        let savepointRecovered = false
        if (savepointCreated) {
          try {
            await sql.raw(`ROLLBACK TO SAVEPOINT ${TOKEN_STRATEGY_CF_DEFS_SAVEPOINT}`).execute(typedDb)
            await sql.raw(`RELEASE SAVEPOINT ${TOKEN_STRATEGY_CF_DEFS_SAVEPOINT}`).execute(typedDb)
            savepointRecovered = true
          } catch {
            // Outer transaction cannot be recovered via savepoint; rethrow below.
          }
        }
        logger.warn('Failed to load custom_field_defs for TokenSearchStrategy write; failing closed', {
          entityType,
          err: error,
        })
        try {
          reportTelemetryError(error, {
            module: 'search',
            code: 'search.token_strategy_cf_defs_failed',
            attributes: { entityType },
          })
        } catch {
          // Telemetry faults must never fail indexing.
        }
        if (inTransaction && !savepointRecovered) {
          throw error
        }
        defIndexByEntity.set(entityType, null)
      }
    }

    const encryptionEnabled = isTenantDataEncryptionEnabled()
    const hasEncryptionLookup = typeof this.encryptionService?.getEncryptedFieldNames === 'function'
    const baseEncryptedCache = new Map<string, Set<string> | null>()
    const results: Array<{ encryptedFields: Set<string> | null; multilineCustomFields: Set<string> }> = []

    for (const record of records) {
      const multilineCustomFields = new Set<string>()
      let encryptedCustomFields: Set<string> | null = new Set<string>()

      if (record.doc) {
        const hasCfKeys = Object.keys(record.doc).some((key) => key.startsWith('cf:'))
        if (hasCfKeys) {
          const defIndex = defIndexByEntity.get(record.entityType) ?? null
          if (!defIndex) {
            encryptedCustomFields = encryptionEnabled ? null : new Set<string>()
          } else {
            for (const key of Object.keys(record.doc)) {
              if (!key.startsWith('cf:')) continue
              const bare = key.slice(3)
              const definitions = defIndex.get(normalizeDefinitionKey(bare)) ?? []
              const scopedDefinitions = definitions.filter((candidate) => {
                const candidateTenantId = candidate.tenantId ?? null
                const candidateOrgId = candidate.organizationId ?? null
                if (candidateTenantId !== null && candidateTenantId !== record.tenantId) {
                  return false
                }
                if (candidateOrgId !== null && candidateOrgId !== record.organizationId) {
                  return false
                }
                return true
              })
              const def = selectDefinitionForRecord(scopedDefinitions, record.organizationId, record.tenantId)
              if (!def) continue
              const normalizedCf = `cf:${bare.toLowerCase()}`
              if (encryptionEnabled && def.encrypted === true) encryptedCustomFields.add(normalizedCf)
              if (def.kind === 'multiline') multilineCustomFields.add(normalizedCf)
            }
          }
        }
      }

      if (encryptedCustomFields === null) {
        results.push({ encryptedFields: null, multilineCustomFields })
        continue
      }

      if (!encryptionEnabled) {
        results.push({ encryptedFields: encryptedCustomFields, multilineCustomFields })
        continue
      }

      if (!hasEncryptionLookup) {
        results.push({ encryptedFields: null, multilineCustomFields })
        continue
      }

      const policy = resolveEntitySearchFieldPolicy(record.entityType)
      const cacheKey = `${record.entityType}|${record.tenantId ?? '__null__'}|${record.organizationId ?? '__null__'}`
      let baseEncrypted: Set<string> | null
      const cached = baseEncryptedCache.get(cacheKey)
      if (cached !== undefined) {
        baseEncrypted = cached
      } else {
        const getEncryptedFieldNames = this.encryptionService!.getEncryptedFieldNames!.bind(this.encryptionService)
        baseEncrypted = await resolveEncryptedFieldsForTokenPolicy({
          entityType: record.entityType,
          tenantId: record.tenantId,
          organizationId: record.organizationId,
          encryption: { getEncryptedFieldNames },
          policy,
        })
        baseEncryptedCache.set(cacheKey, baseEncrypted)
      }

      if (baseEncrypted === null) {
        results.push({ encryptedFields: null, multilineCustomFields })
      } else {
        const merged = new Set<string>(baseEncrypted)
        for (const field of encryptedCustomFields) merged.add(field)
        results.push({ encryptedFields: merged, multilineCustomFields })
      }
    }

    return results
  }

  async index(record: IndexableRecord): Promise<void> {
    if (!resolveSearchConfig().enabled) return

    const { replaceSearchTokensForRecord } = await import(
      '@open-mercato/core/modules/query_index/lib/search-tokens'
    )

    const writeDb = this.getWriteDb()
    const { resolveQueryIndexSearchScope, filterQueryIndexSearchRecords } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    if (!(await filterQueryIndexSearchRecords(writeDb, scope, [record])).length) return
    const global = scope.tenantGlobalEntityTypes.includes(record.entityId)
    const normalizedDoc = normalizeCustomFieldKeys(record.fields)
    const tenantId = global ? null : record.tenantId
    const organizationId = global ? null : (record.organizationId ?? null)
    const [policyMeta] = await this.resolvePolicyMetadataForDocs([{
      entityType: record.entityId,
      tenantId,
      organizationId,
      doc: normalizedDoc,
    }])
    await replaceSearchTokensForRecord(writeDb, {
      entityType: record.entityId,
      recordId: record.recordId,
      tenantId,
      organizationId,
      doc: normalizedDoc,
      encryptedFields: policyMeta?.encryptedFields,
      multilineCustomFields: policyMeta?.multilineCustomFields,
      keyDeps: this.keyDeps,
    }, {
      ...(this.isInTransaction(writeDb) ? { trx: writeDb } : {}),
      scopeDeleteToDocFields: true,
    })
  }

  async delete(entityId: EntityId, recordId: string, tenantId: string): Promise<void> {
    const { deleteSearchTokensForRecord } = await import(
      '@open-mercato/core/modules/query_index/lib/search-tokens'
    )

    const writeDb = this.getWriteDb()
    const { resolveQueryIndexSearchScope } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    await deleteSearchTokensForRecord(writeDb, {
      entityType: entityId,
      recordId,
      tenantId: scope.tenantGlobalEntityTypes.includes(entityId) ? null : tenantId,
      anyOrganization: true,
    }, this.isInTransaction(writeDb) ? { trx: writeDb } : undefined)
  }

  async bulkIndex(records: IndexableRecord[]): Promise<void> {
    if (records.length === 0 || !resolveSearchConfig().enabled) return

    const { replaceSearchTokensForBatch } = await import(
      '@open-mercato/core/modules/query_index/lib/search-tokens'
    )

    const writeDb = this.getWriteDb()
    const { resolveQueryIndexSearchScope, filterQueryIndexSearchRecords } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    const allowedRecords = await filterQueryIndexSearchRecords(writeDb, scope, records)
    const normalizedEntries = allowedRecords.map((record) => {
      const global = scope.tenantGlobalEntityTypes.includes(record.entityId)
      return {
        entityType: record.entityId,
        recordId: record.recordId,
        tenantId: global ? null : record.tenantId,
        organizationId: global ? null : (record.organizationId ?? null),
        doc: normalizeCustomFieldKeys(record.fields) as Record<string, unknown>,
      }
    })
    const policyMetas = await this.resolvePolicyMetadataForDocs(normalizedEntries)
    const payloads = normalizedEntries.map((entry, idx) => ({
      ...entry,
      encryptedFields: policyMetas[idx]?.encryptedFields,
      multilineCustomFields: policyMetas[idx]?.multilineCustomFields,
      keyDeps: this.keyDeps,
    }))

    if (payloads.length) {
      await replaceSearchTokensForBatch(writeDb, payloads, {
        ...(this.isInTransaction(writeDb) ? { trx: writeDb } : {}),
        scopeDeleteToDocFields: true,
      })
    }
  }

  async purge(entityId: EntityId, tenantId: string, organizationId?: string | null): Promise<void> {
    const writeDb = this.getWriteDb()
    const normalizedOrganizationId =
      typeof organizationId === 'string' && organizationId.trim().length > 0 ? organizationId.trim() : null
    await getActiveSearchTokenProvider().purgeEntity(writeDb, {
      entityType: entityId,
      tenantId,
      organizationId: normalizedOrganizationId,
      ...(this.isInTransaction(writeDb) ? { trx: writeDb } : {}),
    })
  }
}
