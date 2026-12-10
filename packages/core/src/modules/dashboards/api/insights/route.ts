import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveOptionalBaseCurrencyResolver } from '../../lib/optionalBaseCurrency'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsErrorSchema, dashboardsTag } from '../openapi'
import { computeInsights, type InsightsScope } from '../../lib/insights'
import { kpiEntityType } from '../../lib/kpiRequests'
import { runWidgetDataBeforeInterceptors } from '../../lib/widgetDataInterceptors'
import type { AnalyticsRegistry } from '../../services/analyticsRegistry'
import { createWidgetDataService, WidgetDataValidationError } from '../../services/widgetDataService'
import { dashboardsErrorResponse, reportDashboardsError } from '../../lib/apiErrors'

const logger = createLogger('dashboards').child({ component: 'insights-api' })

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86_400_000

const isoDateSchema = z.string().regex(ISO_DATE_PATTERN).refine((value) => isoDateToUtcMs(value) !== null, {
  message: 'Invalid ISO date',
})

export const insightsQuerySchema = z
  .object({
    from: isoDateSchema,
    to: isoDateSchema,
    compare: z.enum(['previous_period', 'previous_year', 'none']).default('previous_period'),
  })
  .superRefine((query, ctx) => {
    const from = isoDateToUtcMs(query.from)
    const to = isoDateToUtcMs(query.to)
    if (from === null || to === null) return
    if (from > to) {
      ctx.addIssue({ code: 'custom', path: ['from'], message: 'Date range start must be before end' })
      return
    }
    const daysInclusive = Math.floor((to - from) / DAY_MS) + 1
    if (daysInclusive > 366) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'Date range must not exceed 366 days' })
    }
  })

const insightMetricSchema = z.object({
  key: z.enum(['revenue', 'orders', 'aov', 'new_customers']),
  label: z.string(),
  value: z.number(),
  previousValue: z.number().nullable(),
  deltaPct: z.number().nullable(),
  currency: z.string().nullable().optional(),
  records: z
    .object({ href: z.string(), dateFromParam: z.string().optional(), dateToParam: z.string().optional() })
    .nullable()
    .optional(),
  signal: z
    .object({
      status: z.enum(['routine', 'signal', 'shift']),
      direction: z.enum(['up', 'down']).nullable(),
      rule: z.enum(['outside-limits', 'run', 'near-limit']).nullable(),
      periods: z.number(),
    })
    .nullable()
    .optional(),
})

const insightFindingSchema = z.object({
  id: z.string(),
  metricKey: z.enum(['revenue', 'orders', 'aov', 'new_customers']),
  detector: z.enum(['process_behavior', 'period_change']),
  direction: z.enum(['up', 'down']),
  rule: z.enum(['outside-limits', 'run', 'near-limit']).nullable(),
  deltaPct: z.number().nullable(),
  periods: z.number().nullable(),
  severity: z.number(),
})

const insightsResponseSchema = z.object({
  metrics: z.array(insightMetricSchema),
  findings: z.array(insightFindingSchema),
  digest: z
    .object({
      bullets: z.array(z.string()).max(6),
      generatedAt: z.string(),
    })
    .nullable(),
  aiAvailable: z.boolean(),
  cached: z.boolean(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['dashboards.insights.view'] },
}

function isoDateToUtcMs(value: string): number | null {
  if (!ISO_DATE_PATTERN.test(value)) return null
  const [yearPart, monthPart, dayPart] = value.split('-')
  const year = Number(yearPart)
  const month = Number(monthPart)
  const day = Number(dayPart)
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null
  }
  return date.getTime()
}

function buildInsightsScope(tenantId: string, organizationIds: string[] | undefined): InsightsScope {
  return {
    tenantId,
    organizationIds,
    effectiveOrgScope: organizationIds !== undefined ? [...new Set(organizationIds)].sort((first, second) => first.localeCompare(second)) : 'all',
  }
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)
  }

  const parsed = insightsQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  if (!parsed.success) {
    return NextResponse.json(
      { error: (await resolveTranslations()).translate('api.errors.badRequest', 'Invalid query parameters'), issues: parsed.error.issues },
      { status: 400 },
    )
  }

  const tenantId = auth.tenantId ?? null
  if (!tenantId) {
    return await dashboardsErrorResponse('dashboards.errors.tenant_required', 'Tenant context is required', 400)
  }

  const container = await createRequestContainer()
  const analyticsRegistry = container.resolve<AnalyticsRegistry>('analyticsRegistry')
  const rbacService = container.resolve<RbacService>('rbacService')
  const em = (container.resolve('em') as EntityManager).fork({
    clear: true,
    freshEventManager: true,
    useContext: true,
  })

  const orgScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const { organizationIds, rbacOrganizationId } = resolveOrganizationScopeFilter(orgScope, auth)
  const cache = container.resolve<CacheStrategy>('cache')
  const widgetDataService = createWidgetDataService(
    em,
    { tenantId, organizationIds },
    analyticsRegistry,
    cache,
    resolveOptionalBaseCurrencyResolver(container),
  )
  const { locale, translate } = await resolveTranslations()

  try {
    const rbacScope = { tenantId, organizationId: rbacOrganizationId }
    const userFeatures = await rbacService.getGrantedFeatures(auth.sub, rbacScope)
    const result = await computeInsights(
      {
        widgetDataService,
        authorizeWidgetRequest: async (request) => {
          const intercepted = await runWidgetDataBeforeInterceptors(req, structuredClone(request), {
            em,
            container,
            userId: auth.sub,
            tenantId,
            organizationId: rbacOrganizationId ?? '',
            organizationIds: organizationIds ?? null,
            auth,
            userFeatures,
          })
          if (!intercepted.ok) throw new CrudHttpError(intercepted.statusCode, intercepted.body)
          return intercepted.request
        },
        analyticsRegistry,
        container,
        checkFeatures: (features) => {
          if (features.length === 0) return Promise.resolve(true)
          return rbacService.userHasAllFeatures(auth.sub, features, rbacScope)
        },
        cache,
        locale,
        translate,
      },
      buildInsightsScope(tenantId, organizationIds),
      parsed.data,
    )
    const metrics = result.metrics.map((metric) => ({
      ...metric,
      records: analyticsRegistry.getEntityConfig(kpiEntityType(metric.key))?.records ?? null,
    }))
    return NextResponse.json({ ...result, metrics })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    logger.error('Dashboard insights request failed', { err })
    if (err instanceof WidgetDataValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    reportDashboardsError(err, 'insights.failed')
    return await dashboardsErrorResponse('api.errors.internalMessage', 'An error occurred while processing your request', 500)
  }
}

const insightsGetDoc: OpenApiMethodDoc = {
  summary: 'Fetch deterministic dashboard KPI insights',
  description:
    'Returns KPI deltas for the active dashboard date range and, when an AI provider is configured, a validated narrative digest grounded only in those metrics.',
  tags: [dashboardsTag],
  query: insightsQuerySchema,
  responses: [
    {
      status: 200,
      description: 'Dashboard insights response.',
      schema: insightsResponseSchema,
    },
  ],
  errors: [
    { status: 400, description: 'Invalid query parameters', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Access to insights or widget data denied', schema: dashboardsErrorSchema },
    { status: 500, description: 'Internal server error', schema: dashboardsErrorSchema },
    { status: 503, description: 'Widget data authorization unavailable', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard insights endpoint',
  methods: {
    GET: insightsGetDoc,
  },
}
