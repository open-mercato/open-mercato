import { dashboardRangeDays, isoDateToUtcMs, MAX_DASHBOARD_DATE_RANGE_DAYS } from '@open-mercato/shared/modules/dashboard/dateRange'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsErrorSchema, dashboardsTag } from '../openapi'
import { computeInsights, type InsightsScope } from '../../lib/insights'
import { KPI_KEYS, kpiEntityType } from '../../lib/kpiRequests'
import { createDashboardDataReader } from '../../lib/dashboardDataReader'
import type { AnalyticsRegistry } from '../../services/analyticsRegistry'
import { WidgetDataValidationError } from '../../services/widgetDataService'
import { dashboardsErrorResponse, reportDashboardsError } from '../../lib/apiErrors'
import { buildCrudErrorResponse, resolveAuthorizedMultiOrgScope } from '../../lib/authorizedOrgScope'

const logger = createLogger('dashboards').child({ component: 'insights-api' })

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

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
    const daysInclusive = dashboardRangeDays(from, to)
    if (daysInclusive > MAX_DASHBOARD_DATE_RANGE_DAYS) {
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
  // Isolate concurrent widget reads from the request identity map.
  const em = (container.resolve('em') as EntityManager).fork({
    clear: true,
    freshEventManager: true,
    useContext: true,
  })

  const orgScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const { locale, translate } = await resolveTranslations()
  let resolved
  try {
    resolved = resolveAuthorizedMultiOrgScope({
      scope: orgScope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'empty',
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }
  const resolvedTenantId = resolved.tenantId
  const organizationIds = resolved.organizationIds ?? undefined

  try {
    const reader = await createDashboardDataReader(req, container, em, resolved.scopedAuth, resolvedTenantId, resolved.organizationScope)
    const types = [...new Set(KPI_KEYS.map(kpiEntityType))]
    const entities = new Map(await Promise.all(types.map(async (type) => [type, await reader.forEntity(type)] as const)))
    const requireEntity = (type: string) => {
      const entity = entities.get(type)
      if (!entity) throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
      return entity
    }
    const result = await computeInsights(
      {
        widgetDataService: {
          fetchWidgetData: (request) => requireEntity(request.entityType).service.fetchWidgetData(request),
        },
        authorizeWidgetRequest: async (request) => {
          const intercepted = await requireEntity(request.entityType).authorize(request)
          if (!intercepted.ok) throw new CrudHttpError(intercepted.statusCode, intercepted.body)
          return intercepted.request
        },
        analyticsRegistry,
        container,
        allowedEntityTypes: new Set(types.filter((type) => entities.get(type))),
        cache: reader.cache,
        ...reader.calendar,
        locale,
        translate,
      },
      {
        ...buildInsightsScope(resolvedTenantId, organizationIds),
        partitions: [...entities.values()].flatMap((entity) => entity ? [entity.partition] : []),
      },
      parsed.data,
    )
    const metrics = result.metrics.map((metric) => ({
      ...metric,
      records: analyticsRegistry.getEntityConfig(kpiEntityType(metric.key))?.records ?? null,
    }))
    return NextResponse.json({ ...result, metrics })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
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
    { status: 422, description: 'Selected organization is no longer available', schema: dashboardsErrorSchema },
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
