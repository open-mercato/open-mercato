import { withReadReplica } from '@open-mercato/shared/lib/db/read-routing'
import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { CacheStrategy } from '@open-mercato/cache'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { buildCrudErrorResponse, isUnresolvedScopeSentinel, resolveAuthorizedMultiOrgScope } from '../../../lib/authorizedOrgScope'
import { resolveEntityApprovedOrganizationScope } from '../../../lib/widgetDataBatch'
import {
  buildWidgetDataCachePartitionKey,
  createWidgetDataService,
  WidgetDataForbiddenError,
  WidgetDataValidationError,
  WidgetDataScanLimitError,
  WidgetDataEncryptionUnavailableError,
} from '../../../services/widgetDataService'
import type { AnalyticsRegistry } from '../../../services/analyticsRegistry'
import type { InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'
import { runWidgetDataBeforeInterceptors } from '../../../lib/widgetDataInterceptors'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsTag, dashboardsErrorSchema } from '../../openapi'
import { widgetDataRequestSchema, widgetDataResponseSchema } from './schema'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { resolveOptionalBaseCurrencyResolver } from '../../../lib/optionalBaseCurrency'
import { resolveWeekStartsOnScope } from '../../../lib/weekStartsOnScope'

const logger = createLogger('dashboards').child({ component: 'widgets-data' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['analytics.view'] },
}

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

  const parsed = widgetDataRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request payload', issues: parsed.error.issues },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const analyticsRegistry = container.resolve<AnalyticsRegistry>('analyticsRegistry')

  const tenantId = auth.tenantId ?? null
  if (!tenantId) {
    return NextResponse.json({ error: 'Tenant context is required' }, { status: 400 })
  }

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

  const em = (container.resolve('em') as EntityManager).fork({
    clear: true,
    freshEventManager: true,
    useContext: true,
  })

  const rbacService = container.resolve<RbacService>('rbacService')
  const entityOrgAccess = await resolveEntityApprovedOrganizationScope({
    em,
    rbacService,
    subject: auth.sub,
    tenantId: resolvedTenantId,
    organizationIds,
    rbacOrganizationId,
    requiredFeatures: analyticsRegistry.getRequiredFeatures(parsed.data.entityType),
    legacyFeatureSets: analyticsRegistry.getLegacyRequiredFeatures?.(parsed.data.entityType),
  })
  if (!entityOrgAccess.allowed) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const scopedOrganizationIds = entityOrgAccess.organizationIds
  const effectiveRbacOrganizationId =
    scopedOrganizationIds?.length === 1 ? scopedOrganizationIds[0] : rbacOrganizationId

  const userFeatures = await rbacService.getGrantedFeatures(auth.sub, {
    tenantId: resolvedTenantId,
    organizationId: effectiveRbacOrganizationId,
  })

  const interceptorContext: InterceptorContext = {
    em,
    container,
    userId: auth.sub,
    tenantId: resolvedTenantId,
    organizationId: effectiveRbacOrganizationId ?? '',
    organizationIds: scopedOrganizationIds ?? null,
    auth: scopedAuth,
    userFeatures,
    metadata: {
      authenticatedScope: {
        auth: scopedAuth,
        organizationScope: { ...resolved.organizationScope, filterIds: scopedOrganizationIds ?? null },
        selectedOrganizationId: scopedOrganizationIds?.length === 1 ? scopedOrganizationIds[0] : null,
        organizationIds: scopedOrganizationIds,
      },
    },
  }
  const interceptorResult = await runWidgetDataBeforeInterceptors(req, parsed.data, interceptorContext)
  if (!interceptorResult.ok) {
    return NextResponse.json(interceptorResult.body, { status: interceptorResult.statusCode })
  }

  const requestData = interceptorResult.request

  try {
    const cache = container.resolve<CacheStrategy>('cache')
    const cachePartitionKey = buildWidgetDataCachePartitionKey({
      actorUserId: auth.sub,
      userFeatures,
      isSuperAdmin: typeof auth.isSuperAdmin === 'boolean' ? auth.isSuperAdmin : null,
    })
    const service = createWidgetDataService(
      em,
      { tenantId: resolvedTenantId, organizationIds: scopedOrganizationIds, actorUserId: auth.sub, cachePartitionKey, ...(await resolveWeekStartsOnScope(container, resolvedTenantId)) },
      analyticsRegistry,
      cache,
      resolveOptionalBaseCurrencyResolver(container),
      resolveRouteRecordReadGuard(container, { request: req, auth: scopedAuth }),
      {
        rbacService,
        subject: auth.sub,
        rbacOrganizationId: effectiveRbacOrganizationId,
      },
    )
    const result = await withReadReplica(() => service.fetchWidgetData(requestData), { source: 'api', module: 'dashboards' })
    return NextResponse.json(result)
  } catch (err) {
    logger.error('Widget data request failed', { err })
    if (err instanceof WidgetDataForbiddenError) {
      return NextResponse.json({ error: err.message }, { status: 403 })
    }
    if (err instanceof WidgetDataValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    // The dataset is too large to group in application code; surface why rather than a masked 500.
    if (err instanceof WidgetDataScanLimitError) {
      return NextResponse.json({ error: err.message }, { status: 422 })
    }
    // Encryption is configured but currently unresolvable. Refusing the request keeps ciphertext and
    // silently-wrong buckets out of the response, and 503 tells the client it is worth retrying.
    if (err instanceof WidgetDataEncryptionUnavailableError) {
      return NextResponse.json({ error: err.message }, { status: 503 })
    }
    return NextResponse.json(
      { error: 'An error occurred while processing your request' },
      { status: 500 },
    )
  }
}

const widgetDataPostDoc: OpenApiMethodDoc = {
  summary: 'Fetch aggregated data for dashboard widgets',
  description:
    'Executes an aggregation query against the specified entity type and returns the result. Supports date range filtering, grouping, and period-over-period comparison.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: widgetDataRequestSchema,
    description: 'Widget data request configuration specifying entity type, metric, filters, and grouping.',
  },
  responses: [
    {
      status: 200,
      description: 'Aggregated data for the widget.',
      schema: widgetDataResponseSchema,
    },
  ],
  errors: [
    { status: 400, description: 'Invalid request payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    {
      status: 422,
      description: 'Selected organization is no longer available or too many rows to group an encrypted field in application code',
      schema: dashboardsErrorSchema,
    },
    { status: 403, description: 'Missing analytics.view feature', schema: dashboardsErrorSchema },
    { status: 500, description: 'Internal server error', schema: dashboardsErrorSchema },
    {
      status: 503,
      description: 'Encryption is configured but the group source cannot currently be resolved',
      schema: dashboardsErrorSchema,
    },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Widget data aggregation endpoint',
  methods: {
    POST: widgetDataPostDoc,
  },
}
