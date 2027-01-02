import { sql, type RawBuilder } from 'kysely'
import { tokenizeQueryForField } from '../search/tokenize'
import { isLongTextSearchField, resolveEntitySearchFieldPolicy } from '../search/fieldPolicy'
import type { SearchTokenKeyMaterial } from '../search/tokenKey'
import type { SearchTokenStorageMode } from '../search/storageMode'
import { getActiveSearchTokenProvider } from '../search/tokenProvider'
import type { SearchConfig } from '../search/config'
import { fieldNameCandidates } from './encrypted-sort'
import type { NormalizedFilter } from './join-utils'

const NEGATED_TEXT_CONTEXT = Symbol('negatedTextContext')
const CIPHERTEXT_ENVELOPE_PATTERN = '^(?:[A-Za-z0-9+/=]{16}:[A-Za-z0-9+/=]*:[A-Za-z0-9+/=]{24}:v1|[A-Za-z0-9._-]{1,32}:[A-Za-z0-9+/=]{16}:[A-Za-z0-9+/=]*:[A-Za-z0-9+/=]{24}:v2)$'

export const ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE = 'ENCRYPTED_NEGATION_UNSUPPORTED'

export type EncryptedNegationUnsupportedReason = 'search_disabled' | 'unindexable_term'

export class EncryptedNegationUnsupportedError extends TypeError {
  readonly code = ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE
  readonly reason: EncryptedNegationUnsupportedReason

  constructor(reason: EncryptedNegationUnsupportedReason) {
    super('[internal] QueryEngine: encrypted text negation requires an indexable search term and search tokens')
    this.name = 'EncryptedNegationUnsupportedError'
    this.reason = reason
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

export function isEncryptedNegationUnsupportedError(err: unknown): err is EncryptedNegationUnsupportedError {
  if (err instanceof EncryptedNegationUnsupportedError) return true
  if (!(err instanceof Error)) return false
  return (err as { code?: unknown }).code === ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE
}

export type NegatedTextContext = {
  entity: string
  field: string
  recordIdColumn: string
  recordIdIsUuid?: boolean
  organizationIdColumn: string | null
  tenantId: string | null
  organizationScope?: { ids: string[]; includeNull: boolean } | null
  searchEnabled: boolean
  searchConfig: SearchConfig
  encryptedFields: readonly string[] | null
  mixedValues?: boolean
  isLongTextField?: boolean
  storageMode?: SearchTokenStorageMode
  entityTypeIds?: ReadonlyMap<string, number>
  fieldIds?: ReadonlyMap<string, number>
  readKeys?: readonly SearchTokenKeyMaterial[]
}

type PreparedNegatedText = {
  [NEGATED_TEXT_CONTEXT]: true
  pattern: string
  context: NegatedTextContext
}

function isPlaintext(context: NegatedTextContext): boolean {
  const candidates = fieldNameCandidates(context.field)
  return context.encryptedFields !== null
    && !context.encryptedFields.some((field) => fieldNameCandidates(field).some((candidate) => candidates.includes(candidate)))
}

function isLongTextNegatedField(context: NegatedTextContext): boolean {
  if (context.isLongTextField) return true
  const policy = resolveEntitySearchFieldPolicy(context.entity, context.searchConfig)
  if (context.field.startsWith('cf:')) {
    return isLongTextSearchField(policy, context.field)
  }
  return fieldNameCandidates(context.field).some((candidate) => isLongTextSearchField(policy, candidate))
}

export async function prepareNotIlikeFilters(
  filters: NormalizedFilter[],
  resolveContext: (field: string) => Promise<NegatedTextContext>,
): Promise<void> {
  for (const filter of filters) {
    if (filter.op !== 'not_ilike') continue
    if (typeof filter.value !== 'string') throw new TypeError('[internal] QueryEngine: text negation requires a string pattern')
    const resolvedContext = await resolveContext(filter.field)
    const context = { ...resolvedContext, mixedValues: resolvedContext.mixedValues || filter.field.startsWith('cf:') }
    if (!context.mixedValues && !isPlaintext(context)) {
      if (!context.searchEnabled) {
        throw new EncryptedNegationUnsupportedError('search_disabled')
      }
      if (!tokenizeQueryForField(filter.value, context.searchConfig, { isLongText: isLongTextNegatedField(context) }).tokens.length) {
        throw new EncryptedNegationUnsupportedError('unindexable_term')
      }
    }
    filter.value = { [NEGATED_TEXT_CONTEXT]: true, pattern: filter.value, context } satisfies PreparedNegatedText
  }
}

function isPrepared(value: unknown): value is PreparedNegatedText {
  return !!value && typeof value === 'object'
    && (value as Record<symbol, unknown>)[NEGATED_TEXT_CONTEXT] === true
}

function buildTokenExclusion(expression: RawBuilder<unknown>, pattern: string, context: NegatedTextContext): RawBuilder<boolean> {
  if (!context.searchEnabled) return sql<boolean>`false`
  const { tokens, hashes } = tokenizeQueryForField(pattern, context.searchConfig, { isLongText: isLongTextNegatedField(context) })
  if (!tokens.length) return sql<boolean>`false`

  return getActiveSearchTokenProvider().buildExclusionPredicate({
    expression,
    entity: context.entity,
    field: context.field,
    tokens,
    legacyHashes: hashes,
    recordIdColumn: context.recordIdColumn,
    recordIdIsUuid: context.recordIdIsUuid,
    organizationIdColumn: context.organizationIdColumn,
    tenantId: context.tenantId,
    organizationScope: context.organizationScope,
    readContext: context.storageMode
      ? {
          storageMode: context.storageMode,
          entityTypeIds: context.entityTypeIds ?? new Map(),
          fieldIds: context.fieldIds ?? new Map(),
          readKeys: context.readKeys ?? [],
        }
      : null,
  })
}

export function buildNotIlikePredicate(column: string | RawBuilder<unknown>, value: unknown): RawBuilder<boolean> {
  const expression = typeof column === 'string' ? sql.ref(column) : column
  if (!isPrepared(value)) {
    if (typeof value !== 'string') throw new TypeError('[internal] QueryEngine: text negation requires a prepared pattern')
    return sql<boolean>`case when ${expression} ~ ${CIPHERTEXT_ENVELOPE_PATTERN} then false else ${expression} not ilike ${value} end`
  }
  const { context, pattern } = value
  if (context.mixedValues) {
    return sql<boolean>`case when ${expression} ~ ${CIPHERTEXT_ENVELOPE_PATTERN}
      then ${buildTokenExclusion(expression, pattern, context)}
      else ${expression} not ilike ${pattern} end`
  }
  if (isPlaintext(context)) {
    return sql<boolean>`case when ${expression} ~ ${CIPHERTEXT_ENVELOPE_PATTERN} then false else ${expression} not ilike ${pattern} end`
  }
  return buildTokenExclusion(expression, pattern, context)
}

export function buildNotIlikeJsonPredicate(expression: RawBuilder<unknown>, value: unknown): RawBuilder<boolean> {
  const values = sql`case when jsonb_typeof(${expression}) = 'array' then ${expression} else jsonb_build_array(${expression}) end`
  const element = sql.ref('negated_value.value')
  const text = sql`${element} #>> '{}'`
  return sql<boolean>`exists (
      select 1 from jsonb_array_elements(${values}) as negated_value(value)
      where jsonb_typeof(${element}) in ('string', 'number', 'boolean')
    ) and not exists (
      select 1 from jsonb_array_elements(${values}) as negated_value(value)
      where jsonb_typeof(${element}) not in ('string', 'number', 'boolean', 'null')
        or not (${buildNotIlikePredicate(text, value)})
    )`
}

export function bindNotIlikeValueSource(
  value: unknown,
  source: Pick<NegatedTextContext, 'entity' | 'field' | 'recordIdColumn' | 'organizationIdColumn' | 'recordIdIsUuid'>,
): unknown {
  return isPrepared(value) ? { ...value, context: { ...value.context, ...source } } satisfies PreparedNegatedText : value
}
