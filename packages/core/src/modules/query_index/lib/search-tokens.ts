import type { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, type Transaction, sql } from 'kysely'
import {
  isSearchFieldBlocklisted,
  resolveSearchConfig,
  resolveSearchLongTextPartials,
  resolveSearchTokenLimits,
  type SearchConfig,
} from '@open-mercato/shared/lib/search/config'
import {
  ensureSearchTokenEntityTypeId,
  ensureSearchTokenFieldIds,
  lookupSearchTokenEntityTypeId,
  lookupSearchTokenFieldIds,
} from '@open-mercato/shared/lib/search/dictionary'
import {
  DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS,
  isLongTextSearchField,
  normalizeSearchPolicyFieldName,
  resolveEntitySearchFieldPolicy,
  type ResolvedEntitySearchFieldPolicy,
} from '@open-mercato/shared/lib/search/fieldPolicy'
import {
  withSearchTokenStorageModeRetry,
  type SearchTokenStorageMode,
} from '@open-mercato/shared/lib/search/storageMode'
import {
  hashSearchToken,
  resolveSearchTokenWriteKeySet,
  type SearchTokenKeyDeps,
  type SearchTokenKeyDomain,
  type SearchTokenKeyMaterial,
  type SearchTokenKeySet,
} from '@open-mercato/shared/lib/search/tokenKey'
import { hashToken, tokenizeIndexField } from '@open-mercato/shared/lib/search/tokenize'
import { fieldNameCandidates } from '@open-mercato/shared/lib/query/encrypted-sort'
import { isReservedSystemEntityType } from '@open-mercato/shared/lib/entities/system-entities'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import {
  EncryptionUnavailableError,
  isEncryptionUnavailableError,
} from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { createKmsService, resolveEncryptionMode, type KmsService } from '@open-mercato/shared/lib/encryption/kms'
import type { DecryptStatus, TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isIndexDocEnrichedKey } from './doc-enrichers'
import { AGGREGATE_SEARCH_FIELD } from './document'

const logger = createLogger('query_index').child({ component: 'search-tokens' })

const INSERT_BATCH_SIZE = 500
const TOKEN_EXCLUDED_ENTITY_TYPES = new Set(['audit_logs:action_log', 'audit_logs:access_log'])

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
  return TOKEN_EXCLUDED_ENTITY_TYPES.has(entityType) || isReservedSystemEntityType(entityType)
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
 *
 * Uses the canonical `entityType` string (not a numeric dictionary ID) so deletes and
 * zero-token writes serialize with concurrent backfill/rekey without ever allocating a
 * `smallint` ID in `search_token_entity_types`.
 */
export async function acquireSearchTokenShadowLock(
  trx: SearchTokenExecutor,
  entityType: string,
  entityId: string,
): Promise<void> {
  const lockKey = `om:st:${entityType}:${normalizeSearchTokenUuid(entityId)}`
  await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx)
}

/**
 * Acquires the shared transaction-scoped shadow advisory locks for a batch of entity IDs
 * in deterministic ascending 64-bit hash-key order in a single SQL statement so concurrent
 * writers, deleters, and backfill batches cannot deadlock on lock ordering.
 */
export async function acquireSearchTokenShadowLocks(
  trx: SearchTokenExecutor,
  entityType: string,
  entityIds: Iterable<string>,
): Promise<void> {
  const lockKeys = Array.from(
    new Set(
      Array.from(entityIds, (id) => `om:st:${entityType}:${normalizeSearchTokenUuid(id)}`),
    ),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (!lockKeys.length) return
  await sql`
    select pg_advisory_xact_lock(k)
    from (
      select distinct hashtextextended(lock_key, 0) as k
      from unnest(${sql.val(lockKeys)}::text[]) as lock_key
      order by 1 asc
    ) as locks
  `.execute(trx)
}

function chunk<T>(items: T[], size: number): T[][] {
  if (size <= 0) return [items]
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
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
  /** Resolved once per write by the exported entry points; see {@link shouldGuardCiphertext}. */
  guardCiphertext?: boolean
  /**
   * Lowercased encrypted base column and `cf:<key>` names resolved from runtime
   * `encryption_maps` + `custom_field_defs.config_json.encrypted`. Passing `null`
   * fails closed (retaining enum/metadata tokens).
   */
  encryptedFields?: ReadonlySet<string> | null
  /** Lowercased `cf:<key>` names whose definition has `kind === 'multiline'` or `value_multiline`. */
  multilineCustomFields?: ReadonlySet<string>
  /** Optional explicit set of lowercased parent-copied field names to omit from child profiles. */
  parentCopiedFields?: ReadonlySet<string>
  /** Optional DI encryption/KMS service dependencies for per-tenant HKDF key resolution. */
  keyDeps?: SearchTokenKeyDeps
}

const DEFAULT_SCOPE = { organizationId: null, tenantId: null }
type EntityFieldPair = [string, string]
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

/**
 * Fail-closed guard for compact/shadow `search_tokens` writes when `TENANT_DATA_ENCRYPTION`
 * is enabled. Refuses any write whose `encryptedFields` set could not be resolved (`null` or
 * `undefined`) BEFORE any `DELETE`/`INSERT` executes so existing tokens stay intact and
 * encrypted PII is never hashed under the plaintext HKDF domain (`'om-search-token-v1'`).
 */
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

function shouldIndexField(
  field: string,
  value: unknown,
  config: SearchConfig,
  entityType: string | null,
  fieldContext?: FieldPolicyCheckContext,
): boolean {
  if (typeof value !== 'string' && !Array.isArray(value)) return false
  const lower = field.toLowerCase()
  if (lower === AGGREGATE_SEARCH_FIELD) return false
  if (lower === 'id' || lower.endsWith('_id') || lower.endsWith('.id')) return false
  if (lower.endsWith('_at')) return false
  if (['created_at', 'updated_at', 'deleted_at', 'tenant_id', 'organization_id'].includes(lower)) return false
  if (isSearchFieldBlocklisted(field, entityType, config)) return false
  if (isIndexDocEnrichedKey(entityType, field)) return false
  if (fieldContext?.parentCopiedFields?.has(lower)) return false
  const policy = fieldContext?.policy ?? (entityType ? resolveEntitySearchFieldPolicy(entityType, config) : undefined)
  if (policy) {
    const isEnumOrMeta = policy.enumFields.has(lower) || policy.nonSearchableMetadataFields.has(lower)
    if (isEnumOrMeta) {
      const encryptedFields = fieldContext?.encryptedFields
      if (encryptedFields === null) {
        // Explicit fail-closed sentinel — keep tokens rather than dropping encrypted fields.
      } else if (encryptedFields === undefined) {
        if (!isTenantDataEncryptionEnabled()) {
          return false
        }
      } else if (!isEncryptedSearchField(field, fieldContext?.normalizedEncryptedFields ?? buildNormalizedEncryptedFieldSet(encryptedFields))) {
        return false
      }
    }
  }
  return collectTextValues(value).some((text) => text.length > 0)
}

/**
 * Policy-enforcing tokenizer shared by compact `compact_v2`, legacy dual-write,
 * and shadow-table backfill. Emits deduplicated `(field, token)` pairs respecting
 * `SearchFieldPolicy`, `longTextFields` / `multilineCustomFields` whole-word policy,
 * plaintext enum/metadata omission (preserving runtime-encrypted fields), parent-copy
 * omission, `search_text` drop, ciphertext guard, and field/record caps.
 */
export function collectNormalizedSearchTokens(params: BuildTokenOptions): NormalizedSearchToken[] {
  if (isTokenExcludedEntityType(params.entityType)) return []
  const config = params.config ?? resolveSearchConfig()
  if (!config.enabled) return []
  if (!params.doc) return []
  const policy = resolveEntitySearchFieldPolicy(params.entityType, config)
  const parentCopiedFields = buildParentCopiedFieldSet(policy, params.parentCopiedFields)
  const normalizedEncryptedFields = buildNormalizedEncryptedFieldSet(params.encryptedFields)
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
    if (!shouldIndexField(field, rawValue, config, params.entityType, fieldContext)) continue
    const lowerField = field.toLowerCase()
    const domain: SearchTokenKeyDomain = isEncryptedSearchField(field, normalizedEncryptedFields)
      ? 'encrypted'
      : 'plaintext'
    const isLongText = isLongTextSearchField(policy, field) || Boolean(params.multilineCustomFields?.has(lowerField))
    const enablePartials = isLongText ? longTextPartials : config.enablePartials
    const values = collectTextValues(rawValue)
    const seen = new Set<string>()
    let fieldTokenCount = 0
    for (const text of values) {
      if (collected.length >= recordLimit || fieldTokenCount >= fieldLimit) break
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

/**
 * Builds compact `search_tokens` rows (`int8` keyed HMAC hash, `uuid` `entity_id`,
 * `integer` `field`, `smallint` `entity_type`/`key_version`, no `id` or raw `token` column).
 *
 * Uses paired `SearchTokenKeySet` so plaintext fields hash under `'om-search-token-v1'` and
 * encrypted PII fields hash under `'om-search-token-encrypted-v1'`. Fails closed when
 * `TENANT_DATA_ENCRYPTION` is enabled and `params.encryptedFields` is `null` or `undefined`.
 */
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

/**
 * Builds legacy unkeyed `SearchTokenRow[]` for pre-swap `legacy_v1` /
 * `legacy_v1_with_shadow` dual-write compatibility and policy unit tests.
 */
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
      token: config.storeRawTokens ? token : null,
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
  if (lower === 'id' || lower.endsWith('_id') || lower.endsWith('.id')) return true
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

async function resolveCompactDeleteFieldIds(
  executor: SearchTokenExecutor,
  fieldPairs: EntityFieldPair[],
  entityType: string,
  config: SearchConfig,
  encryptedFields?: ReadonlySet<string> | null,
  knownFieldIds?: ReadonlyMap<string, number>,
): Promise<number[]> {
  if (!fieldPairs.length) return []
  const ids = new Set<number>()
  const toLookup: string[] = []
  for (const [, field] of fieldPairs) {
    const knownId = knownFieldIds?.get(field)
    if (knownId !== undefined) {
      ids.add(knownId)
      continue
    }
    if (isUnconditionallyNonIndexableSearchField(field, entityType, config, encryptedFields)) {
      continue
    }
    toLookup.push(field)
  }
  if (toLookup.length) {
    const lookedUp = await lookupSearchTokenFieldIds(executor, toLookup)
    for (const id of lookedUp.values()) ids.add(id)
  }
  return Array.from(ids)
}

function buildFieldPairs(
  recordId: string,
  doc?: Record<string, unknown> | null,
  skipFields?: Set<string>,
): EntityFieldPair[] {
  if (!doc) return []
  const pairs: EntityFieldPair[] = []
  const dedupe = new Set<string>()
  for (const field of Object.keys(doc)) {
    if (skipFields?.has(field)) continue
    const key = `${recordId}|${field}`
    if (dedupe.has(key)) continue
    dedupe.add(key)
    pairs.push([recordId, field])
  }
  return pairs
}

type TokenRowLike = { field?: unknown; token_hash?: unknown; token?: unknown; key_version?: unknown }

const SIGNATURE_SEPARATOR = String.fromCharCode(0)

function legacyTokenSignature(row: TokenRowLike): string {
  return [
    String(row.field ?? ''),
    String(row.token_hash ?? ''),
    row.token == null ? '' : String(row.token),
  ].join(SIGNATURE_SEPARATOR)
}

function compactTokenSignature(row: TokenRowLike): string {
  return [
    String(row.field ?? ''),
    String(row.token_hash ?? ''),
    String(row.key_version ?? 0),
  ].join(SIGNATURE_SEPARATOR)
}

function tallyOf(
  rows: Iterable<TokenRowLike>,
  sign: (row: TokenRowLike) => string,
): Map<string, number> {
  const tally = new Map<string, number>()
  for (const row of rows) {
    const signature = sign(row)
    tally.set(signature, (tally.get(signature) ?? 0) + 1)
  }
  return tally
}

function tallyEquals(a: Map<string, number> | undefined, b: Map<string, number> | undefined): boolean {
  const left = a ?? new Map<string, number>()
  const right = b ?? new Map<string, number>()
  if (left.size !== right.size) return false
  for (const [key, count] of left.entries()) {
    if (right.get(key) !== count) return false
  }
  return true
}

function tallyTokenRows<TRow extends TokenRowLike>(
  rows: Iterable<TRow>,
  keyOf: (row: TRow) => string,
  sign: (row: TokenRowLike) => string,
): Map<string, Map<string, number>> {
  const tallies = new Map<string, Map<string, number>>()
  for (const row of rows) {
    const key = keyOf(row)
    const tally = tallies.get(key) ?? new Map<string, number>()
    const signature = sign(row)
    tally.set(signature, (tally.get(signature) ?? 0) + 1)
    tallies.set(key, tally)
  }
  return tallies
}

type NullableScopeWhereBuilder<T> = {
  where(column: 'tenant_id' | 'organization_id', op: 'is', value: null): T
  where(column: 'tenant_id' | 'organization_id', op: '=', value: string): T
}

function applyNullableScope<T extends NullableScopeWhereBuilder<T>>(
  query: T,
  column: 'tenant_id' | 'organization_id',
  value: string | null,
): T {
  return value === null ? query.where(column, 'is', null) : query.where(column, '=', value)
}

export function sanitizeWriteKeyUnavailableError(error: unknown): EncryptionUnavailableError {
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
  // Construct a clean EncryptionUnavailableError without forwarding raw KMS/Vault `cause`
  // so downstream error logs (`indexer_error_logs`, Pino) never persist credentials or
  // upstream transport payloads alongside the fixed `api.errors.serviceUnavailable` message.
  return new EncryptionUnavailableError({ retryAfterSeconds })
}

async function resolveWriteKeySetOrThrow(
  tenantId: string | null,
  entityType: string,
  keyDeps?: SearchTokenKeyDeps,
): Promise<SearchTokenKeySet> {
  try {
    return await resolveSearchTokenWriteKeySet({ tenantId }, keyDeps)
  } catch (error) {
    const sanitized = sanitizeWriteKeyUnavailableError(error)
    logger.warn('Search token write failed because HMAC key material is unavailable', {
      entityType,
      hasTenant: tenantId !== null,
      code: sanitized.code,
    })
    try {
      reportTelemetryError(sanitized, {
        module: 'query_index',
        code: 'query_index.search_token_key_unavailable',
        attributes: { entityType },
      })
    } catch {
      // Telemetry failures must not mask the sanitized EncryptionUnavailableError.
    }
    throw sanitized
  }
}

async function writeCompactRecordToTable(
  db: Kysely<any>,
  targetTable: 'search_tokens' | 'search_tokens_v2',
  params: BuildTokenOptions,
  options: {
    trx?: SearchTokenExecutor
    config: SearchConfig
    guardCiphertext: boolean
    ciphertextFields: Set<string>
    fieldPairs: EntityFieldPair[]
    skipUnchangedCompare: boolean
    scopeDeleteToDocFields: boolean
  },
): Promise<void> {
  const rawRecordId = String(params.recordId)
  if (!isSearchTokenUuid(rawRecordId)) {
    logNonUuidSearchTokenSkip(params.entityType)
    return
  }
  assertCompactEncryptedFieldsResolved(params.encryptedFields, params.entityType)
  const recordId = normalizeSearchTokenUuid(rawRecordId)
  const organizationId = params.organizationId ?? null
  const tenantId = params.tenantId ?? null
  const reader = options.trx ?? db

  const normalized = collectNormalizedSearchTokens({
    ...params,
    config: options.config,
    guardCiphertext: options.guardCiphertext,
  })

  if (!normalized.length) {
    if (options.scopeDeleteToDocFields && !options.fieldPairs.length) {
      return
    }
    const runDelete = async (executor: SearchTokenExecutor): Promise<void> => {
      await acquireSearchTokenShadowLock(executor, params.entityType, recordId)
      const entityTypeId = await lookupSearchTokenEntityTypeId(executor, params.entityType, {
        bypassNegativeCache: true,
      })
      if (entityTypeId === null) return
      let includeFieldIds: number[] | null = null
      let excludeFieldIds: number[] | null = null
      if (options.scopeDeleteToDocFields) {
        if (!options.fieldPairs.length) return
        includeFieldIds = await resolveCompactDeleteFieldIds(
          executor,
          options.fieldPairs,
          params.entityType,
          options.config,
          params.encryptedFields,
        )
        if (!includeFieldIds.length) return
      } else if (options.ciphertextFields.size > 0) {
        const preservedMap = await lookupSearchTokenFieldIds(executor, Array.from(options.ciphertextFields))
        if (preservedMap.size > 0) {
          excludeFieldIds = Array.from(new Set(preservedMap.values()))
        }
      }
      let deleteQuery = applyNullableScope(
        applyNullableScope(
          executor
            .deleteFrom(targetTable as any)
            .where('entity_type' as any, '=', entityTypeId),
          'organization_id',
          organizationId,
        ),
        'tenant_id',
        tenantId,
      ).where('entity_id' as any, '=', recordId)
      if (options.scopeDeleteToDocFields) {
        if (!includeFieldIds?.length) return
        deleteQuery = deleteQuery.where('field' as any, 'in', includeFieldIds)
      } else if (excludeFieldIds?.length) {
        deleteQuery = deleteQuery.where('field' as any, 'not in', excludeFieldIds)
      }
      await deleteQuery.execute()
    }

    if (options.trx) await runDelete(options.trx)
    else await runReadCommittedTransaction(db, runDelete)
    return
  }

  const writeKeySet = await resolveWriteKeySetOrThrow(tenantId, params.entityType, params.keyDeps)

  // Allocate dictionary IDs on `reader` (`options.trx` when caller owns a transaction so we never
  // acquire a second pool connection and self-deadlock; `db` otherwise so IDs stay outside our
  // internal transaction and populate the process dictionary cache).
  const entityTypeId = await ensureSearchTokenEntityTypeId(reader, params.entityType)
  const fieldsNeeded = Array.from(new Set(normalized.map((item) => item.field)))
  const fieldIds = await ensureSearchTokenFieldIds(reader, fieldsNeeded)

  const rows: CompactSearchTokenRow[] = []
  const seen = new Set<string>()
  for (const { field, token, domain } of normalized) {
    const fieldId = fieldIds.get(field)
    if (fieldId === undefined) continue
    const keyMaterial = domain === 'encrypted' ? writeKeySet.encrypted : writeKeySet.plaintext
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

  // For partial-doc callers (`scopeDeleteToDocFields: true`), resolve doc field IDs inside the
  // shadow-locked transaction on `executor` so the transactional lookup bypasses the 5s negative
  // cache and eliminates pre-lock TOCTOU races. Full-record writers (default, e.g. `indexer.ts`)
  // skip `search_token_fields` lookups entirely unless preserving `ciphertextFields`.
  const writeRows = async (executor: SearchTokenExecutor): Promise<void> => {
    await acquireSearchTokenShadowLock(executor, params.entityType, recordId)
    let includeFieldIds: number[] | null = null
    let excludeFieldIds: number[] | null = null
    if (options.scopeDeleteToDocFields) {
      includeFieldIds = await resolveCompactDeleteFieldIds(
        executor,
        options.fieldPairs,
        params.entityType,
        options.config,
        params.encryptedFields,
        fieldIds,
      )
    } else if (options.ciphertextFields.size > 0) {
      const preservedMap = await lookupSearchTokenFieldIds(executor, Array.from(options.ciphertextFields))
      if (preservedMap.size > 0) {
        excludeFieldIds = Array.from(new Set(preservedMap.values()))
      }
    }

    if (!options.skipUnchangedCompare) {
      if (options.scopeDeleteToDocFields && !includeFieldIds?.length) {
        if (!rows.length) {
          debug('record.skip', { entityType: params.entityType, recordId, tokenCount: 0 })
          return
        }
      } else {
        const scopeCompactQuery = (query: any): any => {
          let scoped = applyNullableScope(
            applyNullableScope(
              query.where('entity_type' as any, '=', entityTypeId),
              'organization_id',
              organizationId,
            ),
            'tenant_id',
            tenantId,
          ).where('entity_id' as any, '=', recordId)
          if (options.scopeDeleteToDocFields) {
            scoped = scoped.where('field' as any, 'in', includeFieldIds!)
          } else if (excludeFieldIds?.length) {
            scoped = scoped.where('field' as any, 'not in', excludeFieldIds)
          }
          return scoped
        }

        const stored = await scopeCompactQuery(
          executor.selectFrom(targetTable as any).select(['field' as any, 'token_hash' as any, 'key_version' as any]),
        )
          .limit(rows.length + 1)
          .execute()
        const unchanged = (stored as any[]).length === rows.length && (
          rows.length === 0
          || tallyEquals(
            tallyOf(rows, compactTokenSignature),
            tallyOf(stored as any[], compactTokenSignature),
          )
        )
        if (unchanged) {
          debug('record.skip', { entityType: params.entityType, recordId, tokenCount: rows.length })
          return
        }
      }
    }

    if (!options.scopeDeleteToDocFields || includeFieldIds?.length) {
      let deleteQuery = applyNullableScope(
        applyNullableScope(
          executor
            .deleteFrom(targetTable as any)
            .where('entity_type' as any, '=', entityTypeId),
          'organization_id',
          organizationId,
        ),
        'tenant_id',
        tenantId,
      ).where('entity_id' as any, '=', recordId)
      if (options.scopeDeleteToDocFields) {
        deleteQuery = deleteQuery.where('field' as any, 'in', includeFieldIds!)
      } else if (excludeFieldIds?.length) {
        deleteQuery = deleteQuery.where('field' as any, 'not in', excludeFieldIds)
      }
      await deleteQuery.execute()
    }
    if (!rows.length) return
    const payloads = rows.map((row) => ({ ...row, created_at: sql`now()` }))
    for (const batch of chunk(payloads, INSERT_BATCH_SIZE)) {
      await executor.insertInto(targetTable as any).values(batch as any).execute()
    }
  }

  if (options.trx) {
    await writeRows(options.trx)
    return
  }
  await runReadCommittedTransaction(db, writeRows)
}

async function replaceLegacySearchTokensForRecord(
  db: Kysely<any>,
  params: BuildTokenOptions,
  options: {
    trx?: SearchTokenExecutor
    config: SearchConfig
    guardCiphertext: boolean
    fieldPairs: EntityFieldPair[]
  },
): Promise<void> {
  const rows = buildSearchTokenRows({ ...params, config: options.config, guardCiphertext: options.guardCiphertext })
  const organizationId = params.organizationId ?? null
  const tenantId = params.tenantId ?? null
  const fieldPairs = options.fieldPairs

  const scopeTokenQuery = (query: any): any => {
    let scoped = applyNullableScope(
      applyNullableScope(
        query.where('entity_type' as any, '=', params.entityType),
        'organization_id',
        organizationId,
      ),
      'tenant_id',
      tenantId,
    ).where('entity_id' as any, '=', String(params.recordId))
    if (fieldPairs.length) {
      scoped = scoped.where('field' as any, 'in', fieldPairs.map(([, field]) => field))
    }
    return scoped
  }

  const reader = options.trx ?? db
  const storedCountRows = await scopeTokenQuery(
    reader.selectFrom('search_tokens' as any).select(sql<number>`count(*)`.as('token_count') as any),
  ).execute()
  const storedCount = Number((storedCountRows as any[])[0]?.token_count ?? 0)

  let unchanged = storedCount === rows.length
  if (unchanged && rows.length) {
    const stored = await scopeTokenQuery(
      reader.selectFrom('search_tokens' as any).select(['field' as any, 'token_hash' as any, 'token' as any]),
    )
      .limit(rows.length)
      .execute()
    unchanged = tallyEquals(
      tallyOf(rows, legacyTokenSignature),
      tallyOf(stored as any[], legacyTokenSignature),
    )
  }
  if (unchanged) {
    debug('record.skip', { entityType: params.entityType, recordId: params.recordId, tokenCount: rows.length })
    return
  }

  const writeTokens = async (executor: SearchTokenExecutor): Promise<void> => {
    let deleteQuery = applyNullableScope(
      applyNullableScope(
        executor
          .deleteFrom('search_tokens' as any)
          .where('entity_type' as any, '=', params.entityType),
        'organization_id',
        organizationId,
      ),
      'tenant_id',
      tenantId,
    )
    if (fieldPairs.length) {
      deleteQuery = deleteQuery.where((eb: any) => eb.or(
        fieldPairs.map(([rid, field]) => eb.and([
          eb('entity_id' as any, '=', rid),
          eb('field' as any, '=', field),
        ])),
      ))
    } else {
      deleteQuery = deleteQuery.where('entity_id' as any, '=', String(params.recordId))
    }
    await deleteQuery.execute()
    if (!rows.length) return
    const payloads = rows.map((row) => ({ ...row, created_at: sql`now()` }))
    for (const batch of chunk(payloads, INSERT_BATCH_SIZE)) {
      await executor.insertInto('search_tokens' as any).values(batch as any).execute()
    }
  }

  if (options.trx) {
    await writeTokens(options.trx)
    return
  }
  await db.transaction().execute(writeTokens)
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
  const fieldPairs = buildFieldPairs(String(params.recordId), params.doc, ciphertextFields)

  if (params.doc && ciphertextFields.size && !fieldPairs.length) {
    debug('record.preserve-ciphertext', { entityType: params.entityType, recordId: params.recordId })
    return
  }

  const scopeDeleteToDocFields = options?.scopeDeleteToDocFields === true

  await withSearchTokenStorageModeRetry(options?.trx ?? db, async (mode: SearchTokenStorageMode) => {
    if (mode === 'compact_v2') {
      await writeCompactRecordToTable(db, 'search_tokens', params, {
        trx: options?.trx,
        config,
        guardCiphertext,
        ciphertextFields,
        fieldPairs,
        skipUnchangedCompare: false,
        scopeDeleteToDocFields,
      })
      return
    }

    await replaceLegacySearchTokensForRecord(db, params, {
      trx: options?.trx,
      config,
      guardCiphertext,
      fieldPairs,
    })

    if (mode === 'legacy_v1_with_shadow') {
      await writeCompactRecordToTable(db, 'search_tokens_v2', params, {
        trx: options?.trx,
        config,
        guardCiphertext,
        ciphertextFields,
        fieldPairs,
        skipUnchangedCompare: true,
        scopeDeleteToDocFields,
      })
    }
  })
}

async function deleteCompactRecordFromTable(
  _db: Kysely<any>,
  executor: SearchTokenExecutor,
  targetTable: 'search_tokens' | 'search_tokens_v2',
  params: { entityType: string; recordId: string; organizationId?: string | null; tenantId?: string | null; anyOrganization?: boolean },
  useShadowLock: boolean,
  preResolvedEntityTypeId?: number,
): Promise<void> {
  const rawRecordId = String(params.recordId)
  if (!isSearchTokenUuid(rawRecordId)) {
    logNonUuidSearchTokenSkip(params.entityType)
    return
  }
  const recordId = normalizeSearchTokenUuid(rawRecordId)
  if (useShadowLock) {
    await acquireSearchTokenShadowLock(executor, params.entityType, recordId)
  }
  const entityTypeId = preResolvedEntityTypeId !== undefined
    ? preResolvedEntityTypeId
    : await lookupSearchTokenEntityTypeId(executor, params.entityType, { bypassNegativeCache: true })
  if (entityTypeId === null) return
  const organizationId = params.organizationId ?? null
  const tenantId = params.tenantId ?? null
  let deleteQuery = executor
    .deleteFrom(targetTable as any)
    .where('entity_type' as any, '=', entityTypeId)
    .where('entity_id' as any, '=', recordId)
  if (!params.anyOrganization) {
    deleteQuery = applyNullableScope(deleteQuery, 'organization_id', organizationId)
  }
  deleteQuery = applyNullableScope(deleteQuery, 'tenant_id', tenantId)
  await deleteQuery.execute()
}

export async function deleteSearchTokensForRecord(
  db: Kysely<any>,
  params: { entityType: string; recordId: string; organizationId?: string | null; tenantId?: string | null; anyOrganization?: boolean },
  options?: { trx?: SearchTokenExecutor },
): Promise<void> {
  const organizationId = params.organizationId ?? null
  const tenantId = params.tenantId ?? null
  const executor = options?.trx ?? db

  await withSearchTokenStorageModeRetry(executor, async (mode: SearchTokenStorageMode) => {
    if (mode === 'compact_v2') {
      if (!isSearchTokenUuid(String(params.recordId))) {
        logNonUuidSearchTokenSkip(params.entityType)
        return
      }
      const remove = (trx: SearchTokenExecutor) =>
        deleteCompactRecordFromTable(db, trx, 'search_tokens', params, true)
      if (options?.trx) await remove(options.trx)
      else await runReadCommittedTransaction(db, remove)
      return
    }

    let deleteQuery = executor
      .deleteFrom('search_tokens' as any)
      .where('entity_type' as any, '=', params.entityType)
      .where('entity_id' as any, '=', String(params.recordId))
    if (!params.anyOrganization) {
      deleteQuery = applyNullableScope(deleteQuery, 'organization_id', organizationId)
    }
    deleteQuery = applyNullableScope(deleteQuery, 'tenant_id', tenantId)
    await deleteQuery.execute()

    if (mode === 'legacy_v1_with_shadow') {
      const recordId = String(params.recordId)
      if (!isSearchTokenUuid(recordId)) {
        logNonUuidSearchTokenSkip(params.entityType)
        return
      }
      const remove = (trx: SearchTokenExecutor) =>
        deleteCompactRecordFromTable(db, trx, 'search_tokens_v2', params, true)
      if (options?.trx) await remove(options.trx)
      else await runReadCommittedTransaction(db, remove)
    }
  })
}

async function writeCompactBatchToTable(
  db: Kysely<any>,
  targetTable: 'search_tokens' | 'search_tokens_v2',
  payloads: Array<BuildTokenOptions & { doc: Record<string, unknown> }>,
  options: {
    config: SearchConfig
    guardFor: (payload: BuildTokenOptions) => boolean
    preservedRecordIds: Set<string>
    useShadowLock: boolean
    skipUnchangedCompare: boolean
    scopeDeleteToDocFields: boolean
  },
): Promise<void> {
  const validPayloads = payloads.filter((payload) => {
    if (!isSearchTokenUuid(String(payload.recordId))) {
      logNonUuidSearchTokenSkip(payload.entityType)
      return false
    }
    if (options.scopeDeleteToDocFields && Object.keys(payload.doc ?? {}).length === 0) {
      return false
    }
    return true
  })
  if (!validPayloads.length) return

  for (const payload of validPayloads) {
    assertCompactEncryptedFieldsResolved(payload.encryptedFields, payload.entityType)
  }

  const entityType = validPayloads[0].entityType
  const scopeKey = (org: string | null, tenant: string | null) => `${org ?? '__null__'}|${tenant ?? '__null__'}`

  type CompactScopeBucket = {
    organizationId: string | null
    tenantId: string | null
    ids: Set<string>
    docFields: string[] | null
  }

  const buildCompactScopeBuckets = (knownFieldIds?: ReadonlyMap<string, number>) => {
    const recordEntries = new Map<string, {
      organizationId: string | null
      tenantId: string | null
      id: string
      fields: Set<string> | null
    }>()
    for (const payload of validPayloads) {
      const organizationId = payload.organizationId ?? null
      const tenantId = payload.tenantId ?? null
      const normalizedId = normalizeSearchTokenUuid(String(payload.recordId))
      const recKey = `${scopeKey(organizationId, tenantId)}|${normalizedId}`
      let entry = recordEntries.get(recKey)
      if (!entry) {
        entry = {
          organizationId,
          tenantId,
          id: normalizedId,
          fields: options.scopeDeleteToDocFields ? new Set<string>() : null,
        }
        recordEntries.set(recKey, entry)
      }
      if (options.scopeDeleteToDocFields && entry.fields) {
        for (const field of Object.keys(payload.doc ?? {})) {
          if (
            knownFieldIds?.has(field)
            || !isUnconditionallyNonIndexableSearchField(field, entityType, options.config, payload.encryptedFields)
          ) {
            entry.fields.add(field)
          }
        }
      }
    }

    const buckets = new Map<string, CompactScopeBucket>()
    const allIds = new Set<string>()
    for (const entry of recordEntries.values()) {
      const sortedFields = entry.fields ? Array.from(entry.fields).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : null
      const bucketKey = sortedFields
        ? `${scopeKey(entry.organizationId, entry.tenantId)}|${JSON.stringify(sortedFields)}`
        : scopeKey(entry.organizationId, entry.tenantId)
      const bucket = buckets.get(bucketKey) ?? {
        organizationId: entry.organizationId,
        tenantId: entry.tenantId,
        ids: new Set<string>(),
        docFields: sortedFields,
      }
      bucket.ids.add(entry.id)
      allIds.add(entry.id)
      buckets.set(bucketKey, bucket)
    }
    return { buckets, allIds }
  }

  const resolveBucketIncludeFieldIds = async (
    executor: SearchTokenExecutor,
    buckets: ReadonlyMap<string, CompactScopeBucket>,
    knownFieldIds?: ReadonlyMap<string, number>,
  ): Promise<Map<string, number[]>> => {
    const result = new Map<string, number[]>()
    if (!options.scopeDeleteToDocFields) return result
    const toLookup = new Set<string>()
    for (const bucket of buckets.values()) {
      for (const field of bucket.docFields ?? []) {
        if (!knownFieldIds?.has(field)) toLookup.add(field)
      }
    }
    const lookedUp = toLookup.size > 0
      ? await lookupSearchTokenFieldIds(executor, Array.from(toLookup))
      : new Map<string, number>()
    for (const [bucketKey, bucket] of buckets.entries()) {
      const ids = new Set<number>()
      for (const field of bucket.docFields ?? []) {
        const id = knownFieldIds?.get(field) ?? lookedUp.get(field)
        if (id !== undefined) ids.add(id)
      }
      result.set(bucketKey, Array.from(ids))
    }
    return result
  }

  const normalizedByPayload = validPayloads.map((payload) => ({
    payload,
    tokens: collectNormalizedSearchTokens({
      ...payload,
      config: options.config,
      guardCiphertext: options.guardFor(payload),
    }),
  }))

  const hasAnyTokens = normalizedByPayload.some((entry) => entry.tokens.length > 0)
  if (!hasAnyTokens) {
    const { buckets: emptyBuckets, allIds } = buildCompactScopeBuckets()
    if (options.scopeDeleteToDocFields) {
      let hasAnyCandidateField = false
      for (const bucket of emptyBuckets.values()) {
        if (bucket.docFields && bucket.docFields.length > 0) {
          hasAnyCandidateField = true
          break
        }
      }
      if (!hasAnyCandidateField) return
    }
    const lockIds = options.scopeDeleteToDocFields
      ? Array.from(emptyBuckets.values()).flatMap((bucket) => (bucket.docFields?.length ? Array.from(bucket.ids) : []))
      : Array.from(allIds)
    const runEmptyDelete = async (executor: SearchTokenExecutor): Promise<void> => {
      if (options.useShadowLock) {
        await acquireSearchTokenShadowLocks(executor, entityType, lockIds)
      }
      const entityTypeId = await lookupSearchTokenEntityTypeId(executor, entityType, {
        bypassNegativeCache: true,
      })
      if (entityTypeId === null) return
      const includeFieldIdsByBucket = await resolveBucketIncludeFieldIds(executor, emptyBuckets)
      for (const [bucketKey, bucket] of emptyBuckets.entries()) {
        const ids = Array.from(bucket.ids)
        if (!ids.length) continue
        const includeFieldIds = includeFieldIdsByBucket.get(bucketKey)
        if (options.scopeDeleteToDocFields && !includeFieldIds?.length) continue
        let deleteQuery = executor
          .deleteFrom(targetTable as any)
          .where('entity_type' as any, '=', entityTypeId)
        deleteQuery = applyNullableScope(deleteQuery, 'organization_id', bucket.organizationId)
        deleteQuery = applyNullableScope(deleteQuery, 'tenant_id', bucket.tenantId)
        deleteQuery = deleteQuery.where('entity_id' as any, 'in', ids)
        if (options.scopeDeleteToDocFields) {
          deleteQuery = deleteQuery.where('field' as any, 'in', includeFieldIds!)
        }
        await deleteQuery.execute()
      }
    }
    if (options.useShadowLock) {
      await runReadCommittedTransaction(db, runEmptyDelete)
    } else {
      await runEmptyDelete(db)
    }
    return
  }

  // Resolve paired write key sets per distinct tenantId once per batch; fail-closed by propagating
  // sanitized `EncryptionUnavailableError` so callers record token maintenance failures.
  const tenantKeySets = new Map<string, SearchTokenKeySet>()
  const activePayloads: Array<{
    payload: BuildTokenOptions & { doc: Record<string, unknown> }
    tokens: NormalizedSearchToken[]
    writeKeySet: SearchTokenKeySet
  }> = []

  for (const entry of normalizedByPayload) {
    if (!entry.tokens.length) continue
    const tenantId = entry.payload.tenantId ?? null
    const tenantKeyCacheKey = tenantId ?? '__null__'
    let writeKeySet = tenantKeySets.get(tenantKeyCacheKey)
    if (!writeKeySet) {
      writeKeySet = await resolveWriteKeySetOrThrow(tenantId, entityType, entry.payload.keyDeps)
      tenantKeySets.set(tenantKeyCacheKey, writeKeySet)
    }
    activePayloads.push({ ...entry, writeKeySet })
  }
  if (!activePayloads.length) return

  const entityTypeId = await ensureSearchTokenEntityTypeId(db, entityType)
  const allFields = new Set<string>()
  for (const entry of activePayloads) {
    for (const tokenEntry of entry.tokens) allFields.add(tokenEntry.field)
  }
  const fieldIds = await ensureSearchTokenFieldIds(db, allFields)

  const rows: CompactSearchTokenRow[] = []
  for (const entry of activePayloads) {
    const recordId = normalizeSearchTokenUuid(String(entry.payload.recordId))
    const organizationId = entry.payload.organizationId ?? null
    const tenantId = entry.payload.tenantId ?? null
    const seen = new Set<string>()
    for (const { field, token, domain } of entry.tokens) {
      const fieldId = fieldIds.get(field)
      if (fieldId === undefined) continue
      const keyMaterial = domain === 'encrypted' ? entry.writeKeySet.encrypted : entry.writeKeySet.plaintext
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
  }

  // Build scopeBuckets and allEntityIds from `validPayloads` (not `activePayloads`) so 0-token
  // records in a mixed batch are still shadow-locked, compared against stored counts, and deleted,
  // while bucketing `scopeDeleteToDocFields` records by their own sorted doc field-key sets.
  const { buckets: scopeBuckets, allIds: allEntityIds } = buildCompactScopeBuckets(fieldIds)

  const recordKeyOf = (row: CompactSearchTokenRow) =>
    `${scopeKey(row.organization_id ?? null, row.tenant_id ?? null)}|${normalizeSearchTokenUuid(String(row.entity_id))}`
  const builtTally = options.skipUnchangedCompare
    ? null
    : tallyTokenRows(rows, recordKeyOf, compactTokenSignature)

  await runReadCommittedTransaction(db, async (trx) => {
    if (options.useShadowLock) {
      await acquireSearchTokenShadowLocks(trx, entityType, allEntityIds)
    }

    const includeFieldIdsByBucket = await resolveBucketIncludeFieldIds(trx, scopeBuckets, fieldIds)

    const changedIdsByBucket = new Map<string, Set<string>>()
    if (options.skipUnchangedCompare) {
      for (const [bucketKey, bucket] of scopeBuckets.entries()) {
        changedIdsByBucket.set(bucketKey, new Set(bucket.ids))
      }
    } else {
      for (const [bucketKey, bucket] of scopeBuckets.entries()) {
        const recordScopeKey = scopeKey(bucket.organizationId, bucket.tenantId)
        const includeFieldIds = includeFieldIdsByBucket.get(bucketKey)
        if (options.scopeDeleteToDocFields && !includeFieldIds?.length) {
          const changed = new Set<string>()
          for (const id of bucket.ids) {
            const tally = builtTally!.get(`${recordScopeKey}|${id}`)
            if (tally && tally.size > 0) changed.add(id)
          }
          changedIdsByBucket.set(bucketKey, changed)
          continue
        }

        const ids = Array.from(bucket.ids)
        const builtCountById = new Map<string, number>()
        for (const id of ids) {
          let total = 0
          const tally = builtTally!.get(`${recordScopeKey}|${id}`)
          if (tally) for (const count of tally.values()) total += count
          builtCountById.set(id, total)
        }

        let countQuery = applyNullableScope(
          applyNullableScope(
            trx
              .selectFrom(targetTable as any)
              .select(['entity_id' as any, sql<number>`count(*)`.as('token_count') as any])
              .where('entity_type' as any, '=', entityTypeId),
            'organization_id',
            bucket.organizationId,
          ),
          'tenant_id',
          bucket.tenantId,
        ).where('entity_id' as any, 'in', ids)
        if (options.scopeDeleteToDocFields) {
          countQuery = countQuery.where('field' as any, 'in', includeFieldIds!)
        }
        const storedCounts = await countQuery
          .groupBy('entity_id' as any)
          .execute()

        const storedCountById = new Map<string, number>()
        for (const row of storedCounts as any[]) {
          storedCountById.set(normalizeSearchTokenUuid(String(row.entity_id)), Number(row.token_count))
        }

        const changed = new Set<string>()
        const contentCandidates = ids.filter((id) => {
          const builtCount = builtCountById.get(id) ?? 0
          if ((storedCountById.get(id) ?? 0) !== builtCount) {
            changed.add(id)
            return false
          }
          return builtCount > 0
        })

        if (contentCandidates.length) {
          const rowBudget = contentCandidates.reduce((sum, id) => sum + (builtCountById.get(id) ?? 0), 0)
          let storedQuery = applyNullableScope(
            applyNullableScope(
              trx
                .selectFrom(targetTable as any)
                .select(['entity_id' as any, 'field' as any, 'token_hash' as any, 'key_version' as any])
                .where('entity_type' as any, '=', entityTypeId),
              'organization_id',
              bucket.organizationId,
            ),
            'tenant_id',
            bucket.tenantId,
          ).where('entity_id' as any, 'in', contentCandidates)
          if (options.scopeDeleteToDocFields) {
            storedQuery = storedQuery.where('field' as any, 'in', includeFieldIds!)
          }
          const stored = await storedQuery
            .limit(rowBudget)
            .execute()
          const storedTally = tallyTokenRows(
            stored as any[],
            (row) => normalizeSearchTokenUuid(String(row.entity_id)),
            compactTokenSignature,
          )
          for (const id of contentCandidates) {
            if (!tallyEquals(builtTally!.get(`${recordScopeKey}|${id}`), storedTally.get(id))) changed.add(id)
          }
        }
        changedIdsByBucket.set(bucketKey, changed)
      }
    }

    const changedRecordKeys = new Set<string>()
    for (const [bucketKey, changed] of changedIdsByBucket.entries()) {
      const bucket = scopeBuckets.get(bucketKey)!
      const recordScopeKey = scopeKey(bucket.organizationId, bucket.tenantId)
      for (const id of changed) {
        changedRecordKeys.add(`${recordScopeKey}|${id}`)
      }
    }
    debug('batch.skip', {
      entityType,
      recordCount: validPayloads.length,
      changedCount: changedRecordKeys.size,
      preservedCiphertextRecordCount: options.preservedRecordIds.size,
    })
    if (!changedRecordKeys.size) return

    for (const [bucketKey, bucket] of scopeBuckets.entries()) {
      const changed = changedIdsByBucket.get(bucketKey)
      if (!changed?.size) continue
      const includeFieldIds = includeFieldIdsByBucket.get(bucketKey)
      if (options.scopeDeleteToDocFields && !includeFieldIds?.length) continue
      let deleteQuery = applyNullableScope(
        applyNullableScope(
          trx
            .deleteFrom(targetTable as any)
            .where('entity_type' as any, '=', entityTypeId),
          'organization_id',
          bucket.organizationId,
        ),
        'tenant_id',
        bucket.tenantId,
      ).where('entity_id' as any, 'in', Array.from(changed))
      if (options.scopeDeleteToDocFields) {
        deleteQuery = deleteQuery.where('field' as any, 'in', includeFieldIds!)
      }
      await deleteQuery.execute()
    }
    const payloadWithTimestamps = rows
      .filter((row) => changedRecordKeys.has(recordKeyOf(row)))
      .map((row) => ({ ...row, created_at: sql`now()` }))
    for (const batch of chunk(payloadWithTimestamps, INSERT_BATCH_SIZE)) {
      await trx.insertInto(targetTable as any).values(batch as any).execute()
    }
  })
}

async function replaceLegacySearchTokensForBatch(
  db: Kysely<any>,
  payloads: Array<BuildTokenOptions & { doc: Record<string, unknown> }>,
  config: SearchConfig,
  guardFor: (payload: BuildTokenOptions) => boolean,
  preservedRecordIds: Set<string>,
  scopeDeleteToDocFields = false,
): Promise<void> {
  const effectivePayloads = scopeDeleteToDocFields
    ? payloads.filter((payload) => Object.keys(payload.doc ?? {}).length > 0)
    : payloads
  const entityType = effectivePayloads[0]?.entityType
  if (!entityType) return

  const scopeKey = (org: string | null, tenant: string | null) => `${org ?? '__null__'}|${tenant ?? '__null__'}`
  const recordEntries = new Map<string, {
    organizationId: string | null
    tenantId: string | null
    id: string
    fields: Set<string> | null
  }>()
  for (const payload of effectivePayloads) {
    const org = payload.organizationId ?? null
    const tenant = payload.tenantId ?? null
    const id = String(payload.recordId)
    const recKey = `${scopeKey(org, tenant)}|${id}`
    let entry = recordEntries.get(recKey)
    if (!entry) {
      entry = {
        organizationId: org,
        tenantId: tenant,
        id,
        fields: scopeDeleteToDocFields ? new Set<string>() : null,
      }
      recordEntries.set(recKey, entry)
    }
    if (scopeDeleteToDocFields && entry.fields) {
      for (const field of Object.keys(payload.doc ?? {})) {
        entry.fields.add(field)
      }
    }
  }

  const scopeBuckets = new Map<string, {
    organizationId: string | null
    tenantId: string | null
    ids: Set<string>
    docFields: string[] | null
  }>()
  for (const entry of recordEntries.values()) {
    const sortedFields = entry.fields ? Array.from(entry.fields).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : null
    const bucketKey = sortedFields
      ? `${scopeKey(entry.organizationId, entry.tenantId)}|${JSON.stringify(sortedFields)}`
      : scopeKey(entry.organizationId, entry.tenantId)
    const bucket = scopeBuckets.get(bucketKey) ?? {
      organizationId: entry.organizationId,
      tenantId: entry.tenantId,
      ids: new Set<string>(),
      docFields: sortedFields,
    }
    bucket.ids.add(entry.id)
    scopeBuckets.set(bucketKey, bucket)
  }

  const rows = effectivePayloads.flatMap((payload) => buildSearchTokenRows({ ...payload, config, guardCiphertext: guardFor(payload) }))
  if (!rows.length) {
    const runDelete = async (trx: SearchTokenExecutor): Promise<void> => {
      for (const bucket of scopeBuckets.values()) {
        const ids = Array.from(bucket.ids)
        if (!ids.length) continue
        if (scopeDeleteToDocFields && !bucket.docFields?.length) continue
        let deleteQuery = applyNullableScope(
          applyNullableScope(
            trx
              .deleteFrom('search_tokens' as any)
              .where('entity_type' as any, '=', entityType),
            'organization_id',
            bucket.organizationId,
          ),
          'tenant_id',
          bucket.tenantId,
        ).where('entity_id' as any, 'in', ids)
        if (scopeDeleteToDocFields) {
          deleteQuery = deleteQuery.where('field' as any, 'in', bucket.docFields!)
        }
        await deleteQuery.execute()
      }
    }
    if ((db as { isTransaction?: boolean }).isTransaction === true) {
      await runDelete(db)
    } else {
      await db.transaction().execute(runDelete)
    }
    return
  }

  const recordKeyOf = (row: SearchTokenRow) =>
    `${scopeKey(row.organization_id ?? null, row.tenant_id ?? null)}|${String(row.entity_id)}`
  const builtTally = tallyTokenRows(rows, recordKeyOf, legacyTokenSignature)

  const changedIdsByBucket = new Map<string, Set<string>>()
  for (const [bucketKey, bucket] of scopeBuckets.entries()) {
    const recordScopeKey = scopeKey(bucket.organizationId, bucket.tenantId)
    const ids = Array.from(bucket.ids)
    const builtCountById = new Map<string, number>()
    for (const id of ids) {
      let total = 0
      const tally = builtTally.get(`${recordScopeKey}|${id}`)
      if (tally) for (const count of tally.values()) total += count
      builtCountById.set(id, total)
    }

    let countQuery = applyNullableScope(
      applyNullableScope(
        db
          .selectFrom('search_tokens' as any)
          .select(['entity_id' as any, sql<number>`count(*)`.as('token_count') as any])
          .where('entity_type' as any, '=', entityType),
        'organization_id',
        bucket.organizationId,
      ),
      'tenant_id',
      bucket.tenantId,
    ).where('entity_id' as any, 'in', ids)
    if (scopeDeleteToDocFields) {
      countQuery = countQuery.where('field' as any, 'in', bucket.docFields!)
    }
    const storedCounts = await countQuery
      .groupBy('entity_id' as any)
      .execute()
    const storedCountById = new Map<string, number>()
    for (const row of storedCounts as any[]) {
      storedCountById.set(String(row.entity_id), Number(row.token_count))
    }

    const changed = new Set<string>()
    const contentCandidates = ids.filter((id) => {
      const builtCount = builtCountById.get(id) ?? 0
      if ((storedCountById.get(id) ?? 0) !== builtCount) {
        changed.add(id)
        return false
      }
      return builtCount > 0
    })

    if (contentCandidates.length) {
      const rowBudget = contentCandidates.reduce((sum, id) => sum + (builtCountById.get(id) ?? 0), 0)
      let storedQuery = applyNullableScope(
        applyNullableScope(
          db
            .selectFrom('search_tokens' as any)
            .select(['entity_id' as any, 'field' as any, 'token_hash' as any, 'token' as any])
            .where('entity_type' as any, '=', entityType),
          'organization_id',
          bucket.organizationId,
        ),
        'tenant_id',
        bucket.tenantId,
      ).where('entity_id' as any, 'in', contentCandidates)
      if (scopeDeleteToDocFields) {
        storedQuery = storedQuery.where('field' as any, 'in', bucket.docFields!)
      }
      const stored = await storedQuery
        .limit(rowBudget)
        .execute()
      const storedTally = tallyTokenRows(stored as any[], (row) => String(row.entity_id), legacyTokenSignature)
      for (const id of contentCandidates) {
        if (!tallyEquals(builtTally.get(`${recordScopeKey}|${id}`), storedTally.get(id))) changed.add(id)
      }
    }
    changedIdsByBucket.set(bucketKey, changed)
  }

  const changedRecordKeys = new Set<string>()
  for (const [bucketKey, changed] of changedIdsByBucket.entries()) {
    const bucket = scopeBuckets.get(bucketKey)!
    const recordScopeKey = scopeKey(bucket.organizationId, bucket.tenantId)
    for (const id of changed) changedRecordKeys.add(`${recordScopeKey}|${id}`)
  }
  debug('batch.skip', {
    entityType,
    recordCount: effectivePayloads.length,
    changedCount: changedRecordKeys.size,
    preservedCiphertextRecordCount: preservedRecordIds.size,
  })
  if (!changedRecordKeys.size) return

  const runWrite = async (trx: SearchTokenExecutor): Promise<void> => {
    for (const [bucketKey, bucket] of scopeBuckets.entries()) {
      const changed = changedIdsByBucket.get(bucketKey)
      if (!changed?.size) continue
      if (scopeDeleteToDocFields && !bucket.docFields?.length) continue
      let deleteQuery = applyNullableScope(
        applyNullableScope(
          trx
            .deleteFrom('search_tokens' as any)
            .where('entity_type' as any, '=', entityType),
          'organization_id',
          bucket.organizationId,
        ),
        'tenant_id',
        bucket.tenantId,
      ).where('entity_id' as any, 'in', Array.from(changed))
      if (scopeDeleteToDocFields) {
        deleteQuery = deleteQuery.where('field' as any, 'in', bucket.docFields!)
      }
      await deleteQuery.execute()
    }
    const payloadWithTimestamps = rows
      .filter((row) => changedRecordKeys.has(recordKeyOf(row)))
      .map((row) => ({ ...row, created_at: sql`now()` }))
    for (const batch of chunk(payloadWithTimestamps, INSERT_BATCH_SIZE)) {
      await trx.insertInto('search_tokens' as any).values(batch as any).execute()
    }
  }
  if ((db as { isTransaction?: boolean }).isTransaction === true) {
    await runWrite(db)
  } else {
    await db.transaction().execute(runWrite)
  }
}

export async function replaceSearchTokensForBatch(
  db: Kysely<any>,
  allPayloads: Array<BuildTokenOptions & { doc: Record<string, unknown> }>,
  options?: { trx?: SearchTokenExecutor; scopeDeleteToDocFields?: boolean },
): Promise<void> {
  if (!allPayloads.length) return
  const executor = options?.trx ?? db
  const scopeDeleteToDocFields = options?.scopeDeleteToDocFields === true
  const excludedBuckets = new Map<string, {
    entityType: string
    organizationId: string | null
    tenantId: string | null
    ids: Set<string>
  }>()
  const indexablePayloads = allPayloads.filter((payload) => {
    if (!isTokenExcludedEntityType(payload.entityType)) return true
    const organizationId = payload.organizationId ?? null
    const tenantId = payload.tenantId ?? null
    const key = JSON.stringify([payload.entityType, organizationId, tenantId])
    const bucket = excludedBuckets.get(key) ?? {
      entityType: payload.entityType,
      organizationId,
      tenantId,
      ids: new Set<string>(),
    }
    bucket.ids.add(String(payload.recordId))
    excludedBuckets.set(key, bucket)
    return false
  })

  await withSearchTokenStorageModeRetry(executor, async (mode: SearchTokenStorageMode) => {
    if (excludedBuckets.size) {
      await runReadCommittedTransaction(executor, async (trx) => {
        const compactTargetTable: 'search_tokens' | 'search_tokens_v2' | null =
          mode === 'compact_v2'
            ? 'search_tokens'
            : mode === 'legacy_v1_with_shadow'
              ? 'search_tokens_v2'
              : null
        const compactByEntityType = new Map<string, {
          entityType: string
          allUuidIds: Set<string>
          buckets: Array<{ organizationId: string | null; tenantId: string | null; uuidIds: string[] }>
        }>()
        for (const bucket of excludedBuckets.values()) {
          if (mode !== 'compact_v2') {
            await applyNullableScope(
              applyNullableScope(
                trx
                  .deleteFrom('search_tokens' as any)
                  .where('entity_type' as any, '=', bucket.entityType),
                'organization_id',
                bucket.organizationId,
              ),
              'tenant_id',
              bucket.tenantId,
            )
              .where('entity_id' as any, 'in', Array.from(bucket.ids))
              .execute()
          }

          if (compactTargetTable !== null) {
            const uuidIds = Array.from(bucket.ids)
              .filter((id) => isSearchTokenUuid(id))
              .map((id) => normalizeSearchTokenUuid(id))
            if (!uuidIds.length) continue
            let entry = compactByEntityType.get(bucket.entityType)
            if (!entry) {
              entry = { entityType: bucket.entityType, allUuidIds: new Set(), buckets: [] }
              compactByEntityType.set(bucket.entityType, entry)
            }
            for (const id of uuidIds) entry.allUuidIds.add(id)
            entry.buckets.push({
              organizationId: bucket.organizationId,
              tenantId: bucket.tenantId,
              uuidIds,
            })
          }
        }

        if (compactTargetTable !== null && compactByEntityType.size > 0) {
          const allLockKeys: string[] = []
          const orderedEntries = Array.from(compactByEntityType.values()).sort(
            (a, b) => (a.entityType < b.entityType ? -1 : a.entityType > b.entityType ? 1 : 0),
          )
          for (const entry of orderedEntries) {
            for (const id of entry.allUuidIds) {
              allLockKeys.push(`om:st:${entry.entityType}:${id}`)
            }
          }
          if (allLockKeys.length > 0) {
            await sql`
              select pg_advisory_xact_lock(k)
              from (
                select distinct hashtextextended(lock_key, 0) as k
                from unnest(${sql.val(Array.from(new Set(allLockKeys)))}::text[]) as lock_key
                order by 1 asc
              ) as locks
            `.execute(trx)
          }
          for (const entry of orderedEntries) {
            const entityTypeId = await lookupSearchTokenEntityTypeId(trx, entry.entityType, {
              bypassNegativeCache: true,
            })
            if (entityTypeId === null) continue
            for (const bucket of entry.buckets) {
              await applyNullableScope(
                applyNullableScope(
                  trx
                    .deleteFrom(compactTargetTable as any)
                    .where('entity_type' as any, '=', entityTypeId),
                  'organization_id',
                  bucket.organizationId,
                ),
                'tenant_id',
                bucket.tenantId,
              )
                .where('entity_id' as any, 'in', bucket.uuidIds)
                .execute()
            }
          }
        }
      })
    }

    if (!indexablePayloads.length) return
    const config = resolveSearchConfig()
    if (!config.enabled) return

    let processGuard: boolean | undefined
    const guardFor = (payload: BuildTokenOptions): boolean =>
      payload.guardCiphertext ?? (processGuard ??= shouldGuardCiphertext())
    const preservedRecordIds = new Set<string>()
    const payloads = indexablePayloads.filter((payload) => {
      const ciphertextFields = ciphertextFieldsOf(payload.doc, guardFor(payload))
      if (!ciphertextFields.size) return true
      warnCiphertextSkipped(payload.entityType, payload.tenantId ?? null, ciphertextFields)
      preservedRecordIds.add(String(payload.recordId))
      return false
    })
    if (!payloads.length) return

    const byEntity = new Map<string, Array<BuildTokenOptions & { doc: Record<string, unknown> }>>()
    for (const payload of payloads) {
      const list = byEntity.get(payload.entityType) ?? []
      list.push(payload)
      byEntity.set(payload.entityType, list)
    }

    if (mode === 'compact_v2') {
      for (const group of byEntity.values()) {
        await writeCompactBatchToTable(executor, 'search_tokens', group, {
          config,
          guardFor,
          preservedRecordIds,
          useShadowLock: true,
          skipUnchangedCompare: false,
          scopeDeleteToDocFields,
        })
      }
      return
    }

    for (const group of byEntity.values()) {
      await replaceLegacySearchTokensForBatch(
        executor,
        group,
        config,
        guardFor,
        preservedRecordIds,
        scopeDeleteToDocFields,
      )
    }

    if (mode === 'legacy_v1_with_shadow') {
      for (const group of byEntity.values()) {
        await writeCompactBatchToTable(executor, 'search_tokens_v2', group, {
          config,
          guardFor,
          preservedRecordIds,
          useShadowLock: true,
          skipUnchangedCompare: true,
          scopeDeleteToDocFields,
        })
      }
    }
  })
}
