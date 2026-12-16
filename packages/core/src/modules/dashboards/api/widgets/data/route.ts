import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { CacheStrategy } from '@open-mercato/cache'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveEntityApprovedOrganizationScope } from '../../../lib/widgetDataBatch'
import {
  createWidgetDataService,
  WidgetDataValidationError,
  WidgetDataScanLimitError,
  WidgetDataEncryptionUnavailableError,
} from '../../../services/widgetDataService'
import type { AnalyticsRegistry } from '../../../services/analyticsRegistry'
import { runWidgetDataBeforeInterceptors } from '../../../lib/widgetDataInterceptors'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsTag, dashboardsErrorSchema } from '../../openapi'
import { widgetDataRequestSchema, widgetDataResponseSchema } from './schema'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveOptionalBaseCurrencyResolver } from '../../../lib/optionalBaseCurrency'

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
  const { organizationIds, rbacOrganizationId } = resolveOrganizationScopeFilter(scope, auth)

<<<<<<< HEAD
  const rbacService = container.resolve<RbacService>('rbacService')
  const canReadEntity = async (entityType: string): Promise<boolean> => {
    const entityFeatures = analyticsRegistry.getRequiredFeatures(entityType)
    if (!entityFeatures?.length) return true
    return rbacService.userHasAllFeatures(auth.sub, entityFeatures, {
      tenantId,
      organizationId: rbacOrganizationId,
    })
  }
  if (!await canReadEntity(parsed.data.entityType)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

=======
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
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
    tenantId,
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
    tenantId,
    organizationId: effectiveRbacOrganizationId,
  })

  const interceptorResult = await runWidgetDataBeforeInterceptors(req, parsed.data, {
    em,
    container,
    userId: auth.sub,
    tenantId,
<<<<<<< HEAD
    organizationId: rbacOrganizationId ?? '',
=======
    organizationId: effectiveRbacOrganizationId ?? '',
    organizationIds: scopedOrganizationIds ?? null,
    auth,
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
    userFeatures,
  })
  if (!interceptorResult.ok) {
    return NextResponse.json(interceptorResult.body, { status: interceptorResult.statusCode })
  }

  const requestData = interceptorResult.request

  try {
    const cache = container.resolve<CacheStrategy>('cache')
    const service = createWidgetDataService(
      em,
<<<<<<< HEAD
      { tenantId, organizationIds },
=======
      { tenantId, organizationIds: scopedOrganizationIds, actorUserId: auth.sub, cachePartitionKey, ...(await resolveWeekStartsOnScope(container, tenantId)) },
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
      analyticsRegistry,
      cache,
      resolveOptionalBaseCurrencyResolver(container),
    )
    const result = await service.fetchWidgetData(requestData)
    return NextResponse.json(result)
  } catch (err) {
    logger.error('Widget data request failed', { err })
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
      description: 'Too many rows to group an encrypted field in application code',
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
