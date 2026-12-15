import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { runWithCacheTenant } from '@open-mercato/cache'
import { buildCollectionTags, debugCrudCache, isCrudCacheEnabled, resolveCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerDeal, CustomerPipeline } from '../../../../data/entities'
import { DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import { decimalToString, decimalToNumber, parseDecimal } from '@open-mercato/shared/lib/decimal'

const DEAL_STATS_CACHE_NAMESPACE = 'customers:deal-stats:v1'
const DEAL_STATS_CACHE_TTL_MS = 60_000
const DEAL_STATS_COLLECTIONS = ['customers.deal', 'customers.pipeline', 'dictionaries.entry']

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.deals.view'] },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

function notFound(message: string) {
  return NextResponse.json({ error: message }, { status: 404 })
}

function badRequest(message: string, code?: string) {
  return NextResponse.json(
    code ? { error: message, code } : { error: message },
    { status: 400 },
  )
}

function startOfIsoWeek(date: Date): Date {
  const value = new Date(date)
  const day = value.getDay()
  const diff = day === 0 ? -6 : 1 - day
  value.setHours(0, 0, 0, 0)
  value.setDate(value.getDate() + diff)
  return value
}

function startOfQuarter(date: Date): Date {
  return new Date(date.getFullYear(), Math.floor(date.getMonth() / 3) * 3, 1)
}

function calculateSalesCycleDays(createdAt: Date, closedAt: Date): number {
  const diffMs = closedAt.getTime() - createdAt.getTime()
  if (diffMs <= 0) return 0
  return Math.floor(diffMs / 86400000)
}

function compareScopeIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export async function GET(request: Request, context: { params?: Record<string, unknown> }) {
  const { translate } = await resolveTranslations()
  const parsedParams = paramsSchema.safeParse(context.params)
  if (!parsedParams.success) {
    return notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
  }

  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  if (!auth?.sub && !auth?.isApiKey) {
    return NextResponse.json({ error: translate('customers.errors.authentication_required', 'Authentication required') }, { status: 401 })
  }

  // The API dispatcher already enforces `requireFeatures: ['customers.deals.view']`
  // against the caller's effective (selected) organization before this handler
  // runs, so no in-route feature re-check is needed. Re-checking against the token
  // org (auth.orgId) would wrongly 403 org-switched callers (#5012).

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  const em = (container.resolve('em') as EntityManager)
  const deal = await findOneWithDecryption(
    em,
    CustomerDeal,
    { id: parsedParams.data.id, tenantId: auth.tenantId ?? null, deletedAt: null },
    {},
    { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null },
  )
  if (!deal) {
    return notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
  }

  // Existence oracle (#5504): deny a cross-org read as not-found — identical to
  // the deal-not-found above — so it cannot reveal that a deal exists in an
  // organization the caller cannot see.
  if (!isOrganizationReadAccessAllowed({ scope, auth, organizationId: deal.organizationId })) {
    return notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
  }

  const recordAccess = resolveRouteRecordReadGuard(container, { request, auth })
  if (!(await recordAccess.canRead(E.customers.customer_deal, deal.id))) {
    return notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
  }

  if (!deal.closureOutcome) {
    return badRequest(translate('customers.errors.deal_not_closed', 'Deal is not closed'), 'DEAL_NOT_CLOSED')
  }

  const pipelineScope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  const canViewPipeline = deal.pipelineId && auth.sub && pipelineScope.tenantId && pipelineScope.organizationId
    ? await container.resolve<RbacService>('rbacService').userHasAllFeatures(auth.sub, ['customers.pipelines.view'], pipelineScope)
    : false
  const now = new Date()
  const weekStart = startOfIsoWeek(now)
  const quarterStart = startOfQuarter(now)
  const cache = isCrudCacheEnabled() && deal.tenantId ? resolveCrudCache(container) : null
  const cacheKey = cache
    ? `${DEAL_STATS_CACHE_NAMESPACE}:${createHash('sha256').update(JSON.stringify({
      tenantId: deal.tenantId,
      organizationId: deal.organizationId,
      dealId: deal.id,
      canViewPipeline,
      weekStart,
      quarterStart,
      scope: {
        isSuperAdmin: auth.isSuperAdmin === true,
        homeOrganizationId: auth.orgId,
        tenantId: scope?.tenantId,
        selectedId: scope?.selectedId,
        allowedIds: scope?.allowedIds ? [...scope.allowedIds].sort(compareScopeIds) : scope?.allowedIds,
        filterIds: scope?.filterIds ? [...scope.filterIds].sort(compareScopeIds) : scope?.filterIds,
      },
    })).digest('hex')}`
    : null

  if (cache && cacheKey) {
    try {
      const cached = await runWithCacheTenant(deal.tenantId, () => cache.get(cacheKey))
      const parsed = dealStatsResponseSchema.safeParse(cached)
      if (parsed.success) return NextResponse.json(parsed.data)
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.deal_stats_cache_read_failed' })
      debugCrudCache('get-failed', { resource: DEAL_STATS_CACHE_NAMESPACE })
    }
  }

  const dealsClosedThisPeriod = await em.count(CustomerDeal, {
    organizationId: deal.organizationId,
    tenantId: deal.tenantId,
    closureOutcome: deal.closureOutcome,
    deletedAt: null,
    updatedAt: { $gte: weekStart },
  })

  let dealRankInQuarter: number | null = null
  if (deal.closureOutcome === 'won' && deal.valueAmount !== null) {
    const higherValueDeals = await em.count(CustomerDeal, {
      organizationId: deal.organizationId,
      tenantId: deal.tenantId,
      closureOutcome: 'won',
      deletedAt: null,
      updatedAt: { $gte: quarterStart },
      valueAmount: { $gt: deal.valueAmount },
    })
    dealRankInQuarter = higherValueDeals + 1
  }

  const pipeline = canViewPipeline && deal.pipelineId
    ? await findOneWithDecryption(
      em,
      CustomerPipeline,
      { id: deal.pipelineId, ...pipelineScope },
      {},
      pipelineScope,
    )
    : null

  let lossReasonLabel: string | null = null
  if (deal.lossReasonId) {
    const dictionaryEntry = await findOneWithDecryption(
      em,
      DictionaryEntry,
      {
        id: deal.lossReasonId,
        organizationId: deal.organizationId,
        tenantId: deal.tenantId,
      },
      { populate: ['dictionary'] },
      { tenantId: deal.tenantId, organizationId: deal.organizationId },
    )
    const dictionaryKey =
      dictionaryEntry?.dictionary &&
      typeof (dictionaryEntry.dictionary as { key?: unknown }).key === 'string'
        ? (dictionaryEntry.dictionary as { key: string }).key
        : null
    if (dictionaryKey === 'sales.deal_loss_reason') {
      lossReasonLabel = dictionaryEntry?.label ?? dictionaryEntry?.value ?? null
    }
  }

  const dealValue = parseDecimal(deal.valueAmount)

  const payload = {
    dealValue: dealValue ? decimalToNumber(dealValue) : null,
    dealValueExact: dealValue ? decimalToString(dealValue) : null,
    dealCurrency: deal.valueCurrency ?? null,
    closureOutcome: deal.closureOutcome,
    closedAt: deal.updatedAt.toISOString(),
    pipelineName: pipeline?.name ?? null,
    dealsClosedThisPeriod,
    salesCycleDays: calculateSalesCycleDays(deal.createdAt, deal.updatedAt),
    dealRankInQuarter,
    lossReason: lossReasonLabel,
  }

  if (cache && cacheKey) {
    const tags = DEAL_STATS_COLLECTIONS.flatMap((resource) =>
      buildCollectionTags(resource, deal.tenantId, [deal.organizationId]),
    )
    try {
      await runWithCacheTenant(deal.tenantId, () =>
        cache.set(cacheKey, payload, { tags, ttl: DEAL_STATS_CACHE_TTL_MS }),
      )
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.deal_stats_cache_write_failed' })
      debugCrudCache('set-failed', { resource: DEAL_STATS_CACHE_NAMESPACE })
    }
  }

  return NextResponse.json(payload)
}

const dealStatsResponseSchema = z.object({
  dealValue: z.number().nullable(),
  dealValueExact: z.string().nullable(),
  dealCurrency: z.string().nullable(),
  closureOutcome: z.enum(['won', 'lost']),
  closedAt: z.string(),
  pipelineName: z.string().nullable(),
  dealsClosedThisPeriod: z.number().int(),
  salesCycleDays: z.number().int().nullable(),
  dealRankInQuarter: z.number().int().nullable(),
  lossReason: z.string().nullable(),
})

const dealStatsErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Fetch deal closure stats',
  methods: {
    GET: {
      summary: 'Fetch analytics for a closed deal',
      description: 'Returns week-to-date closure counts, sales cycle length, quarter ranking, and loss reason context for a closed deal.',
      responses: [
        { status: 200, description: 'Deal closure stats payload', schema: dealStatsResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Deal is not closed', schema: dealStatsErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dealStatsErrorSchema },
        { status: 403, description: 'Forbidden — caller lacks the required feature', schema: dealStatsErrorSchema },
        { status: 404, description: 'Deal not found, or its organization is not in the caller’s scope', schema: dealStatsErrorSchema },
      ],
    },
  },
}
