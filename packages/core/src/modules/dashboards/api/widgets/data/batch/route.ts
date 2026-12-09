import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import {
  createWidgetDataService,
  type WidgetDataRequest,
  WidgetDataValidationError,
  WidgetDataScanLimitError,
  WidgetDataEncryptionUnavailableError,
} from '../../../../services/widgetDataService'
import { runWidgetDataBatch, type WidgetDataBatchPreparation } from '../../../../lib/widgetDataBatch'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import type { AnalyticsRegistry } from '../../../../services/analyticsRegistry'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsTag, dashboardsErrorSchema } from '../../../openapi'
import { widgetDataRequestSchema, widgetDataResponseSchema } from '../schema'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveOptionalBaseCurrencyResolver } from '../../../../lib/optionalBaseCurrency'

const logger = createLogger('dashboards').child({ component: 'widgets-data-batch' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['analytics.view'] },
}

const MAX_BATCH_SIZE = 50
const WIDGET_DATA_ROUTE_PATH = 'dashboards/widgets/data'

const widgetDataBatchRequestSchema = z.object({
  requests: z
    .array(
      z.object({
        id: z.string().min(1),
        request: widgetDataRequestSchema,
      }),
    )
    .min(1)
    .max(MAX_BATCH_SIZE),
})

const widgetDataBatchResponseSchema = z.object({
  results: z.array(
    z.discriminatedUnion('ok', [
      z.object({
        id: z.string(),
        ok: z.literal(true),
        data: widgetDataResponseSchema,
      }),
      z.object({
        id: z.string(),
        ok: z.literal(false),
        error: z.string(),
      }),
    ]),
  ),
})

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = widgetDataBatchRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request payload', issues: parsed.error.issues },
      { status: 400 },
    )
  }

  const tenantId = auth.tenantId ?? null
  if (!tenantId) {
    return NextResponse.json({ error: 'Tenant context is required' }, { status: 400 })
  }

  // Build the per-request DI/RBAC/org-scope stack exactly once for the whole
  // batch instead of once per widget (see issue #2273).
  const container = await createRequestContainer()
  const analyticsRegistry = container.resolve<AnalyticsRegistry>('analyticsRegistry')

  const em = (container.resolve('em') as EntityManager).fork({
    clear: true,
    freshEventManager: true,
    useContext: true,
  })

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })

  const { organizationIds, rbacOrganizationId } = resolveOrganizationScopeFilter(scope, auth)

  const cache = container.resolve<CacheStrategy>('cache')
  const service = createWidgetDataService(
    em,
    { tenantId, organizationIds },
    analyticsRegistry,
    cache,
    resolveOptionalBaseCurrencyResolver(container),
  )

  const rbacService = container.resolve<{
    userHasAllFeatures: (
      userId: string,
      features: string[],
      scope: { tenantId: string; organizationId?: string | null },
    ) => Promise<boolean>
  }>('rbacService')

  const userFeatures = Array.isArray(auth.features)
    ? auth.features.filter((value): value is string => typeof value === 'string')
    : []
  const headers: Record<string, string> = {}
  req.headers.forEach((value, key) => {
    headers[key] = value
  })

  const prepareRequest = async (request: WidgetDataRequest): Promise<WidgetDataBatchPreparation> => {
    const intercepted = await runApiInterceptorsBefore({
      routePath: WIDGET_DATA_ROUTE_PATH,
      method: 'POST',
      request: { method: 'POST', url: req.url, headers, body: request as unknown as Record<string, unknown> },
      context: {
        em,
        container,
        userId: auth.sub ?? '',
        tenantId,
        organizationId: rbacOrganizationId ?? '',
        userFeatures,
      },
    })
    if (!intercepted.ok) {
      const message = intercepted.body?.error
      return { ok: false, error: typeof message === 'string' && message.length > 0 ? message : 'Forbidden' }
    }
    if (!intercepted.request.body) return { ok: true, request }
    const rewritten = widgetDataRequestSchema.safeParse(intercepted.request.body)
    if (!rewritten.success) return { ok: false, error: 'Invalid request payload' }
    return { ok: true, request: rewritten.data as WidgetDataRequest }
  }

  try {
    const results = await runWidgetDataBatch(parsed.data.requests as Array<{ id: string; request: WidgetDataRequest }>, {
      getRequiredFeatures: (entityType) => analyticsRegistry.getRequiredFeatures(entityType),
      checkFeatures: (features) => {
        if (features.length === 0) return Promise.resolve(true)
        return rbacService.userHasAllFeatures(auth.sub, features, {
          tenantId,
          organizationId: rbacOrganizationId,
        })
      },
      fetchOne: (request) => service.fetchWidgetData(request),
      prepareRequest,
      describeError: (error) =>
        error instanceof WidgetDataValidationError
        || error instanceof WidgetDataScanLimitError
        || error instanceof WidgetDataEncryptionUnavailableError
          ? error.message
          : 'An error occurred while processing your request',
    })
    return NextResponse.json({ results })
  } catch (err) {
    logger.error('Widget batch data request failed', { err })
    return NextResponse.json(
      { error: 'An error occurred while processing your request' },
      { status: 500 },
    )
  }
}

const widgetDataBatchPostDoc: OpenApiMethodDoc = {
  summary: 'Fetch aggregated data for multiple dashboard widgets in one request',
  description:
    'Resolves a batch of widget data requests with a single authentication, RBAC, organization-scope, and database-context setup. Each request is keyed by an opaque widget id and resolved independently, so a failure in one widget does not fail the batch. Every request passes the API interceptors registered on the single widget-data route, so row narrowing declared by other modules applies here as well; a request an interceptor refuses is returned as that entry error.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: widgetDataBatchRequestSchema,
    description: 'A list of id-keyed widget data requests to resolve together.',
  },
  responses: [
    {
      status: 200,
      description: 'Per-widget aggregation results keyed by request id.',
      schema: widgetDataBatchResponseSchema,
    },
  ],
  errors: [
    { status: 400, description: 'Invalid request payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 500, description: 'Internal server error', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Batch widget data aggregation endpoint',
  methods: {
    POST: widgetDataBatchPostDoc,
  },
}
