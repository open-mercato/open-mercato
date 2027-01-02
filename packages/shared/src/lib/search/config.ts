import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isSecretFieldName } from './secret-fields'

const configLogger = createLogger('search').child({ component: 'config' })
const DEPRECATED_CONFIG_WARNINGS_KEY = Symbol.for('@open-mercato/shared/search-deprecated-config-warnings')

function getWarnedDeprecatedConfigKeys(): Set<string> {
  const g = globalThis as Record<symbol, unknown>
  let warned = g[DEPRECATED_CONFIG_WARNINGS_KEY] as Set<string> | undefined
  if (!warned) {
    warned = new Set<string>()
    g[DEPRECATED_CONFIG_WARNINGS_KEY] = warned
  }
  return warned
}

export type ScopedFieldOverrides = {
  includeGlobal: string[]
  excludeGlobal: string[]
  includeByEntity: Record<string, string[]>
  excludeByEntity: Record<string, string[]>
}

export type SearchConfig = {
  enabled: boolean
  minTokenLength: number
  enablePartials: boolean
  /**
   * When true, restores prefix expansion on fields classified as `longTextFields` or
   * multiline custom fields (`OM_SEARCH_LONG_TEXT_PARTIALS`, default `false`).
   */
  longTextPartials?: boolean
  /**
   * @deprecated Ignored on compact `search_tokens` (`compact_v2` always uses keyed
   * `HMAC-SHA256` truncated to signed `int8`). Retained for legacy pre-swap bridges.
   * earliest-removal=0.13.0
   */
  hashAlgorithm: 'sha256' | 'sha1' | 'md5'
  /**
   * @deprecated Raw plaintext `search_tokens.token` storage was removed on compact
   * `search_tokens` (`compact_v2`) for security. Setting `OM_SEARCH_STORE_RAW_TOKENS=true`
   * logs a warning and is ignored on `compact_v2`.
   * earliest-removal=0.13.0
   */
  storeRawTokens: boolean
  /**
   * When true, a like/ilike on a PLAINTEXT base column runs as SQL ILIKE — one containment
   * predicate per word of the term, ANDed — instead of being rewritten into an approximate
   * search-token match; encrypted columns always keep the token path (ILIKE against ciphertext
   * cannot match).
   *
   * Off by default, per #5383: the token store is expected to become faster than ILIKE once
   * tokenization is made semantically equivalent to it, so the plan there is to keep this switch
   * off until that follow-up lands rather than trade performance for correctness by default. #5803
   * documents the correctness gap this switch closes when enabled: the token rewrite is lossy in a
   * way that silently returns the WRONG record rather than merely extra ones (tokenization splits
   * on non-alphanumerics and drops fragments under minTokenLength, so `2026-08` and `2026-01` both
   * reduce to {202, 2026} and a picker offers the neighbouring period; a term that tokenizes to
   * nothing (`08`) drops the predicate entirely and matches every row) — a deployment that hits
   * that gap before #5383 lands can opt in here.
   *
   * Per-word ANDing (see lib/search/containment) is a trade-off, not a strict improvement, over
   * the single-literal ILIKE #4622 originally introduced: the token subquery matched a value
   * carrying every token in any order with anything between them, so `?search=Warehouse 1757`
   * must keep matching `Warehouse A 1757` — a single verbatim `ILIKE '%Warehouse 1757%'` would
   * not, and TC-RESO-009 pins that as required behavior. The same word-order independence also
   * widens multi-word document-number searches: `?search=ZK 1/2026` now also matches
   * `ZK 11/2026` and `1/2026 ZK`, where the old single-literal ILIKE matched neither.
   *
   * Set `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=true` to opt into declared-column ILIKE
   * ahead of #5383. Leaving it unset keeps the token rewrite on every column, but a column the
   * encryption map reports as plaintext gets the token match ANDed with a folded per-word
   * containment predicate (lib/search/tokenContainment): narrowing only, diacritic- and
   * case-insensitive like the tokenizer, so the #5803 wrong-record and match-everything results are
   * gone on the default path too. An unknown encryption map skips that narrowing.
   */
  useIlikeForNonEncryptedFields?: boolean
  blocklistedFields: string[]
  entityBlocklistedFields?: Record<string, string[]>
  enumFieldOverrides?: ScopedFieldOverrides
  literalSearchFieldOverrides?: ScopedFieldOverrides
  longTextFieldOverrides?: ScopedFieldOverrides
  maxFieldChars?: number
  maxTokensPerField?: number
  /**
   * Ceiling on token rows across all fields of one record; `0` disables it. The budget is spent in
   * the order the document's own keys iterate in, so on an over-budget record *which* fields stay
   * searchable depends on that key order — see `buildSearchTokenRows` in
   * `@open-mercato/core/modules/query_index/lib/search-tokens` before recomputing expected tokens
   * from a document that did not come straight from the indexer.
   */
  maxTokensPerRecord?: number
  /**
   * Ceiling on distinct words the `tokens` search strategy looks up for one query; `0` disables it.
   * Each word is one posting-list read, so a pasted paragraph would otherwise read hundreds of them.
   * Words past the limit are ignored, which can only widen the result.
   */
  maxQueryTerms?: number
  /**
   * Keyset page size (maximum distinct tenant scopes queried per SQL batch) during complete
   * superadmin cross-tenant token lookups (`scope.tenantId === undefined`,
   * `OM_SEARCH_MAX_CROSS_TENANT_SCOPES`, default `500`). All authorized tenant pages are
   * exhausted rather than truncated.
   */
  maxCrossTenantScopes?: number
}

export const DEFAULT_SEARCH_MIN_TOKEN_LENGTH = 3
export const DEFAULT_SEARCH_MAX_FIELD_CHARS = 20_000
export const DEFAULT_SEARCH_MAX_TOKENS_PER_FIELD = 5_000
export const DEFAULT_SEARCH_MAX_TOKENS_PER_RECORD = 20_000
export const DEFAULT_SEARCH_MAX_QUERY_TERMS = 10
export const DEFAULT_SEARCH_MAX_CROSS_TENANT_SCOPES = 500

export type SearchTokenLimits = {
  maxFieldChars: number
  maxTokensPerField: number
  maxTokensPerRecord: number
}

const DEFAULT_BLOCKLIST = ['password', 'token', 'secret', 'hash', 'private_key', 'credential']

const ENTITY_BLOCKLIST_SEPARATOR = '@'

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  return parseBooleanWithDefault(raw, fallback)
}

function parseNumber(raw: string | undefined, fallback: number, min = 1): number {
  return parseNumberWithDefault(raw, fallback, { integer: true, min })
}

export function resolveSearchTokenLimits(config: SearchConfig): SearchTokenLimits {
  const resolveLimit = (value: number | undefined, fallback: number): number => {
    if (value === undefined) return fallback
    if (!Number.isFinite(value) || value < 0) return fallback
    return Math.trunc(value)
  }
  return {
    maxFieldChars: resolveLimit(config.maxFieldChars, DEFAULT_SEARCH_MAX_FIELD_CHARS),
    maxTokensPerField: resolveLimit(config.maxTokensPerField, DEFAULT_SEARCH_MAX_TOKENS_PER_FIELD),
    maxTokensPerRecord: resolveLimit(config.maxTokensPerRecord, DEFAULT_SEARCH_MAX_TOKENS_PER_RECORD),
  }
}

export function resolveSearchMaxQueryTerms(config: SearchConfig): number {
  const value = config.maxQueryTerms
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_SEARCH_MAX_QUERY_TERMS
  return Math.trunc(value)
}

export function resolveSearchLongTextPartials(config?: SearchConfig): boolean {
  if (config?.longTextPartials !== undefined) return config.longTextPartials === true
  return parseBoolean(process.env.OM_SEARCH_LONG_TEXT_PARTIALS, false)
}

export function resolveSearchMaxCrossTenantScopes(config?: SearchConfig): number {
  const value = config?.maxCrossTenantScopes
  if (value !== undefined && Number.isFinite(value) && value >= 1) return Math.trunc(value)
  return parseNumber(process.env.OM_SEARCH_MAX_CROSS_TENANT_SCOPES, DEFAULT_SEARCH_MAX_CROSS_TENANT_SCOPES, 1)
}

/**
 * Emit once-per-process deprecation warnings when legacy `OM_SEARCH_STORE_RAW_TOKENS`
 * or non-default `OM_SEARCH_HASH_ALGO` env settings are configured on `compact_v2`.
 */
export function warnDeprecatedSearchConfigForCompactV2(config?: SearchConfig): void {
  const cfg = config ?? resolveSearchConfig()
  const warned = getWarnedDeprecatedConfigKeys()

  if (cfg.storeRawTokens && !warned.has('OM_SEARCH_STORE_RAW_TOKENS')) {
    warned.add('OM_SEARCH_STORE_RAW_TOKENS')
    configLogger.warn(
      'OM_SEARCH_STORE_RAW_TOKENS=true is deprecated (earliest-removal=0.13.0) and ignored on compact search_tokens; raw token storage is disabled for security.',
      { env: 'OM_SEARCH_STORE_RAW_TOKENS' },
    )
  }

  const rawAlgo = (process.env.OM_SEARCH_HASH_ALGO ?? '').trim().toLowerCase()
  const nonDefaultAlgo = (rawAlgo.length > 0 && rawAlgo !== 'sha256') || cfg.hashAlgorithm !== 'sha256'
  if (nonDefaultAlgo && !warned.has('OM_SEARCH_HASH_ALGO')) {
    warned.add('OM_SEARCH_HASH_ALGO')
    configLogger.warn(
      'OM_SEARCH_HASH_ALGO is deprecated (earliest-removal=0.13.0) and ignored on compact search_tokens; compact storage always uses per-tenant keyed HMAC-SHA256 truncated to int8.',
      { env: 'OM_SEARCH_HASH_ALGO', configuredAlgorithm: rawAlgo || cfg.hashAlgorithm },
    )
  }
}

export function resetDeprecatedSearchConfigWarnings(): void {
  getWarnedDeprecatedConfigKeys().clear()
}

function parseHashAlgorithm(raw: string | undefined): 'sha256' | 'sha1' | 'md5' {
  const value = (raw ?? '').trim().toLowerCase()
  if (value === 'sha1') return 'sha1'
  if (value === 'md5') return 'md5'
  return 'sha256'
}

/**
 * Parses `OM_SEARCH_FIELD_BLOCKLIST` into a global list plus per-entity-type lists.
 *
 * Why: a deployment often needs to keep one large free-text column out of the token
 * index (e-mail bodies on `customers:customer_interaction`) while still indexing the
 * same-named column elsewhere. A flat global list cannot express that.
 *
 * How to apply: entries are comma-separated; an entry may carry an optional
 * `entityType@` prefix — `body` blocks the field everywhere, while
 * `customers:customer_interaction@body` blocks it only for that entity type. Entries
 * whose field part is empty are ignored so malformed env input cannot break indexing.
 */
function parseFieldBlocklist(raw: string | undefined): {
  global: string[]
  byEntity: Record<string, string[]>
} {
  const global: string[] = []
  const byEntity = new Map<string, string[]>()

  for (const rawEntry of parseCommaSeparatedList(raw)) {
    const entry = rawEntry.toLowerCase()
    const separatorIndex = entry.indexOf(ENTITY_BLOCKLIST_SEPARATOR)
    const entityType = separatorIndex >= 0 ? entry.slice(0, separatorIndex).trim() : ''
    const field = separatorIndex >= 0 ? entry.slice(separatorIndex + 1).trim() : entry
    if (!field.length) continue

    if (!entityType.length) {
      if (!global.includes(field)) global.push(field)
      continue
    }

    const scoped = byEntity.get(entityType) ?? []
    if (!scoped.includes(field)) scoped.push(field)
    byEntity.set(entityType, scoped)
  }

  for (const fallback of DEFAULT_BLOCKLIST) {
    if (!global.includes(fallback)) global.push(fallback)
  }

  const scopedBlocklist = Object.create(null) as Record<string, string[]>
  for (const [entityType, fields] of byEntity) scopedBlocklist[entityType] = fields

  return { global, byEntity: scopedBlocklist }
}

/**
 * Parses comma-separated exact-match field policy overrides supporting:
 * - `field` (global include)
 * - `-field` (global opt-out)
 * - `entityType@field` (entity-scoped include)
 * - `-entityType@field` (entity-scoped opt-out)
 */
export function parseScopedFieldList(raw: string | undefined): ScopedFieldOverrides {
  const includeGlobal: string[] = []
  const excludeGlobal: string[] = []
  const includeByEntityMap = new Map<string, string[]>()
  const excludeByEntityMap = new Map<string, string[]>()

  for (const rawEntry of parseCommaSeparatedList(raw)) {
    const normalized = rawEntry.toLowerCase()
    const isExclude = normalized.startsWith('-')
    const body = (isExclude ? normalized.slice(1) : normalized).trim()
    if (!body.length) continue

    const separatorIndex = body.indexOf(ENTITY_BLOCKLIST_SEPARATOR)
    if (separatorIndex >= 0) {
      const entityType = body.slice(0, separatorIndex).trim()
      const field = body.slice(separatorIndex + 1).trim()
      if (!entityType.length || !field.length) continue
      const targetMap = isExclude ? excludeByEntityMap : includeByEntityMap
      const list = targetMap.get(entityType) ?? []
      if (!list.includes(field)) list.push(field)
      targetMap.set(entityType, list)
      continue
    }

    const targetList = isExclude ? excludeGlobal : includeGlobal
    if (!targetList.includes(body)) targetList.push(body)
  }

  const includeByEntity = Object.create(null) as Record<string, string[]>
  for (const [entityType, fields] of includeByEntityMap) includeByEntity[entityType] = fields

  const excludeByEntity = Object.create(null) as Record<string, string[]>
  for (const [entityType, fields] of excludeByEntityMap) excludeByEntity[entityType] = fields

  return {
    includeGlobal,
    excludeGlobal,
    includeByEntity,
    excludeByEntity,
  }
}

export function resolveSearchConfig(): SearchConfig {
  const blocklist = parseFieldBlocklist(process.env.OM_SEARCH_FIELD_BLOCKLIST)
  return {
    enabled: parseBoolean(process.env.OM_SEARCH_ENABLED, true),
    minTokenLength: resolveSearchMinTokenLength(),
    enablePartials: parseBoolean(process.env.OM_SEARCH_ENABLE_PARTIAL, true),
    longTextPartials: parseBoolean(process.env.OM_SEARCH_LONG_TEXT_PARTIALS, false),
    hashAlgorithm: parseHashAlgorithm(process.env.OM_SEARCH_HASH_ALGO),
    storeRawTokens: parseBoolean(process.env.OM_SEARCH_STORE_RAW_TOKENS, false),
    useIlikeForNonEncryptedFields: parseBoolean(process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS, false),
    blocklistedFields: blocklist.global,
    entityBlocklistedFields: blocklist.byEntity,
    enumFieldOverrides: parseScopedFieldList(process.env.OM_SEARCH_ENUM_FIELDS),
    literalSearchFieldOverrides: parseScopedFieldList(process.env.OM_SEARCH_LITERAL_SEARCH_FIELDS),
    longTextFieldOverrides: parseScopedFieldList(process.env.OM_SEARCH_LONG_TEXT_FIELDS),
    maxFieldChars: parseNumber(process.env.OM_SEARCH_MAX_FIELD_CHARS, DEFAULT_SEARCH_MAX_FIELD_CHARS, 0),
    maxTokensPerField: parseNumber(process.env.OM_SEARCH_MAX_TOKENS_PER_FIELD, DEFAULT_SEARCH_MAX_TOKENS_PER_FIELD, 0),
    maxTokensPerRecord: parseNumber(process.env.OM_SEARCH_MAX_TOKENS_PER_RECORD, DEFAULT_SEARCH_MAX_TOKENS_PER_RECORD, 0),
    maxQueryTerms: parseNumber(process.env.OM_SEARCH_MAX_QUERY_TERMS, DEFAULT_SEARCH_MAX_QUERY_TERMS, 0),
    maxCrossTenantScopes: parseNumber(
      process.env.OM_SEARCH_MAX_CROSS_TENANT_SCOPES,
      DEFAULT_SEARCH_MAX_CROSS_TENANT_SCOPES,
      1,
    ),
  }
}

/**
 * Single matcher for "should this field be kept out of the search index?".
 *
 * Why: the per-field token path and the `search_text` aggregate previously each
 * decided this on their own, and the aggregate simply never consulted the config —
 * so a blocklisted column's text came back into the index under the aggregate's
 * field name (#4624). Both paths now share this function so they cannot drift.
 *
 * How to apply: pass the document's field name and the entity type being indexed;
 * `entityType` may be omitted when unknown, in which case only global entries apply.
 * Matching keeps the historical substring semantics (`fieldName.includes(pattern)`);
 * a name that says the value is a credential or a digest is always kept out.
 */
export function isSearchFieldBlocklisted(
  field: string,
  entityType: string | null | undefined,
  config: SearchConfig,
): boolean {
  if (isSecretFieldName(field)) return true
  const lower = field.toLowerCase()
  if (config.blocklistedFields.some((blocked) => lower.includes(blocked))) return true
  if (!entityType) return false
  const scoped = config.entityBlocklistedFields?.[entityType.trim().toLowerCase()]
  if (!Array.isArray(scoped) || !scoped.length) return false
  return scoped.some((blocked) => lower.includes(blocked))
}

/**
 * Browser-safe accessor for the minimum search token length.
 *
 * Why: client components (e.g. global search dialog) must mirror the server-side
 * tokenizer's `minTokenLength` so the UI gates the request before hitting an
 * empty result set. Pulling the value through this single helper keeps the env
 * contract (`OM_SEARCH_MIN_LEN`) authoritative on both sides.
 *
 * How to apply: call from anywhere — server, client (when the host app exposes
 * `OM_SEARCH_MIN_LEN` through `next.config.ts`'s `env` block), or tests.
 */
export function resolveSearchMinTokenLength(): number {
  return parseNumber(process.env.OM_SEARCH_MIN_LEN, DEFAULT_SEARCH_MIN_TOKEN_LENGTH, 1)
}
