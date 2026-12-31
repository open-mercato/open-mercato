import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager as CoreEntityManager } from '@mikro-orm/core'
import type { EntityManager as PgEntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveDealsOrganizationIds } from '../../../lib/dealsOrganizationScope'
import { resolveOptionalBaseCurrencyCode } from '../../../lib/optionalBaseCurrency'
import type { ExchangeRateService, RateResult } from '@open-mercato/core/modules/currencies/services/exchangeRateService'
import { convertSumsToBase } from '../../../lib/dealsMetrics'
import { fetchDealIdsMatchingListFilters } from '../../../lib/dealFilterIds'
import { compareDecimals, decimalToNumber, decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { parseBooleanFromUnknown } from '@open-mercato/shared/lib/boolean'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  buildCollectionTags,
  debugCrudCache,
  isCrudCacheEnabled,
  resolveCrudCache,
} from '@open-mercato/shared/lib/crud/cache'
import { buildQueryParams, readQueryParamList, toQueryValueList } from '@open-mercato/shared/lib/crud/query-params'
import { runScopedIdReadBatch, type ScopedIdRead } from '@open-mercato/shared/lib/query/scoped-id-read-batch'
import { isIdsParamProvided, parseIdsParam } from '@open-mercato/shared/lib/crud/ids'
import { deserializeAdvancedFilter, deserializeTree, flatToTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { compileTreeToWhere } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { DealStatusVocabulary } from '../../../lib/dealStatus'
import { buildDealStatusSqlFilter } from '../../../lib/dealStatusFilters'
import { resolveDealStatusVocabulary } from '../../../lib/dealStatusVocabulary'
import { buildDealTimingSql } from '../../../lib/stuckDeals'
import { prepareDealListFieldPolicy } from '../../../lib/dealListFieldPolicy'
import {
  buildEffectiveDealListRequest,
  compileAccessTermsPositional,
  resolveDealBoardBeforeInterceptors,
} from '../../../lib/dealBoardInterceptors'
import { DEAL_TYPE_FILTER_MAX_VALUES, DEAL_TYPE_MAX_LENGTH, parseDealTypeFilterValues } from '../../../lib/dealTypeConstants'
import { createRequestSearchTokenLookup, findMatchingEntityIdsBySearchTokensAcrossSources } from '../../utils'
import { buildDealListFilters, dealListQuerySchema } from '../route'
import { E } from '#generated/entities.ids.generated'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  compileRowAccessPredicatePositional,
  resolveRouteRecordReadGuard,
  type PositionalSqlFragment,
  type RecordReadGuard,
} from '@open-mercato/shared/lib/access/route'
import {
  ACCESS_FIELD_QUERY_DENIED_CODE,
  isAccessFieldQueryDeniedError,
  resolveAccessFieldQueryDeniedCode,
} from '@open-mercato/shared/lib/access/errors'
import { fieldHookAppliesTo, type RowAccessTerm } from '@open-mercato/shared/lib/access/types'

const logger = createLogger('customers')
const DEALS_AGGREGATE_CACHE_RESOURCE = 'customers.deal'
const DEALS_AGGREGATE_CACHE_TTL_MS = 30_000

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.deals.view'] },
}

const optionalBooleanParam = z.preprocess((value) => parseBooleanFromUnknown(value) ?? value, z.boolean()).optional()

const querySchema = z.object({
  pipelineId: z.string().uuid().optional(),
  search: z.string().optional(),
  status: z.array(z.string().max(50)).max(20).optional(),
  dealType: z.array(z.string().max(DEAL_TYPE_MAX_LENGTH)).max(DEAL_TYPE_FILTER_MAX_VALUES).optional()
    .describe('Repeat for multiple exact deal types. Commas are part of the type.'),
  dealTypeEmpty: optionalBooleanParam.describe('True selects untyped deals. False selects typed deals.'),
  ownerUserId: z.array(z.string().uuid()).optional(),
  personId: z.array(z.string().uuid()).optional(),
  companyId: z.array(z.string().uuid()).optional(),
  isStuck: optionalBooleanParam,
  isOverdue: optionalBooleanParam,
  needsAttention: dealListQuerySchema.shape.needsAttention,
  expectedCloseAtFrom: z.string().optional(),
  expectedCloseAtTo: z.string().optional(),
  closedAtFrom: dealListQuerySchema.shape.closedAtFrom,
  closedAtTo: dealListQuerySchema.shape.closedAtTo,
})

type AggregateQuery = z.infer<typeof querySchema>

function normalizeStringSet(values: string[] | undefined): string[] {
  return Array.from(new Set((values ?? []).map((value) => value.trim())))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

function buildDealsAggregateCacheKey(params: {
  tenantId: string
  currencyScopeOrganizationId: string | null
  organizationIds: string[]
  query: AggregateQuery
  vocabulary: DealStatusVocabulary
}): string {
  const signature = {
    tenantId: params.tenantId,
    vocabulary: params.vocabulary,
    currencyScopeOrganizationId: params.currencyScopeOrganizationId,
    organizationIds: normalizeStringSet(params.organizationIds),
    pipelineId: params.query.pipelineId ?? null,
    status: normalizeStringSet(params.query.status),
    dealType: normalizeStringSet(params.query.dealType),
    dealTypeEmpty: params.query.dealTypeEmpty ?? null,
    ownerUserId: normalizeStringSet(params.query.ownerUserId),
    personId: normalizeStringSet(params.query.personId),
    companyId: normalizeStringSet(params.query.companyId),
    expectedCloseAtFrom: params.query.expectedCloseAtFrom ?? null,
    expectedCloseAtTo: params.query.expectedCloseAtTo ?? null,
    closedAtFrom: params.query.closedAtFrom ?? null,
    closedAtTo: params.query.closedAtTo ?? null,
    isOverdue: params.query.isOverdue === true,
  }
  const digest = createHash('sha256').update(JSON.stringify(signature)).digest('hex')
  return `customers:deal:aggregate:v1:${digest}`
}

function isDealsAggregateCacheEligible(searchParams: URLSearchParams): boolean {
  return !searchParams.has('search') && !searchParams.has('isStuck')
}

function isEffectiveQueryCacheEligible(query: AggregateQuery): boolean {
  return query.search === undefined && query.isStuck === undefined && query.needsAttention !== true
}

function parseOptionalStringListParam(raw: unknown): { ok: true; values: string[] | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, values: undefined }
  if (typeof raw !== 'string' && !(Array.isArray(raw) && raw.every((entry) => typeof entry === 'string'))) {
    return { ok: false }
  }
  const values = toQueryValueList(raw)
  return { ok: true, values: values.length > 0 ? values : undefined }
}

const exactScopeParamSchema = z.string().uuid().optional()

function statusFitsLegacySchema(status: string[] | undefined): boolean {
  if (!status) return true
  return status.length <= 20 && status.every((value) => value.length <= 50)
}

function hasListOnlyQueryParams(rawQuery: Record<string, unknown>, status: string[] | undefined): boolean {
  if (rawQuery.valueCurrency !== undefined) return true
  if (rawQuery.hasExpectedCloseAt !== undefined) return true
  if (rawQuery.pipelineStage !== undefined) return true
  if (rawQuery.id !== undefined) return true
  if (isIdsParamProvided(rawQuery.ids)) return true
  if (rawQuery.personEntityId !== undefined) return true
  if (rawQuery.companyEntityId !== undefined) return true
  if (rawQuery.exactOrganizationId !== undefined) return true
  if (rawQuery.exactTenantId !== undefined) return true
  if (Array.isArray(rawQuery.pipelineId)) return true
  if (rawQuery.pipelineStageId !== undefined) return true
  if (!statusFitsLegacySchema(status)) return true
  return false
}

type ParsedEffectiveQuery =
  | { ok: true; query: AggregateQuery; dealTypeTokens: string[]; treeParams: Array<[string, unknown]>; useListFilters: boolean; rawQuery: Record<string, unknown> }
  | { ok: false; status: 400; errorKey: string; errorFallback?: string }

function parseEffectiveAggregateQuery(rawQuery: Record<string, unknown>): ParsedEffectiveQuery {
  let dealTypeTokens: string[] = []
  if (rawQuery.dealType !== undefined) {
    const parsedTypes = parseDealTypeFilterValues(rawQuery.dealType)
    if (!parsedTypes.ok) {
      return { ok: false, status: 400, errorKey: 'customers.deals.filters.invalidDealType' }
    }
    dealTypeTokens = parsedTypes.tokens
  }

  const parsedStatus = parseOptionalStringListParam(rawQuery.status)
  const parsedOwnerIds = parseOptionalStringListParam(rawQuery.ownerUserId)
  const parsedPersonIds = parseOptionalStringListParam(rawQuery.personId)
  const parsedCompanyIds = parseOptionalStringListParam(rawQuery.companyId)
  if (!parsedStatus.ok || !parsedOwnerIds.ok || !parsedPersonIds.ok || !parsedCompanyIds.ok) {
    return { ok: false, status: 400, errorKey: 'customers.errors.invalid_query', errorFallback: 'Invalid query parameters' }
  }
  const rawStatus = parsedStatus.values
  const treeParams = Object.entries(rawQuery).filter(([key]) => key.startsWith('filter['))
  const listOnly = hasListOnlyQueryParams(rawQuery, rawStatus)
  const needsListPath = hasEffectiveAdvancedFilter(treeParams) || listOnly

  const candidatePipelineId = Array.isArray(rawQuery.pipelineId) ? undefined : rawQuery.pipelineId
  const parsed = querySchema.safeParse({
    pipelineId: candidatePipelineId ?? undefined,
    search: rawQuery.search ?? undefined,
    status: statusFitsLegacySchema(rawStatus) ? rawStatus : undefined,
    dealType: dealTypeTokens.length ? dealTypeTokens : undefined,
    dealTypeEmpty: rawQuery.dealTypeEmpty,
    ownerUserId: parsedOwnerIds.values,
    personId: parsedPersonIds.values,
    companyId: parsedCompanyIds.values,
    isStuck: rawQuery.isStuck,
    isOverdue: rawQuery.isOverdue,
    needsAttention: rawQuery.needsAttention,
    expectedCloseAtFrom: rawQuery.expectedCloseAtFrom ?? undefined,
    expectedCloseAtTo: rawQuery.expectedCloseAtTo ?? undefined,
    closedAtFrom: rawQuery.closedAtFrom ?? undefined,
    closedAtTo: rawQuery.closedAtTo ?? undefined,
  })
  if (!parsed.success) {
    return { ok: false, status: 400, errorKey: 'customers.errors.invalid_query', errorFallback: 'Invalid query parameters' }
  }
  if (parsed.data.dealTypeEmpty === true && dealTypeTokens.length > 0) {
    return { ok: false, status: 400, errorKey: 'customers.deals.filters.dealTypeEmptyWithTokens' }
  }
  const useListFilters = needsListPath || parsed.data.needsAttention === true
  return {
    ok: true,
    query: parsed.data,
    dealTypeTokens,
    treeParams,
    useListFilters,
    rawQuery,
  }
}

function buildBaseListQueryInput(params: URLSearchParams, parsed: AggregateQuery, dealTypeTokens: string[]): Record<string, unknown> {
  const rawParams: Record<string, unknown> = { ...buildQueryParams(params) }
  if (dealTypeTokens.length === 0) {
    delete rawParams.dealType
  } else {
    rawParams.dealType = dealTypeTokens.length === 1 ? dealTypeTokens[0] : dealTypeTokens
  }
  if (parsed.dealTypeEmpty !== undefined) rawParams.dealTypeEmpty = parsed.dealTypeEmpty
  if (parsed.isStuck !== undefined) rawParams.isStuck = parsed.isStuck
  if (parsed.isOverdue !== undefined) rawParams.isOverdue = parsed.isOverdue
  if (parsed.needsAttention !== undefined) rawParams.needsAttention = parsed.needsAttention
  rawParams.page = 1
  rawParams.pageSize = 50
  return rawParams
}

async function resolveListFilterClause(args: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  em: CoreEntityManager
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
  effectiveTenantId: string
  scope: Awaited<ReturnType<typeof resolveOrganizationScopeForRequest>>
  orgFilterIds: string[]
  request: Request
  effectiveQuery: ParsedEffectiveQuery & { ok: true }
  useSyntheticRequest: boolean
  readScopedIds?: ScopedIdRead
  searchDeals?: typeof findMatchingEntityIdsBySearchTokensAcrossSources
}): Promise<{ ok: true; sql: string; values: Array<string | number | boolean | null> } | { ok: false; response: NextResponse }> {
  const rawListQuery = args.effectiveQuery.rawQuery
  const exactOrgParsed = exactScopeParamSchema.safeParse(rawListQuery.exactOrganizationId)
  const exactTenantParsed = exactScopeParamSchema.safeParse(rawListQuery.exactTenantId)
  if (!exactOrgParsed.success || !exactTenantParsed.success) {
    const { translate } = await resolveTranslations()
    return { ok: false, response: NextResponse.json({ error: translate('customers.errors.invalid_query', 'Invalid query parameters') }, { status: 400 }) }
  }

  const parsedIds = isIdsParamProvided(rawListQuery.ids) ? parseIdsParam(rawListQuery.ids) : null
  if (parsedIds !== null && parsedIds.length === 0) {
    return { ok: true, sql: 'FALSE', values: [] }
  }

  const listQueryInput = args.useSyntheticRequest
    ? { ...rawListQuery, page: 1, pageSize: 50 }
    : {
        ...Object.fromEntries(args.effectiveQuery.treeParams),
        ...args.effectiveQuery.query,
        search: args.effectiveQuery.query.search?.trim() || undefined,
      }
  const queryParsed = dealListQuerySchema.safeParse(listQueryInput)
  if (!queryParsed.success) {
    const { translate } = await resolveTranslations()
    return { ok: false, response: NextResponse.json({ error: translate('customers.errors.invalid_query', 'Invalid query parameters') }, { status: 400 }) }
  }
  const query = queryParsed.data
  if (typeof query.search === 'string') {
    query.search = query.search.trim() || undefined
  }

  const ctx: CrudCtx = {
    container: args.container,
    auth: { ...args.auth, tenantId: args.effectiveTenantId, orgId: args.scope.selectedId },
    organizationScope: args.scope,
    selectedOrganizationId: args.scope.selectedId,
    organizationIds: args.orgFilterIds,
    request: args.useSyntheticRequest ? buildEffectiveDealListRequest(args.request, rawListQuery) : args.request,
  }
  try {
    ctx.listFieldPolicy = await prepareDealListFieldPolicy(query, ctx, args.em)
    const filters = {
      ...await buildDealListFilters(query, ctx, undefined, args.readScopedIds, args.searchDeals),
      ...(exactOrgParsed.data ? { organization_id: { $eq: exactOrgParsed.data } } : {}),
      ...(exactTenantParsed.data ? { tenant_id: { $eq: exactTenantParsed.data } } : {}),
    }
    const matchingIds = await fetchDealIdsMatchingListFilters(ctx, filters, args.readScopedIds)
    const finalIds = parsedIds === null
      ? matchingIds
      : (() => {
          const allowed = new Set(parsedIds)
          return matchingIds.filter((id) => allowed.has(id.toLowerCase()))
        })()
    if (finalIds.length === 0 && parsedIds !== null) {
      return { ok: true, sql: 'FALSE', values: [] }
    }
    return {
      ok: true,
      sql: 'customer_deals.id = ANY(?::uuid[])',
      values: [`{${finalIds.join(',')}}`],
    }
  } catch (err) {
    if (isCrudHttpError(err)) {
      return { ok: false, response: NextResponse.json(err.body, { status: err.status }) }
    }
    throw err
  }
}

async function buildLegacyFilterClauses(args: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
  scope: Awaited<ReturnType<typeof resolveOrganizationScopeForRequest>>
  orgFilterIds: string[]
  request: Request
  query: AggregateQuery
  dealTypeTokens: string[]
  vocabulary: DealStatusVocabulary
  where: string[]
  values: Array<string | number | boolean | null>
  readScopedIds?: ScopedIdRead
  searchDeals?: typeof findMatchingEntityIdsBySearchTokensAcrossSources
}): Promise<void> {
  const { query, dealTypeTokens, vocabulary, where, values } = args
  if (query.pipelineId) {
    where.push('pipeline_id = ?')
    values.push(query.pipelineId)
  }
  const search = query.search?.trim()
  if (search) {
    const searchCtx: CrudCtx = {
      container: args.container,
      auth: args.auth,
      organizationScope: args.scope,
      selectedOrganizationId: args.orgFilterIds[0],
      organizationIds: args.orgFilterIds,
      request: args.request,
    }
    const matchingIds = await (args.searchDeals ?? findMatchingEntityIdsBySearchTokensAcrossSources)({
      ctx: searchCtx,
      query: search,
      ...(args.readScopedIds ? { readScopedIds: args.readScopedIds } : {}),
      sources: [
        {
          entityType: E.customers.customer_deal,
          fields: [
            'title',
            'description',
            'status',
            'pipeline_stage',
            'source',
            'value_amount',
            'value_currency',
            'cf:competitive_risk',
            'cf:implementation_complexity',
          ],
        },
      ],
    })
    if (matchingIds !== null && matchingIds.length > 0) {
      restrictToIds(where, values, matchingIds)
    } else if (isTenantDataEncryptionEnabled()) {
      // `customers:customer_deal.title` and `.description` are declared in
      // `encryption.ts` as encrypted columns. A raw `ILIKE` over the ciphertext would
      // silently match nothing on encrypted tenants and produce misleading lane totals,
      // so we collapse the result to zero rows instead — consistent with the list
      // endpoint's behavior when the token index has nothing to offer.
      restrictToIds(where, values, [])
    } else {
      const searchPattern = `%${escapeLikePattern(search)}%`
      where.push("(title ILIKE ? ESCAPE '\\' OR description ILIKE ? ESCAPE '\\')")
      values.push(searchPattern, searchPattern)
    }
  }
  if (query.status && query.status.length) {
    const statusFilter = buildDealStatusSqlFilter(query.status, vocabulary)
    where.push(statusFilter.clause)
    values.push(...statusFilter.params)
  }
  if (dealTypeTokens.length > 0) {
    const placeholders = dealTypeTokens.map(() => '?').join(',')
    where.push(`deal_type IN (${placeholders})`)
    values.push(...dealTypeTokens)
  } else if (query.dealTypeEmpty !== undefined) {
    where.push(query.dealTypeEmpty ? 'deal_type IS NULL' : 'deal_type IS NOT NULL')
  }
  if (query.ownerUserId && query.ownerUserId.length) {
    const placeholders = query.ownerUserId.map(() => '?').join(',')
    where.push(`owner_user_id IN (${placeholders})`)
    values.push(...query.ownerUserId)
  }
  if (query.expectedCloseAtFrom) {
    where.push('expected_close_at >= ?')
    values.push(query.expectedCloseAtFrom)
  }
  if (query.expectedCloseAtTo) {
    where.push('expected_close_at <= ?')
    values.push(query.expectedCloseAtTo)
  }
  if (query.closedAtFrom) {
    where.push('closed_at >= ?')
    values.push(query.closedAtFrom)
  }
  if (query.closedAtTo) {
    where.push('closed_at <= ?')
    values.push(query.closedAtTo)
  }
  if (query.isOverdue) {
    // Mirror the list route's precedence: the caller-supplied status filter wins, and
    // status='open' is injected only when none was provided.
    const hasCallerStatus = !!query.status?.length
    if (hasCallerStatus) {
      where.push('expected_close_at < CURRENT_DATE')
    } else {
      where.push("expected_close_at < CURRENT_DATE AND status = 'open'")
    }
  }
  if (query.personId && query.personId.length) {
    const placeholders = query.personId.map(() => '?').join(',')
    where.push(`EXISTS (SELECT 1 FROM customer_deal_people dp WHERE dp.deal_id = customer_deals.id AND dp.person_entity_id IN (${placeholders}))`)
    values.push(...query.personId)
  }
  if (query.companyId && query.companyId.length) {
    const placeholders = query.companyId.map(() => '?').join(',')
    where.push(`EXISTS (SELECT 1 FROM customer_deal_companies dc WHERE dc.deal_id = customer_deals.id AND dc.company_entity_id IN (${placeholders}))`)
    values.push(...query.companyId)
  }
}

type StageBreakdownByCurrency = {
  currency: string
  total: number
  totalExact: string
  count: number
}

type StageAggregate = {
  stageId: string
  count: number
  openCount: number
  totalInBaseCurrency: number
  totalInBaseCurrencyExact: string
  byCurrency: StageBreakdownByCurrency[]
  /**
   * `true` when every currency present in `byCurrency` was either the base currency or
   * had a usable exchange rate at request time. `false` when at least one currency in
   * `byCurrency` could not be resolved to base — the lane header should surface a
   * "partial" indicator in that case so the converted total isn't read as authoritative.
   */
  convertedAll: boolean
  /**
   * Currencies present in `byCurrency` that had NO exchange rate to the base currency.
   * Empty when conversion was complete or there is no base currency configured. The
   * client uses this to disclose which slice of the value is excluded from `totalInBaseCurrency`.
   */
  missingRateCurrencies: string[]
}

type AggregateResponse = {
  baseCurrencyCode: string | null
  perStage: StageAggregate[]
}

const stageBreakdownByCurrencySchema = z.object({
  currency: z.string(),
  total: z.number(),
  totalExact: z.string().describe('Exact decimal string of `total`.'),
  count: z.number(),
})

const stageAggregateSchema = z.object({
  stageId: z.string(),
  count: z.number(),
  openCount: z.number(),
  totalInBaseCurrency: z.number(),
  totalInBaseCurrencyExact: z.string().describe('Exact, unrounded decimal string of the converted total; `totalInBaseCurrency` is rounded to whole units.'),
  byCurrency: z.array(stageBreakdownByCurrencySchema),
  convertedAll: z.boolean(),
  missingRateCurrencies: z.array(z.string()),
})

const aggregateResponseSchema = z.object({
  baseCurrencyCode: z.string().nullable(),
  perStage: z.array(stageAggregateSchema),
})

const aggregateErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Deals aggregate per pipeline stage',
  methods: {
    GET: {
      summary: 'Per-stage counts and currency totals for kanban lane headers',
      description:
        'Returns per-stage counts and totals for deals, with values converted to the tenant base currency where rates are available. Supports the deals list advanced filter query parameters (filter[...]) and needsAttention. Also applies route-scope before interceptors registered for GET /api/customers/deals (evaluated per stage when pipelineId is provided) so lane totals match the deals board.',
      query: querySchema,
      responses: [
        { status: 200, description: 'Per-stage aggregate payload', schema: aggregateResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: aggregateErrorSchema },
        { status: 401, description: 'Unauthorized', schema: aggregateErrorSchema },
        { status: 403, description: 'Aggregated deal fields are not readable for the caller', schema: aggregateErrorSchema },
      ],
    },
  },
}

const LEGACY_SEARCH_FIELDS = [
  'title',
  'description',
  'status',
  'pipeline_stage',
  'source',
  'value_amount',
  'value_currency',
  'cf:competitive_risk',
  'cf:implementation_complexity',
] as const

async function validateAggregateDealFields(
  recordAccess: RecordReadGuard,
  query: AggregateQuery,
  dealTypeTokens: readonly string[] = [],
): Promise<string | null> {
  const fieldHook = recordAccess.access.fieldHook
  if (!recordAccess.isActive || !fieldHook || !fieldHookAppliesTo(fieldHook, E.customers.customer_deal)) return null
  if (!recordAccess.subject) return ACCESS_FIELD_QUERY_DENIED_CODE
  const filterFields: string[] = []
  const filtersByAttention = query.needsAttention === true
  if (query.pipelineId) filterFields.push('pipeline_id')
  if (query.status?.length || query.isOverdue === true || filtersByAttention) filterFields.push('status')
  if (dealTypeTokens.length > 0 || query.dealTypeEmpty !== undefined) filterFields.push('deal_type')
  if (query.ownerUserId?.length) filterFields.push('owner_user_id')
  if (query.expectedCloseAtFrom || query.expectedCloseAtTo || query.isOverdue === true || filtersByAttention) filterFields.push('expected_close_at')
  if (query.closedAtFrom || query.closedAtTo) filterFields.push('closed_at')
  if (query.isStuck === true || filtersByAttention) filterFields.push('created_at')
  try {
    await fieldHook.validateQuery(E.customers.customer_deal, recordAccess.subject, {
      filter: filterFields,
      sort: [],
      group: ['pipeline_stage_id', 'value_currency'],
      aggregate: ['value_amount', 'status'],
      search: query.search?.trim() ? [...LEGACY_SEARCH_FIELDS] : [],
    })
    return null
  } catch (err) {
    if (isAccessFieldQueryDeniedError(err)) return resolveAccessFieldQueryDeniedCode(err)
    throw err
  }
}

function readArrayParam(searchParams: URLSearchParams, key: string): string[] | null {
  const values = readQueryParamList(searchParams, key)
  return values.length ? values : null
}

function hasEffectiveAdvancedFilter(treeParams: Array<[string, unknown]>): boolean {
  if (treeParams.length === 0) return false
  const filterQuery = Object.fromEntries(treeParams)
  const tree = deserializeTree(filterQuery)
  if (tree) return compileTreeToWhere(tree) !== null
  const flat = deserializeAdvancedFilter(filterQuery)
  if (!flat) return false
  return compileTreeToWhere(flatToTree(flat)) !== null
}

function restrictToIds(where: string[], values: Array<string | number | boolean | null>, ids: string[]) {
  if (ids.length === 0) {
    where.push('customer_deals.id = ?')
    values.push('00000000-0000-0000-0000-000000000000')
    return
  }
  const placeholders = ids.map(() => '?').join(',')
  where.push(`customer_deals.id IN (${placeholders})`)
  values.push(...ids)
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(req.url)
  const params = url.searchParams
  const dealTypes = parseDealTypeFilterValues(params.getAll('dealType'))
  if (!dealTypes.ok) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('customers.deals.filters.invalidDealType') }, { status: 400 })
  }
  const emptyFlags = params.getAll('dealTypeEmpty')
  const parsed = querySchema.safeParse({
    pipelineId: params.get('pipelineId') ?? undefined,
    search: params.get('search') ?? undefined,
    status: readArrayParam(params, 'status') ?? undefined,
    dealType: dealTypes.tokens.length ? dealTypes.tokens : undefined,
    dealTypeEmpty: emptyFlags.length > 1 ? emptyFlags : emptyFlags[0],
    ownerUserId: readArrayParam(params, 'ownerUserId') ?? undefined,
    personId: readArrayParam(params, 'personId') ?? undefined,
    companyId: readArrayParam(params, 'companyId') ?? undefined,
    isStuck: params.get('isStuck') ?? undefined,
    isOverdue: params.get('isOverdue') ?? undefined,
    needsAttention: params.get('needsAttention') ?? undefined,
    expectedCloseAtFrom: params.get('expectedCloseAtFrom') ?? undefined,
    expectedCloseAtTo: params.get('expectedCloseAtTo') ?? undefined,
    closedAtFrom: params.get('closedAtFrom') ?? undefined,
    closedAtTo: params.get('closedAtTo') ?? undefined,
  })
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('customers.errors.invalid_query', 'Invalid query parameters') }, { status: 400 })
  }
  if (parsed.data.dealTypeEmpty === true && dealTypes.tokens.length > 0) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('customers.deals.filters.dealTypeEmptyWithTokens') }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = container.resolve<CoreEntityManager>('em')

  // Resolve organization scope from the request so multi-org operators can aggregate
  // deals for any org their RBAC scope permits (matching the deal detail route at
  // [id]/route.ts:360). Falls back to `auth.orgId` when no scope cookie is set or
  // when rbacService cannot be resolved (e.g. in unit tests with a minimal container).
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const effectiveTenantId = scope.tenantId ?? auth.tenantId
  if (!effectiveTenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const { vocabulary } = await resolveDealStatusVocabulary(container, effectiveTenantId)
  const orgFilterIds = await resolveDealsOrganizationIds({ em, scope, auth, tenantId: effectiveTenantId })
  const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
  const fieldDeniedCode = await validateAggregateDealFields(recordAccess, parsed.data, dealTypes.tokens)
  if (fieldDeniedCode) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('api.errors.fieldQueryDenied', 'You are not allowed to filter, sort or search by this field'), code: fieldDeniedCode },
      { status: 403 },
    )
  }
  const accessPredicate = await recordAccess.rowPredicate(E.customers.customer_deal, 'customer_deals')
  const accessFragment: PositionalSqlFragment | null = accessPredicate
    ? compileRowAccessPredicatePositional(accessPredicate, (em as unknown as PgEntityManager).getKysely())
    : null
  const treeParams = Object.entries(buildQueryParams(params)).filter(([key]) => key.startsWith('filter['))
  const interceptorResolution = await resolveDealBoardBeforeInterceptors({
    request: req,
    container,
    em,
    auth,
    scope,
    tenantId: effectiveTenantId,
    organizationIds: orgFilterIds,
    pipelineId: parsed.data.pipelineId,
    baseListQuery: buildBaseListQueryInput(params, parsed.data, dealTypes.tokens),
    accessFragment,
  })
  if (interceptorResolution.kind === 'blocked') {
    return NextResponse.json(interceptorResolution.body, { status: interceptorResolution.statusCode })
  }

  let effectiveQuery: AggregateQuery = parsed.data
  let effectiveDealTypeTokens: string[] = dealTypes.tokens
  let effectiveTreeParams: Array<[string, unknown]> = treeParams
  let effectiveRawQuery: Record<string, unknown> = Object.fromEntries(treeParams)
  let useListFilters = hasEffectiveAdvancedFilter(treeParams) || parsed.data.needsAttention === true
  let contributedAccessTerms: RowAccessTerm[] = []
  let interceptorRewroteQuery = false

  if (interceptorResolution.kind === 'uniform') {
    contributedAccessTerms = interceptorResolution.accessTerms
    const parsedEffective = parseEffectiveAggregateQuery(interceptorResolution.query)
    if (!parsedEffective.ok) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { error: translate(parsedEffective.errorKey, parsedEffective.errorFallback) },
        { status: parsedEffective.status },
      )
    }
    effectiveQuery = parsedEffective.query
    effectiveDealTypeTokens = parsedEffective.dealTypeTokens
    effectiveTreeParams = parsedEffective.treeParams
    effectiveRawQuery = parsedEffective.rawQuery
    useListFilters = parsedEffective.useListFilters
    interceptorRewroteQuery = true
    const rewrittenDeniedCode = await validateAggregateDealFields(recordAccess, effectiveQuery, effectiveDealTypeTokens)
    if (rewrittenDeniedCode) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { error: translate('api.errors.fieldQueryDenied', 'You are not allowed to filter, sort or search by this field'), code: rewrittenDeniedCode },
        { status: 403 },
      )
    }
  }

  const isPerStage = interceptorResolution.kind === 'perStage'
  const contributedAccessFragment = contributedAccessTerms.length > 0
    ? compileAccessTermsPositional(em, contributedAccessTerms)
    : null
  const aggregateCache = accessFragment === null
    && contributedAccessFragment === null
    && !isPerStage
    && !useListFilters
    && isDealsAggregateCacheEligible(params)
    && (!interceptorRewroteQuery || isEffectiveQueryCacheEligible(effectiveQuery))
    && isCrudCacheEnabled()
    ? resolveCrudCache(container)
    : null
  const aggregateCacheKey = aggregateCache
    ? buildDealsAggregateCacheKey({
        tenantId: effectiveTenantId,
        currencyScopeOrganizationId: orgFilterIds[0] ?? null,
        organizationIds: orgFilterIds,
        query: effectiveQuery,
        vocabulary,
      })
    : null

  if (aggregateCache && aggregateCacheKey) {
    try {
      const cached = await runWithCacheTenant(
        effectiveTenantId,
        () => aggregateCache.get(aggregateCacheKey),
      )
      const cachedResponse = aggregateResponseSchema.safeParse(cached)
      if (cachedResponse.success) {
        return NextResponse.json(cachedResponse.data)
      }
      if (cached !== null && cached !== undefined) {
        debugCrudCache('get-invalid', {
          resource: DEALS_AGGREGATE_CACHE_RESOURCE,
          key: aggregateCacheKey,
        })
      }
    } catch (err) {
      debugCrudCache('get', {
        resource: DEALS_AGGREGATE_CACHE_RESOURCE,
        key: aggregateCacheKey,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Raw SQL is used here intentionally — the route only projects non-encrypted columns
  // (`pipeline_stage_id`, `value_amount`, `value_currency`, `status`, plus filters). It
  // avoids the per-row decryption cost that would be paid by `findWithDecryption` for an
  // aggregate that never reads `title`/`description`. The search path still relies on
  // the token index above to find matching deals when encrypted columns are involved.
  const baseCurrencyCode = await resolveOptionalBaseCurrencyCode(
    container,
    effectiveTenantId,
    orgFilterIds[0],
  )

  // Build WHERE clause shared between count + sum queries
  const orgPlaceholders = orgFilterIds.map(() => '?').join(',')
  const where: string[] = [
    'customer_deals.tenant_id = ?',
    `customer_deals.organization_id IN (${orgPlaceholders})`,
    'customer_deals.deleted_at IS NULL',
  ]
  const values: Array<string | number | boolean | null> = [effectiveTenantId, ...orgFilterIds]
  if (accessFragment) {
    where.push(`(${accessFragment.sql})`)
    values.push(...accessFragment.parameters)
  }
  if (contributedAccessFragment) {
    where.push(`(${contributedAccessFragment.sql})`)
    values.push(...contributedAccessFragment.parameters)
  }

  if (isPerStage) {
    const searchDeals = createRequestSearchTokenLookup()
    const branches = await runScopedIdReadBatch(interceptorResolution.stages.map((stage) => async (readScopedIds) => {
      const parsedStage = parseEffectiveAggregateQuery(stage.query)
      if (!parsedStage.ok) {
        const { translate } = await resolveTranslations()
        return { response: NextResponse.json(
          { error: translate(parsedStage.errorKey, parsedStage.errorFallback) },
          { status: parsedStage.status },
        ) }
      }
      const stageFieldDeniedCode = await validateAggregateDealFields(recordAccess, parsedStage.query, parsedStage.dealTypeTokens)
      if (stageFieldDeniedCode) {
        const { translate } = await resolveTranslations()
        return { response: NextResponse.json(
          { error: translate('api.errors.fieldQueryDenied', 'You are not allowed to filter, sort or search by this field'), code: stageFieldDeniedCode },
          { status: 403 },
        ) }
      }
      const stageWhere: string[] = []
      const stageValues: typeof values = []
      if (stage.stageId === null) {
        stageWhere.push('customer_deals.pipeline_stage_id IS NULL')
      } else {
        stageWhere.push('customer_deals.pipeline_stage_id = ?')
        stageValues.push(stage.stageId)
      }
      const stageAccessFragment = compileAccessTermsPositional(em, stage.accessTerms)
      if (stageAccessFragment) {
        stageWhere.push(`(${stageAccessFragment.sql})`)
        stageValues.push(...stageAccessFragment.parameters)
      }
      if (parsedStage.useListFilters || parsedStage.query.isStuck === true) {
        const listResult = await resolveListFilterClause({
          container,
          em,
          auth,
          effectiveTenantId,
          scope,
          orgFilterIds,
          request: req,
          effectiveQuery: parsedStage,
          useSyntheticRequest: true,
          readScopedIds,
          searchDeals,
        })
        if (!listResult.ok) return { response: listResult.response }
        stageWhere.push(listResult.sql)
        stageValues.push(...listResult.values)
      } else {
        await buildLegacyFilterClauses({
          container,
          auth,
          scope,
          orgFilterIds,
          request: req,
          query: parsedStage.query,
          dealTypeTokens: parsedStage.dealTypeTokens,
          vocabulary,
          where: stageWhere,
          values: stageValues,
          readScopedIds,
          searchDeals,
        })
      }
      return { clause: `(${stageWhere.join(' AND ')})`, values: stageValues }
    }))
    const stageBranches: string[] = []
    for (const branch of branches) {
      if (branch.response) return branch.response
      stageBranches.push(branch.clause)
      values.push(...branch.values)
    }
    where.push(stageBranches.length > 0 ? `(${stageBranches.join(' OR ')})` : 'FALSE')
  } else if (useListFilters) {
    const listResult = await resolveListFilterClause({
      container,
      em,
      auth,
      effectiveTenantId,
      scope,
      orgFilterIds,
      request: req,
      effectiveQuery: {
        ok: true,
        query: effectiveQuery,
        dealTypeTokens: effectiveDealTypeTokens,
        treeParams: effectiveTreeParams,
        useListFilters: true,
        rawQuery: effectiveRawQuery,
      },
      useSyntheticRequest: interceptorRewroteQuery,
    })
    if (!listResult.ok) return listResult.response
    where.push(listResult.sql)
    values.push(...listResult.values)
  } else {
    await buildLegacyFilterClauses({
      container,
      auth,
      scope,
      orgFilterIds,
      request: req,
      query: effectiveQuery,
      dealTypeTokens: effectiveDealTypeTokens,
      vocabulary,
      where,
      values,
    })
  }

  // The legacy aggregate checks stuck only in the first resolved organization.
  const firstOrganizationId = orgFilterIds[0]
  const timing = !isPerStage && !useListFilters && effectiveQuery.isStuck ? buildDealTimingSql({
    mode: 'stuck',
    groupedHistoryScope: effectiveQuery.pipelineId ? undefined : {
      tenantId: effectiveTenantId,
      organizationIds: [firstOrganizationId],
    },
  }) : undefined
  if (timing) {
    where.push('customer_deals.organization_id = ?', timing.predicate)
    values.push(firstOrganizationId, ...timing.predicateValues)
  }

  const whereSql = where.join(' AND ')

  // Aggregate by (stage, currency). Treat null stage as the literal `__unassigned`.
  const rows = await em.getConnection().execute<
    Array<{
      stage_id: string | null
      currency: string | null
      total: string | number | null
      count: string | number
      open_count: string | number
    }>
  >(
    `SELECT
        pipeline_stage_id AS stage_id,
        UPPER(COALESCE(value_currency, '')) AS currency,
        COALESCE(SUM(value_amount), 0) AS total,
        COUNT(*) AS count,
        COUNT(*) FILTER (WHERE status = 'open') AS open_count
      FROM customer_deals
      ${timing?.joins ?? ''}
      WHERE ${whereSql}
      GROUP BY pipeline_stage_id, UPPER(COALESCE(value_currency, ''))`,
    [...(timing?.joinValues ?? []), ...values],
  )

  // Reduce to per-stage aggregates
  const stageMap = new Map<string, StageAggregate>()
  for (const row of rows) {
    const stageId = row.stage_id ?? '__unassigned'
    const totalExact = decimalToString(parseDecimal(row.total) ?? 0)
    const total = decimalToNumber(totalExact)
    const count = Number(row.count ?? 0)
    const openCount = Number(row.open_count ?? 0)
    const currency = (row.currency ?? '').toString().trim()

    if (!stageMap.has(stageId)) {
      stageMap.set(stageId, {
        stageId,
        count: 0,
        openCount: 0,
        totalInBaseCurrency: 0,
        totalInBaseCurrencyExact: '0',
        byCurrency: [],
        convertedAll: true,
        missingRateCurrencies: [],
      })
    }
    const agg = stageMap.get(stageId)!
    agg.count += count
    agg.openCount += openCount
    // Include any row that has a real currency code, even when its summed amount is
    // zero — `byCurrency` should agree with `count` so the per-currency breakdown
    // doesn't silently drop deals whose amount happens to be zero. Rows with no
    // currency code at all still get folded into the stage totals via `count`.
    if (currency.length > 0) {
      agg.byCurrency.push({ currency, total, totalExact, count })
    }
  }

  // Convert to base currency where possible
  if (baseCurrencyCode) {
    const exchange = container.resolve('exchangeRateService') as ExchangeRateService | undefined
    const today = new Date()
    const distinctCurrencies = new Set<string>()
    for (const agg of stageMap.values()) {
      for (const row of agg.byCurrency) {
        if (row.currency && row.currency !== baseCurrencyCode) {
          distinctCurrencies.add(row.currency)
        }
      }
    }

    let rates: ReadonlyMap<string, RateResult> | null = null
    if (exchange && distinctCurrencies.size > 0) {
      const pairs = Array.from(distinctCurrencies).map((c) => ({
        fromCurrencyCode: c,
        toCurrencyCode: baseCurrencyCode,
      }))
      try {
        rates = await exchange.getRates({
          pairs,
          date: today,
          scope: { tenantId: effectiveTenantId, organizationId: orgFilterIds[0] },
          options: { maxDaysBack: 60, autoFetch: false },
        })
      } catch (err) {
        // Swallow — partial totals are still useful and we'll fall back to currency-native
        // sums. Logging at warn level so operators can correlate missing-rate disclosures in
        // the UI (`convertedAll: false` / `missingRateCurrencies`) with the underlying error.
        logger.warn('exchange-rate lookup failed; falling back to per-currency totals', { component: 'deals.aggregate', err })
      }
    }

    for (const agg of stageMap.values()) {
      // Even when some rates are missing, totalInBaseCurrency reflects the converted slice.
      // `convertedAll`/`missingRateCurrencies` let the client distinguish a complete
      // conversion from a partial one and disclose which currencies were excluded.
      const converted = convertSumsToBase(agg.byCurrency, baseCurrencyCode, rates)
      agg.totalInBaseCurrency = converted.total
      agg.totalInBaseCurrencyExact = converted.totalExact
      agg.convertedAll = converted.convertedAll
      agg.missingRateCurrencies = converted.missingRateCurrencies
    }
  } else {
    // No base currency configured for the tenant — surface this by marking every stage as
    // "not converted" with all currencies flagged as missing rates. This way the client UI
    // can fall back to a per-currency breakdown without trying to render a board total.
    for (const agg of stageMap.values()) {
      const present = agg.byCurrency.map((row) => row.currency).filter((c): c is string => !!c)
      if (present.length > 0) {
        agg.convertedAll = false
        agg.missingRateCurrencies = Array.from(new Set(present))
      }
    }
  }

  // Sort byCurrency rows by total descending for stable display
  for (const agg of stageMap.values()) {
    agg.byCurrency.sort((a, b) => compareDecimals(b.totalExact, a.totalExact))
  }

  const response: AggregateResponse = {
    baseCurrencyCode,
    perStage: Array.from(stageMap.values()),
  }

  if (aggregateCache && aggregateCacheKey) {
    try {
      await runWithCacheTenant(
        effectiveTenantId,
        () => aggregateCache.set(aggregateCacheKey, response, {
          ttl: DEALS_AGGREGATE_CACHE_TTL_MS,
          tags: buildCollectionTags(
            DEALS_AGGREGATE_CACHE_RESOURCE,
            effectiveTenantId,
            normalizeStringSet(orgFilterIds),
          ),
        }),
      )
    } catch (err) {
      debugCrudCache('store', {
        resource: DEALS_AGGREGATE_CACHE_RESOURCE,
        key: aggregateCacheKey,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return NextResponse.json(response)
}
