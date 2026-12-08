import { type Kysely, type Transaction, sql } from 'kysely'
import {
  isSearchFieldBlocklisted,
  resolveSearchConfig,
  resolveSearchLongTextPartials,
  resolveSearchTokenLimits,
  type SearchConfig,
} from '@open-mercato/shared/lib/search/config'
import {
  isLongTextSearchField,
  normalizeSearchPolicyFieldName,
  resolveEntitySearchFieldPolicy,
  type ResolvedEntitySearchFieldPolicy,
} from '@open-mercato/shared/lib/search/fieldPolicy'
import { tokenizeIndexField } from '@open-mercato/shared/lib/search/tokenize'
import { isReservedSystemEntityType } from '@open-mercato/shared/lib/entities/system-entities'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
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
 * that MUST keep search tokens even if classified as `enumFields` or
 * `nonSearchableMetadataFields`. Returns `null` (fail-closed sentinel) if either the
 * runtime `encryption_maps` lookup or the `custom_field_defs` lookup failed.
 */
export async function resolveEncryptedFieldsForTokenPolicy(params: {
  entityType: string
  tenantId: string | null
  encryption?: EncryptionFieldNameLookup
  encryptedCustomFields?: ReadonlySet<string> | null
  policy?: ResolvedEntitySearchFieldPolicy
}): Promise<Set<string> | null> {
  if (params.encryptedCustomFields === null) return null
  const result = new Set<string>()
  if (params.encryptedCustomFields) {
    for (const key of params.encryptedCustomFields) {
      const normalized = normalizeSearchPolicyFieldName(key)
      if (normalized) result.add(normalized.startsWith('cf:') ? normalized : `cf:${normalized}`)
    }
  }
  const encryption = params.encryption
  if (!encryption || typeof encryption.getEncryptedFieldNames !== 'function') {
    return result
  }
  const policy = params.policy ?? resolveEntitySearchFieldPolicy(params.entityType)
  try {
    const ownFields = await encryption.getEncryptedFieldNames(params.entityType, params.tenantId, null, {
      ignoreRuntimeHealth: true,
    })
    for (const field of ownFields) {
      const normalized = normalizeSearchPolicyFieldName(field)
      if (normalized) result.add(normalized)
    }
    const parentEntityId = policy.tokenParentSource?.entityId
    if (parentEntityId && parentEntityId !== params.entityType) {
      const parentFields = await encryption.getEncryptedFieldNames(parentEntityId, params.tenantId, null, {
        ignoreRuntimeHealth: true,
      })
      for (const field of parentFields) {
        const normalized = normalizeSearchPolicyFieldName(field)
        if (normalized) result.add(normalized)
      }
    }
    return result
  } catch (error) {
    logger.warn('Failed to resolve encrypted fields for search-token policy; failing closed', {
      entityType: params.entityType,
      err: error,
    })
    reportTelemetryError(error, {
      module: 'query_index',
      code: 'query_index.encryption_map_lookup_failed',
      attributes: { entityType: params.entityType },
    })
    return null
  }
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

type BuildTokenOptions = {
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

/**
 * Whether the ciphertext guard below is allowed to run for this write.
 *
 * The guard recognises an envelope by its SHAPE, which is forgeable: `<16 b64>:<b64>:<24 b64>:v1`
 * is a string any user can type into a searchable field. `tenantDataEncryptionService` removed the
 * same structural test for that reason (#2720). So the guard may only run where the shape is the
 * ONLY test available -- which is exactly where no DEK is reachable:
 *
 * - `active`      -- the indexer decrypted the document before handing it here, so a value still
 *                    shaped like an envelope is plaintext somebody typed. Indexing it is correct,
 *                    and skipping it would let that person freeze their own record's tokens at a
 *                    past state. The guard stays off, which also keeps it off the hot path of
 *                    every normal deployment.
 * - `disabled`    -- `decryptIndexDocForSearch` is a no-op, so ciphertext arrives undecrypted.
 * - `unavailable` -- the decrypt was attempted and could not complete, same outcome.
 *
 * Resolved once per write rather than per document, over a KMS built once per process:
 * {@link createKmsService} logs when it falls back, and a reindex calls this once per record. The
 * toggle itself is still re-read every call by {@link resolveEncryptionMode}; only the KMS is
 * cached, and it already requires a restart to change, since DEK and map caches are in-process.
 */
function shouldGuardCiphertext(): boolean {
  guardKmsService ??= createKmsService()
  return resolveEncryptionMode(guardKmsService) !== 'active'
}

export type CiphertextGuardSource = { isEnabled?: () => boolean } | null | undefined

/**
 * The guard decision for a document decrypted by `encryption`, read AFTER that decrypt.
 *
 * {@link shouldGuardCiphertext} asks a KMS that never fetches a key, so its Vault circuit breaker
 * never trips: it reports `active` through a real outage while the decrypt that ran just before
 * got no DEK and handed back ciphertext. `encryption.isEnabled()` is the toggle ANDed with the
 * health of the KMS whose `getDek` just called Vault, and it is the same signal
 * `decryptIndexDocForSearch` uses to skip decryption, so the decrypt and the guard cannot disagree.
 * Callers without a service keep the process-level check.
 *
 * When the decrypt filled in `status`, its outcome decides instead: the guard is on whenever the
 * row had no read key or an encrypted field stayed sealed after every read key (D18). A key in
 * hand does not mean the field opened: in Vault+fallback mode a cold tenant gets the derived key
 * during an outage while its Vault-sealed fields stay sealed.
 *
 * Accepted trade-off of D18: the status cannot tell a sealed field from an envelope-shaped string a
 * user typed into a plain custom field, so such a value also turns the guard on for its row. Only
 * that one field of the user's own record keeps its previous tokens; every other field is indexed.
 * When that field feeds the `search_text` aggregate, the aggregate keeps its previous tokens too,
 * for as long as the field stays sealed: until the key returns, or for good when no key ever opens
 * the value (then clear or re-enter the field to index the record's aggregate again).
 */
export function resolveCiphertextGuard(encryption: CiphertextGuardSource, status?: DecryptStatus): boolean {
  if (typeof status?.readKeyAvailable === 'boolean') return !status.readKeyAvailable
  if (typeof encryption?.isEnabled !== 'function') return shouldGuardCiphertext()
  return !encryption.isEnabled()
}

/**
 * Fields whose value is an AES-GCM envelope rather than the text it is supposed to hold.
 *
 * Search tokens are hashes of PLAINTEXT: the indexer decrypts a document before tokenising it
 * (`indexer.ts` -> `decryptIndexDocForSearch`), which is what lets the token index survive
 * encryption being switched on or off. That decrypt step is a no-op once
 * `TENANT_DATA_ENCRYPTION=no`, so an operator who flips the toggle before running
 * `mercato entities decrypt-database` starts feeding ciphertext into the tokeniser. The tokens
 * that come out are hashes of base64 noise and match nothing, and because a write REPLACES a
 * record's tokens, the good plaintext tokens already in the table would be deleted to make room
 * for them -- turning a recoverable misordering into permanent search loss.
 *
 * Detecting the envelope by shape lets the write skip those fields and leave what is already
 * indexed alone. `guard` gates that detection; see {@link shouldGuardCiphertext} for why it is not
 * unconditional.
 */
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

/**
 * The fields a guarded write leaves alone: the sealed ones, plus the `search_text` aggregate
 * whenever one of them would have contributed to it.
 *
 * The aggregate is never an envelope itself -- it is the row's indexable values joined together --
 * so {@link ciphertextFieldsOf} cannot see it. Rebuilt while a contributing field is sealed, it is
 * either `<ciphertext>\n<other text>` or, with the envelope dropped, the row's text minus that
 * field. Writing either one replaces the complete `search_text` tokens the last healthy write
 * stored, so the aggregate is skipped with the field it depends on and rewritten once the field
 * opens again (D18). A sealed field that never reaches the aggregate (blocklisted, enriched or an
 * identifier) leaves it untouched and the aggregate is written as usual.
 */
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
  // Once per entity type per tenant per process: a full reindex would otherwise emit this per
  // record, while keying on the entity type alone would let the first affected tenant in a shared
  // process consume the one warning every other tenant's operator needed.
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
  parentCopiedFields?: ReadonlySet<string>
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
      // Fail closed when encryption map lookup failed (`null`), and always keep tokens
      // for columns encrypted at runtime via `encryption_maps` or `cf:*` `config_json.encrypted`.
      const encryptedFields = fieldContext?.encryptedFields
      if (encryptedFields !== null && !encryptedFields?.has(lower)) {
        return false
      }
    }
  }
  return collectTextValues(value).some((text) => text.length > 0)
}

/**
 * Builds the `search_tokens` rows for one document.
 *
 * `maxTokensPerRecord` is spent in the iteration order of `params.doc`'s own keys: fields are
 * tokenized one after another and the loop stops at the first field that exhausts the budget, so
 * on an over-budget record the surviving fields are whichever ones come first. That order is a
 * property of the object handed in, not of the entity, and the two write-path builders order it
 * differently: `buildIndexDocument` (`lib/document.ts`, the batch reindex path) appends `cf:*` keys
 * after the base columns and the aggregate `search_text` field last. `buildIndexDoc` (`lib/indexer.ts`,
 * the incremental single-record write path — `upsertIndexRow` → `reindexSearchTokensForRecord`) adds
 * `l10n:{locale}:{field}` translation keys between the `cf:*` keys and `search_text`. The budget is
 * spent front-to-back, so the fields nearest the end of that order are starved first: `search_text`
 * is last on both paths and starves first either way, but starves sooner on the incremental path,
 * because the `l10n:*` keys ahead of it there consume budget the batch path would have spent on it.
 * Those translation fields starve next, before any `cf:*` key or base column. The two paths can
 * therefore keep different fields searchable for an otherwise equivalent record.
 *
 * Every write path tokenizes an in-memory document it is about to write — `TokenSearchStrategy.index`
 * writes only `search_tokens` rows and never touches `entity_indexes.doc` — which keeps each path
 * self-consistent on its own. A document read back out of the `entity_indexes.doc` `jsonb` column is
 * not the same object: Postgres stores `jsonb` keys in a canonical order (by key length, then byte
 * order), not in insertion order. Re-tokenizing such a document can therefore truncate at a different
 * field than the write did, so code that verifies or recomputes a record's expected tokens must
 * rebuild the document through the builder that matches the write path being checked — `buildIndexDoc`
 * for incrementally-written records, `buildIndexDocument` for batch-reindexed ones — rather than
 * reading it back from the database.
 *
 * Making truncation reproducible from a `jsonb` read — by sorting fields before tokenization —
 * would change which terms stay searchable on over-budget records, so it is a behavior decision
 * rather than a clarification (#5971).
 */
export function buildSearchTokenRows(params: BuildTokenOptions): SearchTokenRow[] {
  if (isTokenExcludedEntityType(params.entityType)) return []
  const config = params.config ?? resolveSearchConfig()
  if (!config.enabled) return []
  if (!params.doc) return []
  const policy = resolveEntitySearchFieldPolicy(params.entityType, config)
  const parentCopiedFields = buildParentCopiedFieldSet(policy, params.parentCopiedFields)
  const longTextPartials = resolveSearchLongTextPartials(config)
  const fieldContext: FieldPolicyCheckContext = {
    policy,
    encryptedFields: params.encryptedFields,
    parentCopiedFields,
  }
  const tokens: SearchTokenRow[] = []
  const capturePairs = isSearchDebugEnabled() && params.entityType === 'customers:customer_deal'
  const debugPairs: Array<{ field: string; hash: string }> = []
  const scope = {
    organizationId: params.organizationId ?? DEFAULT_SCOPE.organizationId,
    tenantId: params.tenantId ?? DEFAULT_SCOPE.tenantId,
  }
  const limits = resolveSearchTokenLimits(config)
  const recordLimit = limits.maxTokensPerRecord > 0 ? limits.maxTokensPerRecord : Number.POSITIVE_INFINITY
  const fieldLimit = limits.maxTokensPerField > 0 ? limits.maxTokensPerField : Number.POSITIVE_INFINITY
  const ciphertextFields = ciphertextFieldsOf(params.doc, params.guardCiphertext ?? shouldGuardCiphertext())
  warnCiphertextSkipped(params.entityType, scope.tenantId, ciphertextFields)
  const guardedFields = guardedFieldsOf(params.doc, ciphertextFields, config, params.entityType)

  for (const [field, rawValue] of Object.entries(params.doc)) {
    if (tokens.length >= recordLimit) break
    if (guardedFields.has(field)) continue
    if (!shouldIndexField(field, rawValue, config, params.entityType, fieldContext)) continue
    const lowerField = field.toLowerCase()
    const isLongText = isLongTextSearchField(policy, field) || Boolean(params.multilineCustomFields?.has(lowerField))
    const enablePartials = isLongText ? longTextPartials : config.enablePartials
    const values = collectTextValues(rawValue)
    const seen = new Set<string>()
    let fieldTokenCount = 0
    for (const text of values) {
      if (tokens.length >= recordLimit || fieldTokenCount >= fieldLimit) break
      const remainingLimit = Math.min(recordLimit - tokens.length, fieldLimit - fieldTokenCount)
      const candidateLimit = fieldTokenCount + remainingLimit
      const tokenConfig = Number.isFinite(candidateLimit)
        ? { ...config, maxTokensPerField: candidateLimit }
        : config
      const { tokens: textTokens, hashes } = tokenizeIndexField(text, tokenConfig, { enablePartials })
      for (let i = 0; i < textTokens.length; i += 1) {
        if (tokens.length >= recordLimit || fieldTokenCount >= fieldLimit) break
        const token = textTokens[i]
        const hash = hashes[i]
        const dedupeKey = `${field}|${hash}`
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        fieldTokenCount += 1
        debug('token.generated', { entityType: params.entityType, recordId: params.recordId, field, hash })
        tokens.push({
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
  debug('doc.completed', { entityType: params.entityType, recordId: params.recordId, tokenCount: tokens.length })

  return tokens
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
    // The delete below is scoped to these pairs, so omitting a field here is what preserves the
    // tokens already stored for it rather than merely declining to write new ones.
    if (skipFields?.has(field)) continue
    const key = `${recordId}|${field}`
    if (dedupe.has(key)) continue
    dedupe.add(key)
    pairs.push([recordId, field])
  }
  return pairs
}

type TokenRowLike = { field?: unknown; token_hash?: unknown; token?: unknown }

// NUL, not a printable separator: a field name may itself contain a space, so `a b` + hash `c`
// would otherwise sign identically to field `a` + hash `b c`.
const SIGNATURE_SEPARATOR = String.fromCharCode(0)

// Identifies one token row for comparison. `token` is NULL unless `storeRawTokens` is on, and a
// stored NULL has to sign the same as the `null` a freshly built row carries — otherwise every
// record compares as changed and the skip never fires.
function tokenSignature(row: TokenRowLike): string {
  return [
    String(row.field ?? ''),
    String(row.token_hash ?? ''),
    row.token == null ? '' : String(row.token),
  ].join(SIGNATURE_SEPARATOR)
}

// Multiplicities, not sets: #4681 reports token rows duplicated by the concurrent-replacement
// defect, and a set comparison reads such a record as already correct and preserves the duplicates
// forever. Counting sends it through a full rewrite, which collapses them.
function tallyOf(rows: Iterable<TokenRowLike>): Map<string, number> {
  const tally = new Map<string, number>()
  for (const row of rows) {
    const signature = tokenSignature(row)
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
  keyOf: (row: TRow) => string
): Map<string, Map<string, number>> {
  const tallies = new Map<string, Map<string, number>>()
  for (const row of rows) {
    const key = keyOf(row)
    const tally = tallies.get(key) ?? new Map<string, number>()
    const signature = tokenSignature(row)
    tally.set(signature, (tally.get(signature) ?? 0) + 1)
    tallies.set(key, tally)
  }
  return tallies
}

export async function replaceSearchTokensForRecord(
  db: Kysely<any>,
  params: BuildTokenOptions,
  options?: { trx?: SearchTokenExecutor },
): Promise<void> {
  if (isTokenExcludedEntityType(params.entityType)) {
    await deleteSearchTokensForRecord(db, params, options)
    return
  }
  const guardCiphertext = params.guardCiphertext ?? shouldGuardCiphertext()
  const rows = buildSearchTokenRows({ ...params, guardCiphertext })
  const config = params.config ?? resolveSearchConfig()
  if (!config.enabled) return
  const organizationId = params.organizationId ?? null
  const tenantId = params.tenantId ?? null
  const ciphertextFields = guardedFieldsOf(
    params.doc,
    ciphertextFieldsOf(params.doc, guardCiphertext),
    config,
    params.entityType,
  )
  const fieldPairs = buildFieldPairs(String(params.recordId), params.doc, ciphertextFields)

  // An empty pair list normally means the document is gone, and the delete below then purges the
  // record wholesale. It can now also mean every field was skipped as ciphertext, where a purge
  // would destroy precisely the tokens the skip exists to protect. Distinguish the two.
  if (params.doc && ciphertextFields.size && !fieldPairs.length) {
    debug('record.preserve-ciphertext', { entityType: params.entityType, recordId: params.recordId })
    return
  }

  // Same comparison #5402 gave the batch path, over the scope this path actually writes: the
  // delete below is narrowed to the document's own `(entity_id, field)` pairs, so the comparison
  // has to be narrowed the same way. Reading wider would let a token row under a field this
  // document does not carry — the `cf_` twin the search module used to write, say — read as a
  // difference forever and defeat the skip on every write.
  type NullableScopeWhereBuilder<T> = {
    where(column: 'tenant_id' | 'organization_id', op: 'is', value: null): T
    where(column: 'tenant_id' | 'organization_id', op: '=', value: string): T
  }
  const applyNullableScope = <T extends NullableScopeWhereBuilder<T>>(
    query: T,
    column: 'tenant_id' | 'organization_id',
    value: string | null,
  ): T => (value === null ? query.where(column, 'is', null) : query.where(column, '=', value))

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

  // Read through the caller's transaction when there is one. A separate connection cannot see that
  // transaction's own uncommitted writes, so it could report rows a pending delete has already
  // removed and talk this call out of re-inserting them.
  const reader = options?.trx ?? db

  // Count probe first, as in the batch path: it returns one row whatever the table holds, so a
  // record whose stored rows have run away (#4681) is settled without materializing them.
  const storedCountRows = await scopeTokenQuery(
    reader.selectFrom('search_tokens' as any).select(sql<number>`count(*)`.as('token_count') as any),
  ).execute()
  const storedCount = Number((storedCountRows as any[])[0]?.token_count ?? 0)

  let unchanged = storedCount === rows.length
  if (unchanged && rows.length) {
    const stored = await scopeTokenQuery(
      reader.selectFrom('search_tokens' as any).select(['field' as any, 'token_hash' as any, 'token' as any]),
    )
      // Counts already match, so this cannot truncate. It bounds the read if a concurrent writer
      // inserts between the probe and here; a truncated read compares as changed, which costs a
      // rewrite rather than a wrong skip.
      .limit(rows.length)
      .execute()
    unchanged = tallyEquals(tallyOf(rows), tallyOf(stored as any[]))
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

  if (options?.trx) {
    await writeTokens(options.trx)
    return
  }

  await db.transaction().execute(writeTokens)
}

export async function deleteSearchTokensForRecord(
  db: Kysely<any>,
  params: { entityType: string; recordId: string; organizationId?: string | null; tenantId?: string | null },
  options?: { trx?: SearchTokenExecutor },
): Promise<void> {
  const organizationId = params.organizationId ?? null
  const tenantId = params.tenantId ?? null
  const executor = options?.trx ?? db
  let deleteQuery = executor
    .deleteFrom('search_tokens' as any)
    .where('entity_type' as any, '=', params.entityType)
    .where('entity_id' as any, '=', String(params.recordId))
  deleteQuery = organizationId === null
    ? deleteQuery.where('organization_id', 'is', null)
    : deleteQuery.where('organization_id', '=', organizationId)
  deleteQuery = tenantId === null
    ? deleteQuery.where('tenant_id', 'is', null)
    : deleteQuery.where('tenant_id', '=', tenantId)
  await deleteQuery.execute()
}

export async function replaceSearchTokensForBatch(
  db: Kysely<any>,
  allPayloads: Array<BuildTokenOptions & { doc: Record<string, unknown> }>
): Promise<void> {
  if (!allPayloads.length) return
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
  if (excludedBuckets.size) {
    await db.transaction().execute(async (trx) => {
      for (const bucket of excludedBuckets.values()) {
        let excludedDelete = trx
          .deleteFrom('search_tokens')
          .where('entity_type', '=', bucket.entityType)
        excludedDelete = bucket.organizationId === null
          ? excludedDelete.where('organization_id', 'is', null)
          : excludedDelete.where('organization_id', '=', bucket.organizationId)
        excludedDelete = bucket.tenantId === null
          ? excludedDelete.where('tenant_id', 'is', null)
          : excludedDelete.where('tenant_id', '=', bucket.tenantId)
        await excludedDelete
          .where('entity_id', 'in', Array.from(bucket.ids))
          .execute()
      }
    })
  }
  if (!indexablePayloads.length) return
  const config = resolveSearchConfig()
  if (!config.enabled) return

  // A record carrying ciphertext drops out of the batch entirely, rather than being rewritten
  // without its encrypted fields. This path deletes by `entity_id` -- it cannot express "replace
  // these fields and leave those alone" the way the per-record path can -- so partial handling
  // here would still delete the tokens we are trying to protect. Skipping the record leaves every
  // one of its tokens, encrypted-field and plaintext-field alike, exactly as it was. The state is
  // transient by construction: `decrypt-database` followed by a reindex rebuilds all of it.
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

  const rows = payloads.flatMap((payload) => buildSearchTokenRows({ ...payload, config, guardCiphertext: guardFor(payload) }))
  if (!rows.length) {
    const entityType = payloads[0]?.entityType
    if (!entityType) return
    const ids = payloads.map((p) => String(p.recordId))
    await db
      .deleteFrom('search_tokens' as any)
      .where('entity_type' as any, '=', entityType)
      .where('entity_id' as any, 'in', ids)
      .execute()
    return
  }

  const scopeKey = (org: string | null, tenant: string | null) => `${org ?? '__null__'}|${tenant ?? '__null__'}`
  const scopeBuckets = new Map<string, { organizationId: string | null; tenantId: string | null; ids: Set<string> }>()

  for (const payload of payloads) {
    const org = payload.organizationId ?? null
    const tenant = payload.tenantId ?? null
    const key = scopeKey(org, tenant)
    const bucket = scopeBuckets.get(key) ?? { organizationId: org, tenantId: tenant, ids: new Set<string>() }
    bucket.ids.add(String(payload.recordId))
    scopeBuckets.set(key, bucket)
  }

  const recordKeyOf = (row: SearchTokenRow) =>
    `${scopeKey(row.organization_id ?? null, row.tenant_id ?? null)}|${String(row.entity_id)}`
  const builtTally = tallyTokenRows(rows, recordKeyOf)

  // Read outside the transaction, deliberately. The comparison decides only whether to skip a
  // rewrite, so a concurrent writer costs us at most a rewrite we declined — declined because the
  // table already held exactly the rows this call wanted to write. One ordering is worth naming
  // though: if the read matches and a concurrent writer then commits tokens built from a *staler*
  // doc, the unconditional rewrite this call used to perform would have overwritten them by
  // accident. It no longer does, so those stale rows survive until the record's next write. That
  // is a repair we lose, not a guarantee we break.
  const changedIdsByBucket = new Map<string, Set<string>>()
  for (const [key, bucket] of scopeBuckets.entries()) {
    const ids = Array.from(bucket.ids)
    const builtCountById = new Map<string, number>()
    for (const id of ids) {
      let total = 0
      const tally = builtTally.get(`${key}|${id}`)
      if (tally) for (const count of tally.values()) total += count
      builtCountById.set(id, total)
    }

    // Count probe first. Its result is one row per record in the batch, so it is bounded by the
    // batch size — unlike a bare row read, which would be bounded only by how many token rows the
    // table already holds for these ids, a quantity this function does not control and (per #4681)
    // has no reason to trust.
    let storedCountsQuery = db
      .selectFrom('search_tokens' as any)
      .select(['entity_id' as any, sql<number>`count(*)`.as('token_count') as any])
      .where('entity_type' as any, '=', payloads[0].entityType)
    storedCountsQuery = bucket.organizationId === null
      ? storedCountsQuery.where('organization_id', 'is', null)
      : storedCountsQuery.where('organization_id', '=', bucket.organizationId)
    storedCountsQuery = bucket.tenantId === null
      ? storedCountsQuery.where('tenant_id', 'is', null)
      : storedCountsQuery.where('tenant_id', '=', bucket.tenantId)
    const storedCounts = await storedCountsQuery
      .where('entity_id' as any, 'in', ids)
      .groupBy('entity_id' as any)
      .execute()
    const storedCountById = new Map<string, number>()
    for (const row of storedCounts as any[]) {
      storedCountById.set(String(row.entity_id), Number(row.token_count))
    }

    const changed = new Set<string>()
    // A record whose stored row count already differs is changed, whatever the rows say — the
    // duplicate case from #4681 resolves here without ever materializing the duplicated rows.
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
      let storedQuery = db
        .selectFrom('search_tokens' as any)
        .select(['entity_id' as any, 'field' as any, 'token_hash' as any, 'token' as any])
        .where('entity_type' as any, '=', payloads[0].entityType)
      storedQuery = bucket.organizationId === null
        ? storedQuery.where('organization_id', 'is', null)
        : storedQuery.where('organization_id', '=', bucket.organizationId)
      storedQuery = bucket.tenantId === null
        ? storedQuery.where('tenant_id', 'is', null)
        : storedQuery.where('tenant_id', '=', bucket.tenantId)
      const stored = await storedQuery
        .where('entity_id' as any, 'in', contentCandidates)
        // Counts already match, so this cannot truncate — it bounds the damage if a concurrent
        // writer inserts between the probe and this read. A truncated read compares as changed,
        // which costs a rewrite rather than a wrong skip.
        .limit(rowBudget)
        .execute()
      const storedTally = tallyTokenRows(stored as any[], (row) => String(row.entity_id))
      for (const id of contentCandidates) {
        if (!tallyEquals(builtTally.get(`${key}|${id}`), storedTally.get(id))) changed.add(id)
      }
    }
    changedIdsByBucket.set(key, changed)
  }

  const changedRecordKeys = new Set<string>()
  for (const [key, changed] of changedIdsByBucket.entries()) {
    for (const id of changed) changedRecordKeys.add(`${key}|${id}`)
  }
  debug('batch.skip', {
    entityType: payloads[0].entityType,
    recordCount: payloads.length,
    changedCount: changedRecordKeys.size,
    preservedCiphertextRecordCount: preservedRecordIds.size,
  })
  if (!changedRecordKeys.size) return

  await db.transaction().execute(async (trx) => {
    for (const [key, bucket] of scopeBuckets.entries()) {
      const changed = changedIdsByBucket.get(key)
      if (!changed?.size) continue
      // Delete by entity_id: a batch replaces all of a record's tokens, and a per-field OR over the
      // whole batch overflows the query compiler's call stack on large batches.
      let deleteQuery = trx
        .deleteFrom('search_tokens' as any)
        .where('entity_type' as any, '=', payloads[0].entityType)
      deleteQuery = bucket.organizationId === null
        ? deleteQuery.where('organization_id', 'is', null)
        : deleteQuery.where('organization_id', '=', bucket.organizationId)
      deleteQuery = bucket.tenantId === null
        ? deleteQuery.where('tenant_id', 'is', null)
        : deleteQuery.where('tenant_id', '=', bucket.tenantId)
      await deleteQuery
        .where('entity_id' as any, 'in', Array.from(changed))
        .execute()
    }
    const payloadWithTimestamps = rows
      .filter((row) => changedRecordKeys.has(recordKeyOf(row)))
      .map((row) => ({ ...row, created_at: sql`now()` }))
    for (const batch of chunk(payloadWithTimestamps, INSERT_BATCH_SIZE)) {
      await trx.insertInto('search_tokens' as any).values(batch as any).execute()
    }
  })
}
