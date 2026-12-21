import { getApiInterceptorsForRoute } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { mergeAdvancedFilters } from '@open-mercato/shared/lib/crud/advanced-filter-integration'
import { mergeIdFilter, parseIdsParam, isIdsParamProvided } from '@open-mercato/shared/lib/crud/ids'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { parseExtensionHeaders } from '@open-mercato/shared/lib/umes/extension-headers'
import { CustomerDeal } from '../../../data/entities'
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
import { compareDecimals, decimalToNumber, decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { parseBooleanFromUnknown } from '@open-mercato/shared/lib/boolean'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import {
  buildCollectionTags,
  debugCrudCache,
  isCrudCacheEnabled,
  resolveCrudCache,
} from '@open-mercato/shared/lib/crud/cache'
import { buildQueryParams, readQueryParamList } from '@open-mercato/shared/lib/crud/query-params'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { fetchStuckDealIds } from '../../../lib/stuckDeals'
import { expandDealStatusAliases } from '../../../lib/dealStatus'
import { DEAL_TYPE_FILTER_MAX_VALUES, DEAL_TYPE_MAX_LENGTH, parseDealTypeFilterValues } from '../../../lib/dealTypeConstants'
import { findMatchingEntityIdsBySearchTokensAcrossSources } from '../../utils'
import { E } from '#generated/entities.ids.generated'
import { createLogger } from '@open-mercato/shared/lib/logger'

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
  expectedCloseAtFrom: z.string().optional(),
  expectedCloseAtTo: z.string().optional(),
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
}): string {
  const signature = {
    tenantId: params.tenantId,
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
    isOverdue: params.query.isOverdue === true,
  }
  const digest = createHash('sha256').update(JSON.stringify(signature)).digest('hex')
  return `customers:deal:aggregate:v1:${digest}`
}

function isDealsAggregateCacheEligible(searchParams: URLSearchParams): boolean {
  return !searchParams.has('search') && !searchParams.has('isStuck')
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
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Deals aggregate per pipeline stage',
  methods: {
    GET: {
      summary: 'Per-stage counts and currency totals for kanban lane headers',
      description:
        'Returns per-stage counts and totals for deals, with values converted to the tenant base currency where rates are available. Used to power kanban lane headers without loading every deal.',
      query: querySchema,
      responses: [
        { status: 200, description: 'Per-stage aggregate payload', schema: aggregateResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: aggregateErrorSchema },
        { status: 401, description: 'Unauthorized', schema: aggregateErrorSchema },
      ],
    },
  },
}

function readArrayParam(searchParams: URLSearchParams, key: string): string[] | null {
  const values = readQueryParamList(searchParams, key)
  return values.length ? values : null
}

function restrictToIds(where: string[], values: unknown[], ids: string[]) {
  if (ids.length === 0) {
    where.push('id = ?')
    values.push('00000000-0000-0000-0000-000000000000')
    return
  }
  const placeholders = ids.map(() => '?').join(',')
  where.push(`id IN (${placeholders})`)
  values.push(...ids)
}

async function applyBoardInterceptors(
  ctx: CrudCtx & { auth: NonNullable<CrudCtx['auth']>; request: Request },
  query: AggregateQuery,
  em: PgEntityManager,
  where: string[],
  values: unknown[],
): Promise<Response | boolean> {
  const { ownerListQuerySchema, buildScopedDealListFilters } = await import('../route')
  const url = new URL('/api/customers/deals', ctx.request.url)
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue
    for (const token of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(token))
  }
  url.searchParams.set('pageSize', '100')
  url.searchParams.set('page', '1')
  const headers = Object.fromEntries(ctx.request.headers.entries())
  const rbac = ctx.container.resolve<{
    getGrantedFeatures: (userId: string, scope: { tenantId: string | null; organizationId: string | null }) => Promise<string[]>
  }>('rbacService', { allowUnregistered: true })
  const context = {
    userId: ctx.auth.sub,
    tenantId: ctx.auth.tenantId ?? '',
    organizationId: ctx.selectedOrganizationId ?? '',
    userFeatures: await rbac?.getGrantedFeatures(ctx.auth.sub, {
      tenantId: ctx.auth.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId,
    }),
    em,
    container: ctx.container,
    extensionHeaders: parseExtensionHeaders(headers),
  }
  const stages = query.pipelineId
    ? await em.getConnection().execute<Array<{ pipeline_stage_id: string | null }>>(
      `SELECT DISTINCT pipeline_stage_id FROM customer_deals WHERE ${where.join(' AND ')}`,
      values,
    )
    : []
  const groups = new Map<string, { query: Record<string, unknown>; stages: Array<string | null> }>()
  let rewritten = false
  for (const stage of stages.length ? stages : [null]) {
    const stageId = stage ? stage.pipeline_stage_id ?? '__unassigned' : undefined
    if (stageId) url.searchParams.set('pipelineStageId', stageId)
    const input = ownerListQuerySchema.parse(buildQueryParams(url.searchParams))
    const original = JSON.stringify(input)
    const result = await runApiInterceptorsBefore({
      routePath: 'customers/deals',
      method: 'GET',
      request: { method: 'GET', url: url.href, query: input, headers },
      context,
    })
    if (!result.ok) return NextResponse.json(result.body, { status: result.statusCode })
    const effective = { ...(result.request.query ?? input) }
    if (JSON.stringify(effective) !== original) rewritten = true
    if (effective.pipelineStageId === stageId) delete effective.pipelineStageId
    const key = JSON.stringify(effective)
    const group = groups.get(key) ?? { query: effective, stages: [] }
    if (stage) group.stages.push(stage.pipeline_stage_id)
    groups.set(key, group)
  }

  if (!rewritten) return false
  url.searchParams.delete('pipelineStageId')
  const listCtx: CrudCtx = { ...ctx, request: new Request(url, { headers, signal: ctx.request.signal }) }
  const branches: Record<string, unknown>[] = []
  for (const group of groups.values()) {
    const parsed = ownerListQuerySchema.safeParse(group.query)
    if (!parsed.success) return NextResponse.json({ code: 'invalid_query' }, { status: 400 })
    const base = await buildScopedDealListFilters(parsed.data, listCtx)
    const filters = mergeIdFilter(mergeAdvancedFilters(base, parsed.data), parseIdsParam(group.query.ids), {
      idsParamProvided: isIdsParamProvided(group.query.ids),
    })
    const assigned = group.stages.filter((id): id is string => id !== null)
    const stageFilters = [
      ...(assigned.length ? [{ pipeline_stage_id: { $in: assigned } }] : []),
      ...(group.stages.includes(null) ? [{ pipeline_stage_id: { $eq: null } }] : []),
    ]
    branches.push(stageFilters.length ? { $and: [filters, { $or: stageFilters }] } : filters)
  }
  const subquery = em.createQueryBuilder(CustomerDeal, 'visible')
    .select('id')
    .where({ tenantId: ctx.auth.tenantId, organizationId: { $in: ctx.organizationIds ?? [] }, deletedAt: null })
    .andWhere({ $or: branches })
    .toQuery()
  where.push(`id IN (${subquery.sql})`)
  values.push(...subquery.params)
  return true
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
    dealType: dealTypes.tokens,
    dealTypeEmpty: emptyFlags.length > 1 ? emptyFlags : emptyFlags[0],
    ownerUserId: readArrayParam(params, 'ownerUserId') ?? undefined,
    personId: readArrayParam(params, 'personId') ?? undefined,
    companyId: readArrayParam(params, 'companyId') ?? undefined,
    isStuck: params.get('isStuck') ?? undefined,
    isOverdue: params.get('isOverdue') ?? undefined,
    expectedCloseAtFrom: params.get('expectedCloseAtFrom') ?? undefined,
    expectedCloseAtTo: params.get('expectedCloseAtTo') ?? undefined,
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
  const orgFilterIds = await resolveDealsOrganizationIds({ em, scope, auth, tenantId: effectiveTenantId })
  const hasListInterceptors = getApiInterceptorsForRoute('customers/deals', 'GET')
    .some(({ interceptor }) => typeof interceptor.before === 'function')
  const aggregateCache = !hasListInterceptors && isDealsAggregateCacheEligible(params) && isCrudCacheEnabled()
    ? resolveCrudCache(container)
    : null
  const aggregateCacheKey = aggregateCache
    ? buildDealsAggregateCacheKey({
        tenantId: effectiveTenantId,
        currencyScopeOrganizationId: orgFilterIds[0] ?? null,
        organizationIds: orgFilterIds,
        query: parsed.data,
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
    'tenant_id = ?',
    `organization_id IN (${orgPlaceholders})`,
    'deleted_at IS NULL',
  ]
  const values: unknown[] = [effectiveTenantId, ...orgFilterIds]

  if (parsed.data.pipelineId) {
    where.push('pipeline_id = ?')
    values.push(parsed.data.pipelineId)
  }
  let rewritten = false
  if (hasListInterceptors) {
    if (scope.selectionRejected) {
      return NextResponse.json({ code: 'organization_selection_invalid' }, {
        status: 422, headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' },
      })
    }
    const selectedOrganizationId = scope.selectedId ?? null
    try {
      const result = await applyBoardInterceptors({
        container,
        auth: { ...auth, tenantId: effectiveTenantId, orgId: selectedOrganizationId },
        organizationScope: scope,
        selectedOrganizationId,
        organizationIds: orgFilterIds,
        request: req,
      }, parsed.data, em as PgEntityManager, where, values)
      if (result instanceof Response) return result
      rewritten = result
    } catch (error) {
      if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
      throw error
    }
  }
  if (!rewritten) {
    const search = parsed.data.search?.trim()
    if (search) {
      const searchCtx: CrudCtx = {
        container,
        auth,
        organizationScope: scope,
        selectedOrganizationId: orgFilterIds[0],
        organizationIds: orgFilterIds,
        request: req,
      }
      const matchingIds = await findMatchingEntityIdsBySearchTokensAcrossSources({
        ctx: searchCtx,
        query: search,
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
    if (parsed.data.status && parsed.data.status.length) {
      // Non-empty input always expands to a non-empty set, so this always narrows.
      const expandedStatuses = expandDealStatusAliases(parsed.data.status)
      const placeholders = expandedStatuses.map(() => '?').join(',')
      where.push(`status IN (${placeholders})`)
      values.push(...expandedStatuses)
    }
    if (dealTypes.tokens.length > 0) {
      const placeholders = dealTypes.tokens.map(() => '?').join(',')
      where.push(`deal_type IN (${placeholders})`)
      values.push(...dealTypes.tokens)
    } else if (parsed.data.dealTypeEmpty !== undefined) {
      where.push(parsed.data.dealTypeEmpty ? 'deal_type IS NULL' : 'deal_type IS NOT NULL')
    }
    if (parsed.data.ownerUserId && parsed.data.ownerUserId.length) {
      const placeholders = parsed.data.ownerUserId.map(() => '?').join(',')
      where.push(`owner_user_id IN (${placeholders})`)
      values.push(...parsed.data.ownerUserId)
    }
    if (parsed.data.expectedCloseAtFrom) {
      where.push('expected_close_at >= ?')
      values.push(parsed.data.expectedCloseAtFrom)
    }
    if (parsed.data.expectedCloseAtTo) {
      where.push('expected_close_at <= ?')
      values.push(parsed.data.expectedCloseAtTo)
    }
    if (parsed.data.isOverdue) {
      // Mirror the list route's precedence: the caller-supplied status filter wins, and
      // status='open' is injected only when none was provided.
      const hasCallerStatus = !!parsed.data.status?.length
      if (hasCallerStatus) {
        where.push('expected_close_at < CURRENT_DATE')
      } else {
        where.push("expected_close_at < CURRENT_DATE AND status = 'open'")
      }
    }
    if (parsed.data.isStuck) {
      // Reuse the list endpoint's stuck-deal lookup so kanban headers, lane counts, and the
      // cards rendered inside each lane agree on the same definition of "stuck". Empty result
      // → narrow to a sentinel UUID so the WHERE clause collapses to zero rows.
      const stuckIds = await fetchStuckDealIds(em as unknown as PgEntityManager, orgFilterIds[0], effectiveTenantId)
      restrictToIds(where, values, stuckIds)
    }
    if (parsed.data.personId && parsed.data.personId.length) {
      const placeholders = parsed.data.personId.map(() => '?').join(',')
      where.push(`EXISTS (SELECT 1 FROM customer_deal_people dp WHERE dp.deal_id = customer_deals.id AND dp.person_entity_id IN (${placeholders}))`)
      values.push(...parsed.data.personId)
    }
    if (parsed.data.companyId && parsed.data.companyId.length) {
      const placeholders = parsed.data.companyId.map(() => '?').join(',')
      where.push(`EXISTS (SELECT 1 FROM customer_deal_companies dc WHERE dc.deal_id = customer_deals.id AND dc.company_entity_id IN (${placeholders}))`)
      values.push(...parsed.data.companyId)
    }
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
      WHERE ${whereSql}
      GROUP BY pipeline_stage_id, UPPER(COALESCE(value_currency, ''))`,
    values,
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
