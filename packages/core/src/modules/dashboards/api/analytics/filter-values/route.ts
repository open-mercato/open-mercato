import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { dashboardsErrorSchema, dashboardsTag } from '../../openapi'
import type { AnalyticsRegistry } from '../../../services/analyticsRegistry'
import {
  createWidgetDataService,
  type WidgetDataRequest,
  type WidgetDataResponse,
  WidgetDataEncryptionUnavailableError,
  WidgetDataScanLimitError,
  WidgetDataValidationError,
} from '../../../services/widgetDataService'
import { collectFilterValues } from '../../../lib/filterValues'
import { resolveEntityFeatureAccess } from '../../../lib/widgetDataBatch'
import { runWidgetDataBeforeInterceptors } from '../../../lib/widgetDataInterceptors'
import { resolveOptionalBaseCurrencyResolver } from '../../../lib/optionalBaseCurrency'
import { dashboardsErrorResponse, reportDashboardsError } from '../../../lib/apiErrors'

const logger = createLogger('dashboards').child({ component: 'analytics-filter-values' })

const MAX_ENTITY_TYPES = 10
const EMPTY_GROUPS: WidgetDataResponse = {
  value: null,
  data: [],
  metadata: { fetchedAt: new Date(0).toISOString(), recordCount: 0 },
}

export const filterValuesRequestSchema = z
  .object({
    entityTypes: z.array(z.string().min(1).max(120)).min(1).max(MAX_ENTITY_TYPES),
    dimension: z.string().min(1).max(120).optional(),
    filterId: z.string().min(1).max(120).optional(),
    search: z.string().max(100).optional(),
  })
  .refine((value) => (value.dimension === undefined) !== (value.filterId === undefined), {
    message: 'Provide exactly one of dimension and filterId',
    path: ['dimension'],
  })

export const filterValuesResponseSchema = z.object({
  items: z.array(z.object({ value: z.string(), label: z.string() })),
  truncated: z.boolean(),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['analytics.view'] },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return await dashboardsErrorResponse('api.errors.invalidJson', 'Invalid JSON body', 400)
  }

  const parsed = filterValuesRequestSchema.safeParse(body)
  if (!parsed.success) {
    return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid request payload', 400, { issues: parsed.error.issues })
  }

  const tenantId = auth.tenantId ?? null
  if (!tenantId) {
    return await dashboardsErrorResponse('dashboards.errors.tenant_required', 'Tenant context is required', 400)
  }

  const container = await createRequestContainer()
  const analyticsRegistry = container.resolve<AnalyticsRegistry>('analyticsRegistry')
  const rbacService = container.resolve<RbacService>('rbacService')
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const { organizationIds, rbacOrganizationId } = resolveOrganizationScopeFilter(scope, auth)

  const knownEntityTypes = parsed.data.entityTypes.filter((entityType) => analyticsRegistry.isValidEntityType(entityType))
  const access = await resolveEntityFeatureAccess(
    knownEntityTypes,
    (entityType) => analyticsRegistry.getRequiredFeatures(entityType),
    (features) => {
      if (features.length === 0) return Promise.resolve(true)
      return rbacService.userHasAllFeatures(auth.sub, features, { tenantId, organizationId: rbacOrganizationId })
    },
  )
  const readableEntityTypes = knownEntityTypes.filter((entityType) => access.get(entityType) !== false)

  const em = (container.resolve('em') as EntityManager).fork({
    clear: true,
    freshEventManager: true,
    useContext: true,
  })

  try {
    const cache = container.resolve<CacheStrategy>('cache')
    const service = createWidgetDataService(
      em,
      { tenantId, organizationIds },
      analyticsRegistry,
      cache,
      resolveOptionalBaseCurrencyResolver(container),
    )
    const userFeatures = await rbacService.getGrantedFeatures(auth.sub, { tenantId, organizationId: rbacOrganizationId })

    const fetchGroups = async (request: WidgetDataRequest): Promise<WidgetDataResponse> => {
      const intercepted = await runWidgetDataBeforeInterceptors(req, request, {
        em,
        container,
        userId: auth.sub,
        tenantId,
        organizationId: rbacOrganizationId ?? '',
        organizationIds: organizationIds ?? null,
        auth,
        userFeatures,
      })
      if (!intercepted.ok) return EMPTY_GROUPS
      return service.fetchWidgetData(intercepted.request)
    }

    const result = await collectFilterValues({
      registry: analyticsRegistry,
      entityTypes: readableEntityTypes,
      dimension: parsed.data.dimension,
      filterId: parsed.data.filterId,
      search: parsed.data.search,
      fetchGroups,
    })
    return NextResponse.json(result)
  } catch (err) {
    logger.error('Filter values request failed', { err })
    if (err instanceof WidgetDataValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    if (err instanceof WidgetDataScanLimitError) {
      return NextResponse.json({ error: err.message }, { status: 422 })
    }
    if (err instanceof WidgetDataEncryptionUnavailableError) {
      return await dashboardsErrorResponse('api.errors.serviceUnavailable', 'Service temporarily unavailable. Please try again in a moment.', 503)
    }
    reportDashboardsError(err, 'filter_values.failed')
    return await dashboardsErrorResponse('api.errors.internalMessage', 'An error occurred while processing your request', 500)
  }
}

const filterValuesPostDoc: OpenApiMethodDoc = {
  summary: 'List the values a dashboard filter can offer',
  description:
    'Returns the most frequent values of a declared analytics filter field, for one shared dimension across several entity types or for one filter field of an entity. Values are read through the widget data service and the interceptors of the widget data route, so tenant scope, organization scope, row narrowing and label resolution match a group-by on the same field. Entity types the caller may not read are left out. At most 100 items are returned, ordered by label.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: filterValuesRequestSchema,
    description: 'Entity types to read and exactly one of a view filter dimension or a filter field id.',
  },
  responses: [{ status: 200, description: 'Values available to the caller.', schema: filterValuesResponseSchema }],
  errors: [
    { status: 400, description: 'Invalid request payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing analytics.view feature', schema: dashboardsErrorSchema },
    { status: 422, description: 'Too many rows to group an encrypted field', schema: dashboardsErrorSchema },
    { status: 503, description: 'Encryption is configured but unavailable', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard filter values endpoint',
  methods: {
    POST: filterValuesPostDoc,
  },
}
