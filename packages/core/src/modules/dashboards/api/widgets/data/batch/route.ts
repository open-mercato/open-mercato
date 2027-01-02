import { withReadReplica } from '@open-mercato/shared/lib/db/read-routing'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { CacheStrategy } from '@open-mercato/cache'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { buildCrudErrorResponse, isUnresolvedScopeSentinel, resolveAuthorizedMultiOrgScope } from '../../../../lib/authorizedOrgScope'
import {
  buildWidgetDataCachePartitionKey,
  createWidgetDataService,
  type WidgetDataRequest,
  WidgetDataForbiddenError,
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
import type { InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'
import type { AnalyticsRegistry } from '../../../../services/analyticsRegistry'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsTag, dashboardsErrorSchema } from '../../../openapi'
import { widgetDataRequestSchema, widgetDataResponseSchema } from '../schema'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { resolveOptionalBaseCurrencyResolver } from '../../../../lib/optionalBaseCurrency'
import { resolveWeekStartsOnScope } from '../../../../lib/weekStartsOnScope'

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
  let resolved
  try {
    const translate = (!scope || scope.selectionRejected || isUnresolvedScopeSentinel(scope))
      ? (await resolveTranslations()).translate
      : undefined
    resolved = resolveAuthorizedMultiOrgScope({
      scope,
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
  const scopedAuth = resolved.scopedAuth
  const organizationIds = resolved.organizationIds ?? undefined
  const rbacOrganizationId = resolved.selectedOrganizationId

  const rbacService = container.resolve<RbacService>('rbacService')
  const featureCheckCache = new Map<string, Promise<boolean>>()
  const orgAccessCheckCache = new Map<
    string,
    Promise<Awaited<ReturnType<RbacService['resolveFeatureOrganizationAccess']>>>
  >()
  const requestRbacService: Pick<RbacService, 'userHasAllFeatures'> & Partial<Pick<RbacService, 'resolveFeatureOrganizationAccess'>> = {
    userHasAllFeatures(subject, required, checkScope) {
      const key = JSON.stringify([subject, checkScope.tenantId ?? null, checkScope.organizationId ?? null, [...new Set(required)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))])
      let pending = featureCheckCache.get(key)
      if (!pending) {
        pending = rbacService.userHasAllFeatures(subject, required, checkScope).catch((err) => {
          featureCheckCache.delete(key)
          throw err
        })
        featureCheckCache.set(key, pending)
      }
      return pending
    },
    ...(typeof rbacService.resolveFeatureOrganizationAccess === 'function'
      ? {
          resolveFeatureOrganizationAccess(subject, required, input) {
            const key = JSON.stringify([subject, input.tenantId ?? null, [...new Set(required)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))])
            let pending = orgAccessCheckCache.get(key)
            if (!pending) {
              pending = rbacService.resolveFeatureOrganizationAccess(subject, required, input).catch((err) => {
                orgAccessCheckCache.delete(key)
                throw err
              })
              orgAccessCheckCache.set(key, pending)
            }
            return pending
          },
        }
      : {}),
  }
  const userFeatures = await rbacService.getGrantedFeatures(auth.sub, {
    tenantId: resolvedTenantId,
    organizationId: rbacOrganizationId,
  })
  const cachePartitionKey = buildWidgetDataCachePartitionKey({
    actorUserId: auth.sub,
    userFeatures,
    isSuperAdmin: typeof auth.isSuperAdmin === 'boolean' ? auth.isSuperAdmin : null,
  })

  const cache = container.resolve<CacheStrategy>('cache')
  const weekStartsOnScope = await resolveWeekStartsOnScope(container, resolvedTenantId)
  const baseCurrencyResolver = resolveOptionalBaseCurrencyResolver(container)
  const recordReadGuard = resolveRouteRecordReadGuard(container, { request: req, auth: scopedAuth })
  const servicesByOrgScope = new Map<string, ReturnType<typeof createWidgetDataService>>()
  const getServiceForOrgScope = (entityOrganizationIds: string[] | undefined) => {
    const key = entityOrganizationIds === undefined ? '__all__' : entityOrganizationIds.join('\u0000')
    let existing = servicesByOrgScope.get(key)
    if (!existing) {
      existing = createWidgetDataService(
        em,
        { tenantId: resolvedTenantId, organizationIds: entityOrganizationIds, actorUserId: auth.sub, cachePartitionKey, ...weekStartsOnScope },
        analyticsRegistry,
        cache,
        baseCurrencyResolver,
        recordReadGuard,
        {
          rbacService: requestRbacService,
          subject: auth.sub,
          rbacOrganizationId: entityOrganizationIds?.length === 1 ? entityOrganizationIds[0] : rbacOrganizationId,
        },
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
        rbacService: requestRbacService,
        subject: auth.sub,
        tenantId: resolvedTenantId,
        organizationIds,
        rbacOrganizationId,
        requiredFeatures: analyticsRegistry.getRequiredFeatures(entityType),
        legacyFeatureSets: analyticsRegistry.getLegacyRequiredFeatures?.(entityType),
      })
      entityAccessCache.set(entityType, pending)
    }
    return pending
  }

  const checkFeatures = (features: string[]): Promise<boolean> => {
    if (!features.length) return Promise.resolve(true)
    return requestRbacService.userHasAllFeatures(auth.sub, features, {
      tenantId: resolvedTenantId,
      organizationId: rbacOrganizationId,
    })
  }

  try {
    const results = await runWidgetDataBatch(parsed.data.requests as Array<{ id: string; request: WidgetDataRequest }>, {
      getRequiredFeatures: (entityType) => analyticsRegistry.getRequiredFeatures(entityType),
      getLegacyRequiredFeatures: (entityType) => analyticsRegistry.getLegacyRequiredFeatures?.(entityType),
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
        const interceptorContext: InterceptorContext = {
          em,
          container,
          userId: auth.sub,
          tenantId: resolvedTenantId,
          organizationId: effectiveInterceptorOrgId,
          organizationIds: entityOrganizationIds ?? null,
          auth: scopedAuth,
          userFeatures,
          metadata: {
            authenticatedScope: {
              auth: scopedAuth,
              organizationScope: { ...resolved.organizationScope, filterIds: entityOrganizationIds ?? null },
              selectedOrganizationId: entityOrganizationIds?.length === 1 ? entityOrganizationIds[0] : null,
              organizationIds: entityOrganizationIds,
            },
          },
        }
        const intercepted = await runWidgetDataBeforeInterceptors(req, request, interceptorContext)
        if (!intercepted.ok) {
          const message = intercepted.body?.error
          throw new WidgetDataValidationError(typeof message === 'string' && message.length > 0 ? message : 'Forbidden')
        }
        const service = getServiceForOrgScope(entityOrganizationIds)
        return withReadReplica(() => service.fetchWidgetData(intercepted.request), { source: 'api', module: 'dashboards' })
      },

      describeError: (error) =>
        error instanceof WidgetDataForbiddenError
        || error instanceof WidgetDataValidationError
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
    { status: 403, description: 'Missing analytics.view feature', schema: dashboardsErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: dashboardsErrorSchema },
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
