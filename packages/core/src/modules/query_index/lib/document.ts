import { sql, type RawBuilder } from 'kysely'
import {
  isSearchFieldBlocklisted,
  resolveSearchConfig,
  type SearchConfig,
} from '@open-mercato/shared/lib/search/config'
import {
  extractSearchTokenTexts,
  isKnownNumericSearchField,
  isTokenExcludedSearchField,
  resolveEntitySearchFieldPolicy,
  resolveJsonTokenPathsForField,
  type ResolvedEntitySearchFieldPolicy,
} from '@open-mercato/shared/lib/search/fieldPolicy'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { isIndexDocEnrichedKey } from './doc-enrichers'
import { isAddressCustomFieldHost, isAddressValuesIndexField } from '@open-mercato/core/modules/entities/lib/addressCustomFieldPolicy'

export type IndexDocumentScope = {
  organizationId?: string | null
  tenantId?: string | null
}

export type IndexCustomFieldValue = {
  key: string
  value: unknown
  organizationId?: string | null
  tenantId?: string | null
}

/**
 * @deprecated `search_text` is no longer written to `search_tokens`; retained in
 * `entity_indexes.doc` only as a bridge for `OM_SEARCH_ENABLED=false` / no-token
 * fallback queries. earliest-removal=0.13.0
 */
export const AGGREGATE_SEARCH_FIELD = 'search_text'

const CUSTOMER_PROFILE_ENTITY_TYPES = new Set([
  'customers:customer_person_profile',
  'customers:customer_company_profile',
])

export function isCustomerProfileEntityType(entityType: string): boolean {
  return CUSTOMER_PROFILE_ENTITY_TYPES.has(entityType)
}

export function customerProfileParentActive(profileTable: string): RawBuilder<boolean> {
  return sql<boolean>`exists (select 1 from ${sql.table('customer_entities')} as ${sql.id('parent_entity')} where ${sql.ref('parent_entity.id')} = ${sql.ref(`${profileTable}.entity_id`)} and ${sql.ref('parent_entity.tenant_id')} = ${sql.ref(`${profileTable}.tenant_id`)} and ${sql.ref('parent_entity.organization_id')} = ${sql.ref(`${profileTable}.organization_id`)} and ${sql.ref('parent_entity.deleted_at')} is null)`
}

function readScopeId(row: Record<string, unknown>, snakeKey: string, camelKey: string): string | null {
  const value = row[snakeKey] ?? row[camelKey]
  if (value === undefined || value === null) return null
  const normalized = String(value).trim()
  return normalized.length > 0 ? normalized : null
}

export type CustomerProfileScope = {
  tenantId: string | null
  organizationId: string | null
}

export function readCustomerProfileScope(row: Record<string, unknown>): CustomerProfileScope {
  return {
    tenantId: readScopeId(row, 'tenant_id', 'tenantId'),
    organizationId: readScopeId(row, 'organization_id', 'organizationId'),
  }
}

export function doesCustomerProfileParentMatchScope(
  profileRow: Record<string, unknown>,
  parentRow: Record<string, unknown>,
): boolean {
  const profileScope = readCustomerProfileScope(profileRow)
  const parentScope = readCustomerProfileScope(parentRow)
  if (!profileScope.tenantId || !parentScope.tenantId || profileScope.tenantId !== parentScope.tenantId) {
    return false
  }
  if (!profileScope.organizationId || !parentScope.organizationId || profileScope.organizationId !== parentScope.organizationId) {
    return false
  }
  return true
}

const VERIFIED_ACTIVE_CUSTOMER_PROFILE_DOCS_KEY = Symbol.for('@open-mercato/query-index/verified-active-customer-profile-docs')
type VerifiedActiveCustomerProfileGlobals = typeof globalThis & {
  [VERIFIED_ACTIVE_CUSTOMER_PROFILE_DOCS_KEY]?: WeakSet<Record<string, unknown>>
}

function verifiedActiveCustomerProfileDocs(): WeakSet<Record<string, unknown>> {
  const globals = globalThis as VerifiedActiveCustomerProfileGlobals
  return globals[VERIFIED_ACTIVE_CUSTOMER_PROFILE_DOCS_KEY] ??= new WeakSet<Record<string, unknown>>()
}

export function markCustomerProfileParentVerifiedActive(doc: Record<string, unknown>): void {
  verifiedActiveCustomerProfileDocs().add(doc)
}

export function isCustomerProfileParentVerifiedActive(doc: Record<string, unknown>): boolean {
  return verifiedActiveCustomerProfileDocs().has(doc)
}

export function omitCustomerPhoneLookupField(doc: Record<string, unknown>, entityType: string | null | undefined): void {
  if (
    entityType === 'customers:customer_entity'
    || entityType === 'customers:customer_person_profile'
    || entityType === 'customers:customer_company_profile'
  ) {
    delete doc.primary_phone_digits_hash
  }
}

export function omitCustomerLookupHashes(
  doc: Record<string, unknown>,
  entityType: string | null | undefined,
): Record<string, unknown> {
  if (
    entityType !== 'customers:customer_entity'
    && entityType !== 'customers:customer_person_profile'
    && entityType !== 'customers:customer_company_profile'
  ) return doc

  const filtered = { ...doc }
  omitCustomerPhoneLookupField(filtered, entityType)
  delete filtered.primary_email_hash
  delete filtered.domain_hash
  delete filtered.relationship_health_hash
  return filtered
}

const NESTED_INDEX_SECRET_KEY_RE = /^(?:provider[_-]?settings|gateway[_-]?settings|gateway[_-]?metadata|webhook[_-]?log|custom[_-]?headers|strategy[_-]?config|provider[_-]?metadata)$/i

function stripNestedSecretsForIndex(
  value: unknown,
  entityType: string | null,
  config: SearchConfig,
  depth = 0,
): unknown {
  if (value === null || value === undefined || typeof value !== 'object' || depth >= 12) return value
  if (value instanceof Date) return value
  if (Array.isArray(value)) {
    return value.map((item) => stripNestedSecretsForIndex(item, entityType, config, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (NESTED_INDEX_SECRET_KEY_RE.test(key) || isSearchFieldBlocklisted(key, entityType, config)) {
      continue
    }
    out[key] = stripNestedSecretsForIndex(entry, entityType, config, depth + 1)
  }
  return out
}

export function filterIndexDocumentForStorage(
  doc: Record<string, unknown>,
  config: SearchConfig = resolveSearchConfig(),
  entityType: string | null = null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(doc)) {
    if (NESTED_INDEX_SECRET_KEY_RE.test(field)) continue
    const keepTopLevel = field.startsWith('cf:')
      || field.startsWith('l10n:')
      || !isSearchFieldBlocklisted(field, entityType, config)
    if (!keepTopLevel) continue
    out[field] = stripNestedSecretsForIndex(value, entityType, config)
  }
  return out
}

/**
 * Controls which fields may contribute text to the `search_text` aggregate.
 *
 * Every property is optional so existing callers keep working unchanged: an
 * omitted `config` is resolved from the environment, and an omitted `entityType`
 * means only the global blocklist entries apply.
 *
 * `guardCiphertext` is the search-token ciphertext guard resolved for the row
 * (`resolveCiphertextGuard`). When it is on, a value still shaped like an encryption
 * envelope is one no read key opened, so it is left out of the aggregate instead of
 * being concatenated into text that would tokenize into hashes of base64 noise.
 */
export type AggregateSearchOptions = {
  entityType?: string | null
  config?: SearchConfig
  guardCiphertext?: boolean
}

function normalizeScopeValue(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value === '') return null
  return value
}

function isScopedValueVisible(
  scopeValue: string | null,
  fieldValue: string | null,
): boolean {
  if (scopeValue === null) return fieldValue === null
  return fieldValue === null || fieldValue === scopeValue
}

function normalizeValue(value: unknown): unknown {
  if (value === undefined) return null
  return value
}

function collectAggregateSearchValues(
  field: string,
  value: unknown,
  entityType: string | null,
  config: SearchConfig,
  guardCiphertext: boolean,
  policy: ResolvedEntitySearchFieldPolicy | undefined,
): string[] {
  const lower = field.toLowerCase()
  if (
    lower === AGGREGATE_SEARCH_FIELD
    || lower === 'id'
    || lower.endsWith('_id')
    || lower.endsWith('.id')
    || lower.endsWith('_at')
    || ['created_at', 'updated_at', 'deleted_at', 'tenant_id', 'organization_id'].includes(lower)
  ) {
    return []
  }

  if (isSearchFieldBlocklisted(field, entityType, config)) return []
  if (isIndexDocEnrichedKey(entityType, field)) return []
  if (isTokenExcludedSearchField(policy, field)) return []

  const isIndexable = (entry: string) =>
    entry.length > 0 && !(guardCiphertext && looksLikeEncryptedPayload(entry))

  const safeValue = stripNestedSecretsForIndex(value, entityType, config)
  const jsonPaths = resolveJsonTokenPathsForField(policy, field)
  const suppressDecimalStrings = isKnownNumericSearchField(field, policy)
  const extracted = extractSearchTokenTexts(safeValue, jsonPaths, { suppressDecimalStrings })
  if (!extracted.length) return []
  return extracted.map((entry) => entry.trim()).filter(isIndexable)
}

/**
 * @deprecated `search_text` is retained in `entity_indexes.doc` only as a compatibility
 * bridge through `0.12.x` and is no longer written to `search_tokens`.
 * earliest-removal=0.13.0
 */
export function attachAggregateSearchField(
  doc: Record<string, unknown>,
  options: AggregateSearchOptions = {},
): Record<string, unknown> {
  const config = options.config ?? resolveSearchConfig()
  const entityType = options.entityType ?? null
  const guardCiphertext = options.guardCiphertext === true
  const policy = entityType ? resolveEntitySearchFieldPolicy(entityType, config) : undefined
  const parts: string[] = []
  const seen = new Set<string>()

  for (const [field, value] of Object.entries(doc)) {
    if (isAddressValuesIndexField(entityType, field)) {
      delete doc[field]
      continue
    }
    const values = collectAggregateSearchValues(field, value, entityType, config, guardCiphertext, policy)
    for (const entry of values) {
      const key = entry.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      parts.push(entry)
    }
  }

  if (parts.length > 0) {
    doc[AGGREGATE_SEARCH_FIELD] = parts.join('\n')
  }

  return doc
}

/**
 * @deprecated `search_text` is retained in `entity_indexes.doc` only as a compatibility
 * bridge through `0.12.x` and is no longer written to `search_tokens`.
 * earliest-removal=0.13.0
 *
 * Recomputes the aggregate on a shallow copy of `doc`.
 *
 * Search tokens are built from the *decrypted* index document, while the document
 * persisted in `entity_indexes` stays encrypted at rest. The aggregate composed during
 * document build therefore concatenates ciphertext for every field an encryption map
 * covers, and `decryptIndexDocForSearch` cannot repair it because `search_text` is on no
 * map (#5625). Token writers call this on the decrypted document so the aggregate is
 * tokenized from the same plaintext a user actually searches for; the copy keeps the
 * caller's stored document untouched.
 *
 * A pre-existing aggregate is blanked before recomposition rather than deleted: an empty
 * string yields no tokens, but it keeps the key on the document, and
 * `replaceSearchTokensForRecord` scopes its DELETE to the document's own field names. A
 * deleted key would drop `search_text` out of that scope and strand the ciphertext-derived
 * rows with no writer left to remove them.
 */
export function rebuildAggregateSearchField(
  doc: Record<string, unknown>,
  options: AggregateSearchOptions = {},
): Record<string, unknown> {
  const copy = { ...doc }
  // `collectAggregateSearchValues` skips the aggregate's own key, so this blank is
  // overwritten whenever anything survives the blocklist and stays blank otherwise.
  if (AGGREGATE_SEARCH_FIELD in copy) copy[AGGREGATE_SEARCH_FIELD] = ''
  return attachAggregateSearchField(copy, options)
}

export function buildIndexDocument(
  baseRow: Record<string, unknown>,
  customFieldValues: Iterable<IndexCustomFieldValue> = [],
  scope: IndexDocumentScope = {},
  options: AggregateSearchOptions = {},
): Record<string, unknown> {
  const config = options.config ?? resolveSearchConfig()
  const entityType = options.entityType ?? null
  const doc: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(omitCustomerLookupHashes(baseRow, options.entityType))) {
    if (NESTED_INDEX_SECRET_KEY_RE.test(key)) continue
    doc[key] = stripNestedSecretsForIndex(value, entityType, config)
  }

  const scopeOrg = normalizeScopeValue(scope.organizationId ?? null)
  const scopeTenant = normalizeScopeValue(scope.tenantId ?? null)

  const grouped = new Map<string, unknown[]>()
  const indexableCustomFields = options.entityType && isAddressCustomFieldHost(options.entityType) ? [] : customFieldValues
  for (const field of indexableCustomFields) {
    const org = normalizeScopeValue(field.organizationId ?? null)
    const tenant = normalizeScopeValue(field.tenantId ?? null)

    if (!isScopedValueVisible(scopeOrg, org)) continue
    if (!isScopedValueVisible(scopeTenant, tenant)) continue

    const bucketKey = `cf:${field.key}`
    let bucket = grouped.get(bucketKey)
    if (!bucket) {
      bucket = []
      grouped.set(bucketKey, bucket)
    }

    const { value } = field
    if (Array.isArray(value)) {
      for (const entry of value) bucket.push(normalizeValue(entry))
    } else {
      bucket.push(normalizeValue(value))
    }
  }

  for (const [key, values] of grouped.entries()) {
    if (values.length === 1) {
      doc[key] = values[0]
    } else if (values.length > 1) {
      doc[key] = values
    }
  }

  return attachAggregateSearchField(doc, options)
}
