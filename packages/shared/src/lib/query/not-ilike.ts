import { sql, type RawBuilder } from 'kysely'
import { tokenizeQueryForField } from '../search/tokenize'
import { isLongTextSearchField, resolveEntitySearchFieldPolicy } from '../search/fieldPolicy'
import { hashSearchTokenCandidates, type SearchTokenKeyMaterial } from '../search/tokenKey'
import type { SearchTokenStorageMode } from '../search/storageMode'
import type { SearchConfig } from '../search/config'
import { fieldNameCandidates } from './encrypted-sort'
import type { NormalizedFilter } from './join-utils'

const NEGATED_TEXT_CONTEXT = Symbol('negatedTextContext')
const CIPHERTEXT_ENVELOPE_PATTERN = '^[A-Za-z0-9+/=]{16}:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]{24}:v1$'
const UUID_TEXT_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
const AGGREGATE_SEARCH_FIELD = 'search_text'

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
    if (!context.mixedValues && !isPlaintext(context) && (
      !context.searchEnabled
      || !tokenizeQueryForField(filter.value, context.searchConfig, { isLongText: isLongTextNegatedField(context) }).tokens.length
    )) {
      throw new TypeError('[internal] QueryEngine: encrypted text negation requires an indexable search term and search tokens')
    }
    filter.value = { [NEGATED_TEXT_CONTEXT]: true, pattern: filter.value, context } satisfies PreparedNegatedText
  }
}

function isPrepared(value: unknown): value is PreparedNegatedText {
  return !!value && typeof value === 'object'
    && (value as Record<symbol, unknown>)[NEGATED_TEXT_CONTEXT] === true
}

function buildCompactWordSlotHaving(hashesByWord: readonly (readonly string[])[], isMultiKey: boolean): RawBuilder<boolean> {
  if (!isMultiKey) {
    return sql<boolean>`count(distinct token_hash) >= ${hashesByWord.length}`
  }
  const whenClauses = hashesByWord.map((wordHashes, idx) =>
    sql`when token_hash = any(${sql.val(Array.from(wordHashes))}::bigint[]) then ${idx}`,
  )
  return sql<boolean>`count(distinct (case ${sql.join(whenClauses, sql` `)} end)) >= ${hashesByWord.length}`
}

function isSingleOrganization(context: NegatedTextContext): boolean {
  const { organizationIdColumn, organizationScope } = context
  return organizationIdColumn === null
    || (!!organizationScope && organizationScope.ids.length + (organizationScope.includeNull ? 1 : 0) === 1)
}

function buildUncorrelatedExclusion(
  context: NegatedTextContext,
  columns: { recordId: RawBuilder<unknown>; entityId: RawBuilder<unknown> },
  filters: RawBuilder<boolean>,
  having: RawBuilder<boolean> | null,
): RawBuilder<boolean> {
  const { organizationIdColumn } = context
  const groupBy = (grouping: RawBuilder<unknown>) => having ? sql`group by ${grouping} having ${having}` : sql``
  return isSingleOrganization(context)
    ? sql<boolean>`not (${columns.recordId} in (
        select ${columns.entityId} from search_tokens
        where ${filters}
        ${groupBy(sql`entity_id`)}
      ))`
    : sql<boolean>`not ((${columns.recordId} || '|' || coalesce(${sql.ref(organizationIdColumn!)}::text, '')) in (
        select ${columns.entityId} || '|' || coalesce(organization_id::text, '') from search_tokens
        where ${filters}
        ${groupBy(sql`entity_id, organization_id`)}
      ))`
}

function buildTokenExclusion(expression: RawBuilder<unknown>, pattern: string, context: NegatedTextContext): RawBuilder<boolean> {
  if (!context.searchEnabled) return sql<boolean>`false`
  const { tokens, hashes } = tokenizeQueryForField(pattern, context.searchConfig, { isLongText: isLongTextNegatedField(context) })
  if (!tokens.length) return sql<boolean>`false`
  const tenantPredicate = context.tenantId === null
    ? sql<boolean>`tenant_id is null`
    : sql<boolean>`tenant_id = ${context.tenantId}`
  const orgMatchPredicate = context.organizationIdColumn
    ? sql<boolean>`organization_id is not distinct from ${sql.ref(context.organizationIdColumn)}`
    : sql<boolean>`organization_id is null`
  const organizationScope = context.organizationScope
  const organization = !organizationScope
    ? sql<boolean>`true`
    : organizationScope.ids.length
      ? organizationScope.includeNull
        ? sql<boolean>`(organization_id in (${sql.join(organizationScope.ids)}) or organization_id is null)`
        : sql<boolean>`organization_id in (${sql.join(organizationScope.ids)})`
      : organizationScope.includeNull ? sql<boolean>`organization_id is null` : sql<boolean>`false`

  const nullOrgOnly = context.organizationIdColumn === null ? sql`and organization_id is null` : sql``

  if (context.storageMode === 'compact_v2') {
    const entityTypeId = context.entityTypeIds?.get(context.entity)
    if (entityTypeId === undefined) return sql<boolean>`false`
    const isAggregateField = context.field === AGGREGATE_SEARCH_FIELD
    const fieldId = isAggregateField ? null : context.fieldIds?.get(context.field)
    if (!isAggregateField && fieldId === undefined) return sql<boolean>`false`
    const readKeys = context.readKeys ?? []
    if (!readKeys.length) return sql<boolean>`false`
    const { allHashes, hashesByWord } = hashSearchTokenCandidates(tokens, readKeys)
    if (!allHashes.length) return sql<boolean>`false`

    const fieldPredicate = fieldId !== null
      ? sql<boolean>`and field = ${fieldId}`
      : sql``
    const recordIdRef = sql.ref(context.recordIdColumn)
    const entityIdMatch = context.recordIdIsUuid
      ? sql<boolean>`entity_id = ${recordIdRef}`
      : sql<boolean>`entity_id = (case when ${recordIdRef}::text ~ ${UUID_TEXT_PATTERN} then ${recordIdRef}::text::uuid else null::uuid end)`
    const scope = sql<boolean>`entity_type = ${entityTypeId}
      and ${entityIdMatch}
      ${fieldPredicate}
      and ${tenantPredicate}
      and ${orgMatchPredicate}`
    const matchFilters = sql<boolean>`entity_type = ${entityTypeId}
      ${fieldPredicate}
      and ${tenantPredicate}
      ${nullOrgOnly}
      and entity_id is not null
      and ${organization}
      and token_hash = any(${sql.val(allHashes)}::bigint[])`
    const exclusion = buildUncorrelatedExclusion(
      context,
      context.recordIdIsUuid && isSingleOrganization(context)
        ? { recordId: sql.ref(context.recordIdColumn), entityId: sql`entity_id` }
        : { recordId: sql`lower(${sql.ref(context.recordIdColumn)}::text)`, entityId: sql`entity_id::text` },
      matchFilters,
      tokens.length === 1 ? null : buildCompactWordSlotHaving(hashesByWord, readKeys.length > 1),
    )

    return sql<boolean>`${expression} is not null
      and ${sql.ref(context.recordIdColumn)} is not null
      and exists (select 1 from search_tokens where ${scope} and ${organization})
      and ${exclusion}`
  }

  const legacyFieldPredicate = context.field === AGGREGATE_SEARCH_FIELD
    ? sql``
    : sql<boolean>`and field = ${context.field}`
  const scope = sql<boolean>`entity_type = ${context.entity}
    and entity_id = ${sql.ref(context.recordIdColumn)}::text
    ${legacyFieldPredicate}
    and ${tenantPredicate}
    and ${orgMatchPredicate}`
  const matchFilters = sql<boolean>`entity_type = ${context.entity}
    ${legacyFieldPredicate}
    and ${tenantPredicate}
    ${nullOrgOnly}
    and entity_id is not null
    and ${organization}
    and token_hash in (${sql.join(hashes)})`
  const exclusion = buildUncorrelatedExclusion(
    context,
    { recordId: sql`${sql.ref(context.recordIdColumn)}::text`, entityId: sql`entity_id` },
    matchFilters,
    sql<boolean>`count(distinct token_hash) >= ${hashes.length}`,
  )
  return sql<boolean>`${expression} is not null
    and ${sql.ref(context.recordIdColumn)} is not null
    and exists (select 1 from search_tokens where ${scope} and ${organization})
    and ${exclusion}`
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
