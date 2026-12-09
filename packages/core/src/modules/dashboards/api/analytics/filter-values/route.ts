import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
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
import { resolveOptionalBaseCurrencyResolver } from '../../../lib/optionalBaseCurrency'

const logger = createLogger('dashboards').child({ component: 'analytics-filter-values' })

const MAX_ENTITY_TYPES = 10
const WIDGET_DATA_ROUTE_PATH = 'dashboards/widgets/data'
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

type RbacFeatureService = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string; organizationId?: string | null },
  ) => Promise<boolean>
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

  const parsed = filterValuesRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request payload', issues: parsed.error.issues }, { status: 400 })
  }

  const tenantId = auth.tenantId ?? null
  if (!tenantId) {
    return NextResponse.json({ error: 'Tenant context is required' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const analyticsRegistry = container.resolve<AnalyticsRegistry>('analyticsRegistry')
  const rbacService = container.resolve<RbacFeatureService>('rbacService')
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
    const userFeatures = Array.isArray(auth.features)
      ? auth.features.filter((value): value is string => typeof value === 'string')
      : []
    const headers: Record<string, string> = {}
    req.headers.forEach((value, key) => {
      headers[key] = value
    })

    const fetchGroups = async (request: WidgetDataRequest): Promise<WidgetDataResponse> => {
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
      if (!intercepted.ok) return EMPTY_GROUPS
      return service.fetchWidgetData((intercepted.request.body ?? request) as WidgetDataRequest)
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
      return NextResponse.json({ error: err.message }, { status: 503 })
    }
    return NextResponse.json({ error: 'An error occurred while processing your request' }, { status: 500 })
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
