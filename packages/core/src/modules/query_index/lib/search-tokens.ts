import type { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, type Transaction } from 'kysely'
import {
  isSearchFieldBlocklisted,
  resolveSearchConfig,
  resolveSearchLongTextPartials,
  resolveSearchTokenLimits,
  type SearchConfig,
} from '@open-mercato/shared/lib/search/config'
import {
  DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS,
  extractSearchTokenTexts,
  isHashOnlySearchField,
  isKnownNumericSearchField,
  isLongTextSearchField,
  isTokenExcludedSearchField,
  normalizeSearchPolicyFieldName,
  resolveEntitySearchFieldPolicy,
  resolveJsonTokenPathsForField,
  type ResolvedEntitySearchFieldPolicy,
} from '@open-mercato/shared/lib/search/fieldPolicy'
import {
  hashSearchToken,
  type SearchTokenKeyDeps,
  type SearchTokenKeyDomain,
  type SearchTokenKeyMaterial,
  type SearchTokenKeySet,
} from '@open-mercato/shared/lib/search/tokenKey'
import {
  getActiveSearchTokenPostgresSupport,
  getActiveSearchTokenProvider,
  sanitizeSearchTokenWriteKeyUnavailableError,
  type LogicalBatchRecordEntry,
  type LogicalExcludedBatchRecord,
  type SearchTokenDbExecutor,
} from '@open-mercato/shared/lib/search/tokenProvider'
import { hashToken, tokenizeIndexField } from '@open-mercato/shared/lib/search/tokenize'
import { fieldNameCandidates } from '@open-mercato/shared/lib/query/encrypted-sort'
import { isReservedSystemEntityType } from '@open-mercato/shared/lib/entities/system-entities'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { createKmsService, resolveEncryptionMode, type KmsService } from '@open-mercato/shared/lib/encryption/kms'
import type { DecryptStatus, TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isIndexDocEnrichedKey } from './doc-enrichers'
import { isAddressValuesIndexField } from '@open-mercato/core/modules/entities/lib/addressCustomFieldPolicy'
import { AGGREGATE_SEARCH_FIELD } from './document'
import { isQueryIndexEntityExcluded } from './entity-exclusions'

const logger = createLogger('query_index').child({ component: 'search-tokens' })

const TOKEN_EXCLUDED_ENTITY_TYPES = new Set([
  'audit_logs:action_log',
  'audit_logs:access_log',
  'communication_channels:external_conversation',
  'communication_channels:external_message',
  'communication_channels:message_channel_link',
])

export const SEARCH_TOKEN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isSearchTokenUuid(value: unknown): value is string {
  return typeof value === 'string' && SEARCH_TOKEN_UUID_RE.test(value)
}

export function normalizeSearchTokenUuid(value: string): string {
  return value.trim().toLowerCase()
}

export async function runReadCommittedTransaction<T>(
  db: Kysely<any>,
  callback: (trx: SearchTokenExecutor) => Promise<T>,
): Promise<T> {
  if ((db as { isTransaction?: boolean }).isTransaction === true) {
    return await callback(db as unknown as SearchTokenExecutor)
  }
  const builder = db.transaction() as any
  const scoped = typeof builder.setIsolationLevel === 'function'
    ? builder.setIsolationLevel('read committed')
    : builder
  return await scoped.execute(callback)
}

export function isTokenExcludedEntityType(entityType: string): boolean {
  return TOKEN_EXCLUDED_ENTITY_TYPES.has(entityType)
    || isReservedSystemEntityType(entityType)
    || isQueryIndexEntityExcluded(entityType)
}

const warnedNonUuidEntityTypes = new Set<string>()

export function logNonUuidSearchTokenSkip(entityType: string): void {
  if (warnedNonUuidEntityTypes.has(entityType)) return
  warnedNonUuidEntityTypes.add(entityType)
  logger.debug('Skipped search_tokens write for non-UUID recordId', { entityType })
}

export type EncryptionFieldNameLookup = Pick<TenantDataEncryptionService, 'getEncryptedFieldNames'> | null | undefined

/**
 * Resolves the lowercased set of encrypted field names (base columns + `cf:*` keys)
 * used for both token omission policy (preserving encrypted enum/metadata fields) and
 * 2-domain HKDF key selection (`'encrypted'` vs `'plaintext'`). Returns `null`
 * (fail-closed sentinel) if either the runtime `encryption_maps` lookup or the
 * `custom_field_defs` lookup failed while `TENANT_DATA_ENCRYPTION` is enabled.
 */
export async function resolveEncryptedFieldsForTokenPolicy(params: {
  entityType: string
  tenantId: string | null
  organizationId?: string | null
  encryption?: EncryptionFieldNameLookup
  encryptedCustomFields?: ReadonlySet<string> | null
  policy?: ResolvedEntitySearchFieldPolicy
  /** Unused; retained for signature compatibility. Encrypted base columns are always resolved when encryption is enabled. */
  candidateDoc?: Record<string, unknown> | null
  em?: EntityManager
  trx?: SearchTokenExecutor
}): Promise<Set<string> | null> {
  if (params.encryptedCustomFields === null) return null
  const result = new Set<string>()
  if (params.encryptedCustomFields) {
    for (const key of params.encryptedCustomFields) {
      const normalized = normalizeSearchPolicyFieldName(key)
      if (normalized) result.add(normalized.startsWith('cf:') ? normalized : `cf:${normalized}`)
    }
  }
  if (!isTenantDataEncryptionEnabled()) {
    return result
  }
  const policy = params.policy ?? resolveEntitySearchFieldPolicy(params.entityType)
  const encryption = params.encryption
  if (!encryption || typeof encryption.getEncryptedFieldNames !== 'function') {
    return null
  }
  const organizationId = params.organizationId ?? null
  const lookupOptions: { ignoreRuntimeHealth: true; em?: EntityManager; trx?: SearchTokenExecutor } = {
    ignoreRuntimeHealth: true,
    ...(params.em ? { em: params.em } : {}),
    ...(params.trx ? { trx: params.trx } : {}),
  }
  try {
    const ownFields = await encryption.getEncryptedFieldNames(params.entityType, params.tenantId, organizationId, lookupOptions)
    for (const field of ownFields) {
      for (const candidate of fieldNameCandidates(field)) {
        const normalized = normalizeSearchPolicyFieldName(candidate)
        if (normalized) result.add(normalized)
      }
    }
    const parentEntityId = policy.tokenParentSource?.entityId
    if (parentEntityId && parentEntityId !== params.entityType) {
      const parentFields = await encryption.getEncryptedFieldNames(parentEntityId, params.tenantId, organizationId, lookupOptions)
      for (const field of parentFields) {
        for (const candidate of fieldNameCandidates(field)) {
          const normalized = normalizeSearchPolicyFieldName(candidate)
          if (normalized) result.add(normalized)
        }
      }
    }
    return result
  } catch (error) {
    logger.warn('Failed to resolve encrypted fields for search-token policy; failing closed', {
      entityType: params.entityType,
      err: error,
    })
    try {
      reportTelemetryError(error, {
        module: 'query_index',
        code: 'query_index.encryption_map_lookup_failed',
        attributes: { entityType: params.entityType },
      })
    } catch {
      // Telemetry failures must not break fail-closed policy resolution.
    }
    return null
  }
}

/**
 * Acquires the transaction-scoped advisory lock shared by live mutations, shadow backfill,
 * and compact rekey for the same `(entity_type, entity_id)`.
 */
export async function acquireSearchTokenShadowLock(
  trx: SearchTokenExecutor,
  entityType: string,
  entityId: string,
): Promise<void> {
  return getActiveSearchTokenPostgresSupport().acquireShadowLock(trx as SearchTokenDbExecutor, entityType, entityId)
}

/**
 * Acquires the shared transaction-scoped shadow advisory locks for a batch of entity IDs
 * in deterministic ascending 64-bit hash-key order in a single SQL statement.
 */
export async function acquireSearchTokenShadowLocks(
  trx: SearchTokenExecutor,
  entityType: string,
  entityIds: Iterable<string>,
): Promise<void> {
  return getActiveSearchTokenPostgresSupport().acquireShadowLocks(trx as SearchTokenDbExecutor, entityType, entityIds)
}

export type SearchTokenRow = {
  entity_type: string
  entity_id: string
  organization_id: string | null
  tenant_id: string | null
  field: string
  token_hash: string
  token?: string | null
}

export type CompactSearchTokenRow = {
  token_hash: string
  tenant_id: string | null
  organization_id: string | null
  entity_id: string
  entity_type: number
  field: number
  key_version: number
}

export type NormalizedSearchToken = {
  field: string
  token: string
  domain: SearchTokenKeyDomain
}

export type BuildTokenOptions = {
  entityType: string
  recordId: string
  organizationId?: string | null
  tenantId?: string | null
  doc?: Record<string, unknown> | null
  config?: SearchConfig
  guardCiphertext?: boolean
  encryptedFields?: ReadonlySet<string> | null
  multilineCustomFields?: ReadonlySet<string>
  parentCopiedFields?: ReadonlySet<string>
  keyDeps?: SearchTokenKeyDeps
  /**
   * Fields the record access hook keeps out of every index (`AccessScopeQueryHook.excludedIndexFields`).
   * They produce no tokens; their existing tokens are removed on the next write. When omitted, the
   * writer entry points resolve them through the registered resolver.
   */
  accessExcludedFields?: ReadonlySet<string>
}

export type SearchTokenAccessExcludedFieldsResolver = (entityType: string, tenantId: string) => Promise<readonly string[]>

let accessExcludedFieldsResolver: SearchTokenAccessExcludedFieldsResolver | null = null

export function setSearchTokenAccessExcludedFieldsResolver(resolver: SearchTokenAccessExcludedFieldsResolver | null): void {
  accessExcludedFieldsResolver = resolver
}

export async function resolveSearchTokenAccessExcludedFields(
  entityType: string,
  tenantId: string | null | undefined,
): Promise<ReadonlySet<string> | undefined> {
  if (!accessExcludedFieldsResolver || !tenantId) return undefined
  const fields = await accessExcludedFieldsResolver(entityType, tenantId)
  return fields.length > 0 ? new Set(fields) : undefined
}

export function createAccessExcludedFieldsLookup(): (entityType: string, tenantId: string | null | undefined) => Promise<ReadonlySet<string> | undefined> {
  const cache = new Map<string, Promise<ReadonlySet<string> | undefined>>()
  return (entityType, tenantId) => {
    const cacheKey = `${entityType}\u0000${tenantId ?? ''}`
    const cached = cache.get(cacheKey)
    if (cached) return cached
    const pending = resolveSearchTokenAccessExcludedFields(entityType, tenantId)
    cache.set(cacheKey, pending)
    return pending
  }
}

const DEFAULT_SCOPE = { organizationId: null, tenantId: null }
type SearchTokenExecutor = Kysely<any> | Transaction<any>

export const isSearchDebugEnabled = (): boolean => {
  return parseBooleanToken(process.env.OM_SEARCH_DEBUG ?? '') === true
}

const debug = (event: string, payload: Record<string, unknown>) => {
  if (!isSearchDebugEnabled()) return
  try {
    logger.debug('Search token event', { event, payload })
  } catch {
    // ignore
  }
}

function collectTextValues(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) {
    const out: string[] = []
    for (const entry of value) {
      if (typeof entry === 'string') out.push(entry)
    }
    return out
  }
  return []
}

let guardKmsService: KmsService | null = null

function shouldGuardCiphertext(): boolean {
  guardKmsService ??= createKmsService()
  return resolveEncryptionMode(guardKmsService) !== 'active'
}

export type CiphertextGuardSource = { isEnabled?: () => boolean } | null | undefined

export function resolveCiphertextGuard(encryption: CiphertextGuardSource, status?: DecryptStatus): boolean {
  if (typeof status?.readKeyAvailable === 'boolean') return !status.readKeyAvailable
  if (typeof encryption?.isEnabled !== 'function') return shouldGuardCiphertext()
  return !encryption.isEnabled()
}

function ciphertextFieldsOf(
  doc: Record<string, unknown> | null | undefined,
  guard: boolean,
): Set<string> {
  const fields = new Set<string>()
  if (!guard || !doc) return fields
  for (const [field, value] of Object.entries(doc)) {
    const values = collectTextValues(value)
    if (values.length && values.some((text) => looksLikeEncryptedPayload(text))) fields.add(field)
  }
  return fields
}

function guardedFieldsOf(
  doc: Record<string, unknown> | null | undefined,
  ciphertextFields: Set<string>,
  config: SearchConfig,
  entityType: string | null,
): Set<string> {
  if (!doc || !ciphertextFields.size || !(AGGREGATE_SEARCH_FIELD in doc)) return ciphertextFields
  for (const field of ciphertextFields) {
    if (field === AGGREGATE_SEARCH_FIELD) continue
    if (!shouldIndexField(field, doc[field], config, entityType)) continue
    return new Set([...ciphertextFields, AGGREGATE_SEARCH_FIELD])
  }
  return ciphertextFields
}

const warnedCiphertextEntities = new Set<string>()

function warnCiphertextSkipped(entityType: string, tenantId: string | null, fields: Set<string>): void {
  if (!fields.size) return
  const key = `${entityType}|${tenantId ?? ''}`
  if (warnedCiphertextEntities.has(key)) return
  warnedCiphertextEntities.add(key)
  logger.warn(
    'Search indexing skipped ciphertext fields and preserved their existing tokens. '
      + 'This means TENANT_DATA_ENCRYPTION was switched off while encrypted data was still at rest. '
      + 'Run `mercato entities decrypt-database` and reindex; until then these fields are not searchable.',
    { entityType, tenantId, fields: Array.from(fields).sort((left, right) => left.localeCompare(right)) },
  )
}

/** Test seam: both the warning above and the KMS behind the guard are once-per-process. */
export function resetCiphertextGuardState(): void {
  warnedCiphertextEntities.clear()
  warnedNonUuidEntityTypes.clear()
  guardKmsService = null
}

type FieldPolicyCheckContext = {
  policy?: ResolvedEntitySearchFieldPolicy
  encryptedFields?: ReadonlySet<string> | null
  normalizedEncryptedFields?: ReadonlySet<string>
  parentCopiedFields?: ReadonlySet<string>
}

function buildNormalizedEncryptedFieldSet(
  encryptedFields: ReadonlySet<string> | null | undefined,
): ReadonlySet<string> | undefined {
  if (!encryptedFields || encryptedFields.size === 0) return undefined
  const normalized = new Set<string>()
  for (const entry of encryptedFields) {
    const trimmed = String(entry ?? '').trim()
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    if (lower.startsWith('cf:')) {
      const bare = trimmed.slice(3).trim()
      if (!bare) continue
      const lowerBare = bare.toLowerCase()
      normalized.add(`cf:${lowerBare}`)
      for (const candidate of fieldNameCandidates(bare)) {
        const normCandidate = normalizeSearchPolicyFieldName(candidate)
        if (normCandidate) normalized.add(`cf:${normCandidate}`)
      }
      continue
    }
    normalized.add(lower)
    for (const candidate of fieldNameCandidates(trimmed)) {
      const normCandidate = normalizeSearchPolicyFieldName(candidate)
      if (normCandidate) normalized.add(normCandidate)
    }
  }
  return normalized.size > 0 ? normalized : undefined
}

function isAccessExcludedSearchField(field: string, normalizedExcludedFields: ReadonlySet<string> | undefined): boolean {
  if (!normalizedExcludedFields) return false
  if (isEncryptedSearchField(field, normalizedExcludedFields)) return true
  const trimmed = field.trim()
  if (!trimmed.toLowerCase().startsWith('cf:')) return false
  return isEncryptedSearchField(trimmed.slice(3), normalizedExcludedFields)
}

function isEncryptedSearchField(
  field: string,
  normalizedEncryptedFields: ReadonlySet<string> | undefined,
): boolean {
  if (!normalizedEncryptedFields || normalizedEncryptedFields.size === 0) return false
  const trimmed = field.trim()
  if (!trimmed) return false
  const lower = trimmed.toLowerCase()
  if (normalizedEncryptedFields.has(lower)) return true
  if (lower.startsWith('cf:')) {
    const bare = trimmed.slice(3).trim()
    if (!bare) return false
    for (const candidate of fieldNameCandidates(bare)) {
      const norm = normalizeSearchPolicyFieldName(candidate)
      if (norm && normalizedEncryptedFields.has(`cf:${norm}`)) return true
    }
    return false
  }
  for (const candidate of fieldNameCandidates(trimmed)) {
    const norm = normalizeSearchPolicyFieldName(candidate)
    if (norm && normalizedEncryptedFields.has(norm)) return true
  }
  return false
}

export function assertCompactEncryptedFieldsResolved(
  encryptedFields: ReadonlySet<string> | null | undefined,
  entityType: string,
): asserts encryptedFields is ReadonlySet<string> {
  if (!isTenantDataEncryptionEnabled()) return
  if (encryptedFields !== null && encryptedFields !== undefined) return
  const sanitized = new EncryptionUnavailableError()
  logger.warn('Search token compact write refused because encrypted field policy could not be resolved', {
    entityType,
    code: sanitized.code,
  })
  try {
    reportTelemetryError(sanitized, {
      module: 'query_index',
      code: 'query_index.search_token_encrypted_fields_unavailable',
      attributes: { entityType },
    })
  } catch {
    // Telemetry failures must not mask the sanitized EncryptionUnavailableError.
  }
  throw sanitized
}

function isSearchTokenKeySet(
  value: SearchTokenKeySet | SearchTokenKeyMaterial,
): value is SearchTokenKeySet {
  return 'plaintext' in value && 'encrypted' in value
}

function buildParentCopiedFieldSet(
  policy: ResolvedEntitySearchFieldPolicy | undefined,
  explicit?: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  const fromPolicy = policy?.tokenParentSource?.parentFields
  if (!fromPolicy?.length && !explicit?.size) return undefined
  const set = new Set<string>()
  if (fromPolicy) {
    for (const field of fromPolicy) {
      const normalized = normalizeSearchPolicyFieldName(field)
      if (normalized) set.add(normalized)
    }
  }
  if (explicit) {
    for (const field of explicit) {
      const normalized = normalizeSearchPolicyFieldName(field)
      if (normalized) set.add(normalized)
    }
  }
  return set
}

function hasIdentifierSuffix(field: string): boolean {
  return field.endsWith('_id') || field.endsWith('.id')
}

function isExcludedIdentifier(field: string, entityType: string | null): boolean {
  if (field === 'id' || field === 'tenant_id' || field === 'organization_id') return true
  return hasIdentifierSuffix(field) && (!entityType || !isHashOnlySearchField(entityType, field))
}

function extractIndexableFieldValues(
  field: string,
  value: unknown,
  config: SearchConfig,
  entityType: string | null,
  fieldContext?: FieldPolicyCheckContext,
): string[] {
  if (value === null || value === undefined) return []
  const lower = field.toLowerCase()
  if (lower === AGGREGATE_SEARCH_FIELD) return []
  if (isExcludedIdentifier(lower, entityType)) return []
  if (lower.endsWith('_at')) return []
  if (['created_at', 'updated_at', 'deleted_at', 'tenant_id', 'organization_id'].includes(lower)) return []
  if (isSearchFieldBlocklisted(field, entityType, config)) return []
  if (isAddressValuesIndexField(entityType, field)) return []
  if (isIndexDocEnrichedKey(entityType, field)) return []
  if (fieldContext?.parentCopiedFields?.has(lower)) return []
  const policy = fieldContext?.policy ?? (entityType ? resolveEntitySearchFieldPolicy(entityType, config) : undefined)
  if (policy) {
    if (isTokenExcludedSearchField(policy, field)) return []
    const isEnumOrMeta = policy.enumFields.has(lower) || policy.nonSearchableMetadataFields.has(lower)
    if (isEnumOrMeta) {
      const encryptedFields = fieldContext?.encryptedFields
      if (encryptedFields === null) {
        // Explicit fail-closed sentinel — keep tokens rather than dropping encrypted fields.
      } else if (encryptedFields === undefined) {
        if (!isTenantDataEncryptionEnabled()) {
          return []
        }
      } else if (!isEncryptedSearchField(field, fieldContext?.normalizedEncryptedFields ?? buildNormalizedEncryptedFieldSet(encryptedFields))) {
        return []
      }
    }
  }
  const jsonPaths = resolveJsonTokenPathsForField(policy, field)
  if (typeof value !== 'string' && !Array.isArray(value)) {
    if (typeof value !== 'object' || !jsonPaths?.length) return []
  }
  const suppressDecimalStrings = isKnownNumericSearchField(field, policy)
  return extractSearchTokenTexts(value, jsonPaths, { suppressDecimalStrings })
}

function shouldIndexField(
  field: string,
  value: unknown,
  config: SearchConfig,
  entityType: string | null,
  fieldContext?: FieldPolicyCheckContext,
): boolean {
  return extractIndexableFieldValues(field, value, config, entityType, fieldContext).some((text) => text.length > 0)
}

export function collectNormalizedSearchTokens(params: BuildTokenOptions): NormalizedSearchToken[] {
  if (isTokenExcludedEntityType(params.entityType)) return []
  const config = params.config ?? resolveSearchConfig()
  if (!config.enabled) return []
  if (!params.doc) return []
  const policy = resolveEntitySearchFieldPolicy(params.entityType, config)
  const parentCopiedFields = buildParentCopiedFieldSet(policy, params.parentCopiedFields)
  const normalizedEncryptedFields = buildNormalizedEncryptedFieldSet(params.encryptedFields)
  const normalizedAccessExcludedFields = buildNormalizedEncryptedFieldSet(params.accessExcludedFields)
  const longTextPartials = resolveSearchLongTextPartials(config)
  const fieldContext: FieldPolicyCheckContext = {
    policy,
    encryptedFields: params.encryptedFields,
    normalizedEncryptedFields,
    parentCopiedFields,
  }
  const collected: NormalizedSearchToken[] = []
  const limits = resolveSearchTokenLimits(config)
  const recordLimit = limits.maxTokensPerRecord > 0 ? limits.maxTokensPerRecord : Number.POSITIVE_INFINITY
  const fieldLimit = limits.maxTokensPerField > 0 ? limits.maxTokensPerField : Number.POSITIVE_INFINITY
  const ciphertextFields = ciphertextFieldsOf(params.doc, params.guardCiphertext ?? shouldGuardCiphertext())
  warnCiphertextSkipped(params.entityType, params.tenantId ?? null, ciphertextFields)
  const guardedFields = guardedFieldsOf(params.doc, ciphertextFields, config, params.entityType)

  for (const [field, rawValue] of Object.entries(params.doc)) {
    if (collected.length >= recordLimit) break
    if (guardedFields.has(field)) continue
    if (isAccessExcludedSearchField(field, normalizedAccessExcludedFields)) continue
    const values = extractIndexableFieldValues(field, rawValue, config, params.entityType, fieldContext)
    if (!values.some((text) => text.length > 0)) continue
    const lowerField = field.toLowerCase()
    const domain: SearchTokenKeyDomain = isEncryptedSearchField(field, normalizedEncryptedFields)
      ? 'encrypted'
      : 'plaintext'
    const isLongText = isLongTextSearchField(policy, field) || Boolean(params.multilineCustomFields?.has(lowerField))
    const isHashOnlyField = isHashOnlySearchField(params.entityType, field)
    const enablePartials = !hasIdentifierSuffix(lowerField) && (isLongText ? longTextPartials : config.enablePartials)
    const seen = new Set<string>()
    let fieldTokenCount = 0
    for (const text of values) {
      if (collected.length >= recordLimit || fieldTokenCount >= fieldLimit) break
      if (!isHashOnlyField && isSearchTokenUuid(text.trim())) continue
      const remainingLimit = Math.min(recordLimit - collected.length, fieldLimit - fieldTokenCount)
      const candidateLimit = fieldTokenCount + remainingLimit
      const tokenConfig = Number.isFinite(candidateLimit)
        ? { ...config, maxTokensPerField: candidateLimit }
        : config
      const { tokens: textTokens } = tokenizeIndexField(text, tokenConfig, { enablePartials })
      for (const token of textTokens) {
        if (collected.length >= recordLimit || fieldTokenCount >= fieldLimit) break
        const dedupeKey = `${field}|${token}`
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        fieldTokenCount += 1
        collected.push({ field, token, domain })
      }
    }
  }

  return collected
}

export function buildCompactSearchTokenRows(
  params: BuildTokenOptions,
  keySetOrMaterial: SearchTokenKeySet | SearchTokenKeyMaterial,
  entityTypeId: number,
  fieldIds: ReadonlyMap<string, number>,
): CompactSearchTokenRow[] {
  assertCompactEncryptedFieldsResolved(params.encryptedFields, params.entityType)
  const rawRecordId = String(params.recordId)
  if (!isSearchTokenUuid(rawRecordId)) {
    logNonUuidSearchTokenSkip(params.entityType)
    return []
  }
  const recordId = normalizeSearchTokenUuid(rawRecordId)
  const normalized = collectNormalizedSearchTokens(params)
  if (!normalized.length) return []
  const organizationId = params.organizationId ?? DEFAULT_SCOPE.organizationId
  const tenantId = params.tenantId ?? DEFAULT_SCOPE.tenantId
  const rows: CompactSearchTokenRow[] = []
  const seen = new Set<string>()
  for (const { field, token, domain } of normalized) {
    const fieldId = fieldIds.get(field)
    if (fieldId === undefined) continue
    let keyMaterial: SearchTokenKeyMaterial
    if (isSearchTokenKeySet(keySetOrMaterial)) {
      keyMaterial = domain === 'encrypted' ? keySetOrMaterial.encrypted : keySetOrMaterial.plaintext
    } else {
      if (domain === 'encrypted' && keySetOrMaterial.domain !== 'encrypted') {
        throw new Error('[internal] Compact search token hashing for encrypted fields requires SearchTokenKeySet')
      }
      if (domain === 'plaintext' && keySetOrMaterial.domain === 'encrypted') {
        throw new Error('[internal] Compact search token hashing for plaintext fields cannot use an encrypted-domain key')
      }
      keyMaterial = keySetOrMaterial
    }
    const { hash, keyVersion } = hashSearchToken(token, keyMaterial)
    const dedupeKey = `${fieldId}|${hash}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    rows.push({
      token_hash: hash,
      tenant_id: tenantId,
      organization_id: organizationId,
      entity_id: recordId,
      entity_type: entityTypeId,
      field: fieldId,
      key_version: keyVersion,
    })
  }
  return rows
}

export function buildSearchTokenRows(params: BuildTokenOptions): SearchTokenRow[] {
  const config = params.config ?? resolveSearchConfig()
  const normalized = collectNormalizedSearchTokens({ ...params, config })
  if (!normalized.length) return []
  const capturePairs = isSearchDebugEnabled() && params.entityType === 'customers:customer_deal'
  const debugPairs: Array<{ field: string; hash: string }> = []
  const scope = {
    organizationId: params.organizationId ?? DEFAULT_SCOPE.organizationId,
    tenantId: params.tenantId ?? DEFAULT_SCOPE.tenantId,
  }
  const rows: SearchTokenRow[] = []
  const seen = new Set<string>()

  for (const { field, token } of normalized) {
    const hash = hashToken(token, config)
    const dedupeKey = `${field}|${hash}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    debug('token.generated', { entityType: params.entityType, recordId: params.recordId, field, hash })
    rows.push({
      entity_type: params.entityType,
      entity_id: String(params.recordId),
      organization_id: scope.organizationId,
      tenant_id: scope.tenantId,
      field,
      token_hash: hash,
      token: config.storeRawTokens && !hasIdentifierSuffix(field.toLowerCase()) ? token : null,
    })
    if (capturePairs) {
      debugPairs.push({ field, hash })
    }
  }
  if (capturePairs) {
    debug('deal.tokens', {
      entityType: params.entityType,
      recordId: params.recordId,
      tokenCount: debugPairs.length,
      tokens: debugPairs,
    })
  }
  debug('doc.completed', { entityType: params.entityType, recordId: params.recordId, tokenCount: rows.length })
  return rows
}

const PRESENTATION_METADATA_FIELDS = new Set<string>(DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS)

function isUnconditionallyNonIndexableSearchField(
  field: string,
  entityType: string | null,
  config: SearchConfig,
  encryptedFields?: ReadonlySet<string> | null,
): boolean {
  const lower = field.toLowerCase()
  if (lower === AGGREGATE_SEARCH_FIELD) return true
  if (isExcludedIdentifier(lower, entityType)) return true
  if (lower.endsWith('_at')) return true
  if (['created_at', 'updated_at', 'deleted_at', 'tenant_id', 'organization_id'].includes(lower)) return true
  if (isSearchFieldBlocklisted(field, entityType, config)) return true
  if (isIndexDocEnrichedKey(entityType, field)) return true
  if (PRESENTATION_METADATA_FIELDS.has(lower)) {
    if (encryptedFields === null) return false
    if (encryptedFields === undefined) return !isTenantDataEncryptionEnabled()
    return !isEncryptedSearchField(field, buildNormalizedEncryptedFieldSet(encryptedFields))
  }
  return false
}

function collectDocFields(
  doc?: Record<string, unknown> | null,
  skipFields?: Set<string>,
): string[] {
  if (!doc) return []
  const fields: string[] = []
  const dedupe = new Set<string>()
  for (const field of Object.keys(doc)) {
    if (skipFields?.has(field)) continue
    if (dedupe.has(field)) continue
    dedupe.add(field)
    fields.push(field)
  }
  return fields
}

export function sanitizeWriteKeyUnavailableError(error: unknown): EncryptionUnavailableError {
  return sanitizeSearchTokenWriteKeyUnavailableError(error)
}

export async function replaceSearchTokensForRecord(
  db: Kysely<any>,
  params: BuildTokenOptions,
  options?: { trx?: SearchTokenExecutor; scopeDeleteToDocFields?: boolean },
): Promise<void> {
  if (isTokenExcludedEntityType(params.entityType)) {
    await deleteSearchTokensForRecord(db, params, options)
    return
  }
  const config = params.config ?? resolveSearchConfig()
  if (!config.enabled) return
  const guardCiphertext = params.guardCiphertext ?? shouldGuardCiphertext()
  const ciphertextFields = guardedFieldsOf(
    params.doc,
    ciphertextFieldsOf(params.doc, guardCiphertext),
    config,
    params.entityType,
  )
  const docFields = collectDocFields(params.doc, ciphertextFields)

  if (params.doc && ciphertextFields.size && !docFields.length) {
    debug('record.preserve-ciphertext', { entityType: params.entityType, recordId: params.recordId })
    return
  }

  const compactDeleteCandidateFields = docFields.filter(
    (field) => !isUnconditionallyNonIndexableSearchField(field, params.entityType, config, params.encryptedFields),
  )

  const accessExcludedFields = params.accessExcludedFields
    ?? await resolveSearchTokenAccessExcludedFields(params.entityType, params.tenantId)
  const normalizedTokens = collectNormalizedSearchTokens({
    ...params,
    config,
    guardCiphertext,
    accessExcludedFields,
  })

  await getActiveSearchTokenProvider().replaceForRecord(db as SearchTokenDbExecutor, {
    entityType: params.entityType,
    recordId: String(params.recordId),
    organizationId: params.organizationId ?? null,
    tenantId: params.tenantId ?? null,
    tokens: normalizedTokens,
    buildLegacyRows: () => buildSearchTokenRows({ ...params, config, guardCiphertext, accessExcludedFields }),
    docFields,
    compactDeleteCandidateFields,
    preservedFields: Array.from(ciphertextFields),
    scopeDeleteToDocFields: options?.scopeDeleteToDocFields === true,
    trx: options?.trx as SearchTokenDbExecutor | undefined,
    keyDeps: params.keyDeps,
    assertCompactPolicy: () => assertCompactEncryptedFieldsResolved(params.encryptedFields, params.entityType),
    onNonUuidSkip: logNonUuidSearchTokenSkip,
  })
}

export async function deleteSearchTokensForRecord(
  db: Kysely<any>,
  params: { entityType: string; recordId: string; organizationId?: string | null; tenantId?: string | null; anyOrganization?: boolean },
  options?: { trx?: SearchTokenExecutor },
): Promise<void> {
  await getActiveSearchTokenProvider().deleteForRecord(db as SearchTokenDbExecutor, {
    entityType: params.entityType,
    recordId: String(params.recordId),
    organizationId: params.organizationId ?? null,
    tenantId: params.tenantId ?? null,
    anyOrganization: params.anyOrganization,
    trx: options?.trx as SearchTokenDbExecutor | undefined,
    onNonUuidSkip: logNonUuidSearchTokenSkip,
  })
}

export async function replaceSearchTokensForBatch(
  db: Kysely<any>,
  allPayloads: Array<BuildTokenOptions & { doc: Record<string, unknown> }>,
  options?: { trx?: SearchTokenExecutor; scopeDeleteToDocFields?: boolean },
): Promise<void> {
  if (!allPayloads.length) return
  const scopeDeleteToDocFields = options?.scopeDeleteToDocFields === true
  const excludedRecords: LogicalExcludedBatchRecord[] = []
  const indexablePayloads = allPayloads.filter((payload) => {
    if (!isTokenExcludedEntityType(payload.entityType)) return true
    excludedRecords.push({
      entityType: payload.entityType,
      recordId: String(payload.recordId),
      organizationId: payload.organizationId ?? null,
      tenantId: payload.tenantId ?? null,
    })
    return false
  })

  const config = resolveSearchConfig()
  const records: LogicalBatchRecordEntry[] = []
  let preservedRecordCount = 0

  if (indexablePayloads.length && config.enabled) {
    let processGuard: boolean | undefined
    const guardFor = (payload: BuildTokenOptions): boolean =>
      payload.guardCiphertext ?? (processGuard ??= shouldGuardCiphertext())
    const lookupAccessExcludedFields = createAccessExcludedFieldsLookup()

    for (const payload of indexablePayloads) {
      const guard = guardFor(payload)
      const ciphertextFields = ciphertextFieldsOf(payload.doc, guard)
      if (ciphertextFields.size) {
        warnCiphertextSkipped(payload.entityType, payload.tenantId ?? null, ciphertextFields)
        preservedRecordCount += 1
        continue
      }
      const docFields = Object.keys(payload.doc ?? {})
      const compactDeleteCandidateFields = docFields.filter(
        (field) => !isUnconditionallyNonIndexableSearchField(field, payload.entityType, config, payload.encryptedFields),
      )
      const accessExcludedFields = payload.accessExcludedFields
        ?? await lookupAccessExcludedFields(payload.entityType, payload.tenantId)
      records.push({
        entityType: payload.entityType,
        recordId: String(payload.recordId),
        organizationId: payload.organizationId ?? null,
        tenantId: payload.tenantId ?? null,
        tokens: collectNormalizedSearchTokens({ ...payload, config, guardCiphertext: guard, accessExcludedFields }),
        buildLegacyRows: () => buildSearchTokenRows({ ...payload, config, guardCiphertext: guard, accessExcludedFields }),
        docFields,
        compactDeleteCandidateFields,
        keyDeps: payload.keyDeps,
        assertCompactPolicy: () => assertCompactEncryptedFieldsResolved(payload.encryptedFields, payload.entityType),
      })
    }
  }

  if (!excludedRecords.length && !records.length) return

  await getActiveSearchTokenProvider().replaceForBatch(db as SearchTokenDbExecutor, {
    excludedRecords,
    records,
    preservedRecordCount,
    scopeDeleteToDocFields,
    trx: options?.trx as SearchTokenDbExecutor | undefined,
    onNonUuidSkip: logNonUuidSearchTokenSkip,
  })
}
