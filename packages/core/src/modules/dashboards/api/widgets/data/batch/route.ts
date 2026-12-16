import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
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
import { runWidgetDataBeforeInterceptors } from '../../../../lib/widgetDataInterceptors'
import {
  resolveEntityApprovedOrganizationScope,
  runWidgetDataBatch,
  type EntityOrganizationAccessResult,
} from '../../../../lib/widgetDataBatch'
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

  const rbacService = container.resolve<RbacService>('rbacService')
  const userFeatures = await rbacService.getGrantedFeatures(auth.sub, {
    tenantId,
    organizationId: rbacOrganizationId,
  })
<<<<<<< HEAD
=======
  const cachePartitionKey = buildWidgetDataCachePartitionKey({
    actorUserId: auth.sub,
    userFeatures,
    isSuperAdmin: typeof auth.isSuperAdmin === 'boolean' ? auth.isSuperAdmin : null,
  })

  const cache = container.resolve<CacheStrategy>('cache')
  const weekStartsOnScope = await resolveWeekStartsOnScope(container, tenantId)
  const baseCurrencyResolver = resolveOptionalBaseCurrencyResolver(container)
  const recordReadGuard = resolveRouteRecordReadGuard(container, { request: req, auth })
  const servicesByOrgScope = new Map<string, ReturnType<typeof createWidgetDataService>>()
  const getServiceForOrgScope = (entityOrganizationIds: string[] | undefined) => {
    const key = entityOrganizationIds === undefined ? '__all__' : entityOrganizationIds.join('\u0000')
    let existing = servicesByOrgScope.get(key)
    if (!existing) {
      existing = createWidgetDataService(
        em,
        { tenantId, organizationIds: entityOrganizationIds, actorUserId: auth.sub, cachePartitionKey, ...weekStartsOnScope },
        analyticsRegistry,
        cache,
        baseCurrencyResolver,
        recordReadGuard,
      )
      servicesByOrgScope.set(key, existing)
    }
    return existing
  }

  const isSingleMatchingOrg =
    Array.isArray(organizationIds) &&
    organizationIds.length === 1 &&
    organizationIds[0] === rbacOrganizationId

  const entityAccessCache = new Map<string, Promise<EntityOrganizationAccessResult>>()
  const resolveEntityOrgAccess = (entityType: string): Promise<EntityOrganizationAccessResult> => {
    let pending = entityAccessCache.get(entityType)
    if (!pending) {
      pending = resolveEntityApprovedOrganizationScope({
        em,
        rbacService,
        subject: auth.sub,
        tenantId,
        organizationIds,
        rbacOrganizationId,
        requiredFeatures: analyticsRegistry.getRequiredFeatures(entityType),
        legacyFeatureSets: analyticsRegistry.getLegacyRequiredFeatures?.(entityType),
      })
      entityAccessCache.set(entityType, pending)
    }
    return pending
  }

>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
  const checkFeatures = (features: string[]): Promise<boolean> => {
    if (!features.length) return Promise.resolve(true)
    return rbacService.userHasAllFeatures(auth.sub, features, {
      tenantId,
      organizationId: rbacOrganizationId,
    })
  }

  try {
    const results = await runWidgetDataBatch(parsed.data.requests as Array<{ id: string; request: WidgetDataRequest }>, {
      getRequiredFeatures: (entityType) => analyticsRegistry.getRequiredFeatures(entityType),
      checkFeatures,
      ...(isSingleMatchingOrg
        ? {}
        : { resolveEntityAccess: async (entityType) => (await resolveEntityOrgAccess(entityType)).allowed }),
      fetchOne: async (request) => {
        const entityOrganizationIds = isSingleMatchingOrg
          ? organizationIds
          : (await resolveEntityOrgAccess(request.entityType)).organizationIds
        const effectiveInterceptorOrgId =
          entityOrganizationIds?.length === 1 ? entityOrganizationIds[0] : (rbacOrganizationId ?? '')
        const intercepted = await runWidgetDataBeforeInterceptors(req, request, {
          em,
          container,
          userId: auth.sub,
          tenantId,
<<<<<<< HEAD
          organizationId: rbacOrganizationId ?? '',
=======
          organizationId: effectiveInterceptorOrgId,
          organizationIds: entityOrganizationIds ?? null,
          auth,
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
          userFeatures,
        })
        if (!intercepted.ok) {
          const message = intercepted.body.error
          throw new WidgetDataValidationError(typeof message === 'string' ? message : 'Forbidden')
        }
<<<<<<< HEAD
        return service.fetchWidgetData(intercepted.request)
=======
        const service = getServiceForOrgScope(entityOrganizationIds)
        return withReadReplica(() => service.fetchWidgetData(intercepted.request), { source: 'api', module: 'dashboards' })
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
      },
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
    'Resolves a batch of widget data requests with a single authentication, RBAC, organization-scope, and database-context setup. Each request is keyed by an opaque widget id and resolved independently, so a failure in one widget does not fail the batch.',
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
