/**
 * @jest-environment node
 */
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const fetchWidgetData = jest.fn()

const em = { fork: jest.fn(() => em) }
<<<<<<< HEAD
const analyticsRegistry = { getRequiredFeatures: jest.fn(() => null) }
=======
const analyticsRegistry = {
  getRequiredFeatures: jest.fn((): string[] | null => null),
  getLegacyRequiredFeatures: jest.fn((): string[][] => []),
}
const rbacService: {
  getGrantedFeatures: jest.Mock
  userHasAllFeatures: jest.Mock
  resolveFeatureOrganizationAccess?: jest.Mock
} = { getGrantedFeatures: jest.fn(async () => []), userHasAllFeatures: jest.fn() }
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
const cache = {}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'analyticsRegistry') return analyticsRegistry
    if (name === 'cache') return cache
    if (name === 'rbacService') return { getGrantedFeatures: jest.fn(async () => []) }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: organizationId, features: [] })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: organizationId })),
  resolveFeatureScopedOrganizationIds: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => ({
  runApiInterceptorsBefore: jest.fn(async ({ request }: { request: { body: unknown } }) => ({
    ok: true,
    request: { body: request.body },
  })),
}))

jest.mock('../../../../services/widgetDataService', () => ({
  ...jest.requireActual('../../../../services/widgetDataService'),
  createWidgetDataService: jest.fn(() => ({ fetchWidgetData })),
}))

import { POST, openApi } from '../route'
import {
  WidgetDataEncryptionUnavailableError,
  WidgetDataScanLimitError,
  WidgetDataValidationError,
} from '../../../../services/widgetDataService'
import { MAX_SET_FILTER_VALUES } from '../schema'
import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi'
import type { Module } from '@open-mercato/shared/modules/registry'

type OpenApiSchemaNode = {
  type?: string
  enum?: string[]
  maxItems?: number
  minItems?: number
  properties?: Record<string, OpenApiSchemaNode>
  items?: OpenApiSchemaNode
  oneOf?: OpenApiSchemaNode[]
}

type OpenApiOperationNode = {
  requestBody?: {
    content?: Record<string, { schema?: OpenApiSchemaNode }>
  }
}

function buildRequest(body?: Record<string, unknown>): Request {
  return new Request('http://localhost/api/dashboards/widgets/data', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      body ?? {
        entityType: 'sales:orders',
        metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
        groupBy: { field: 'shippingAddressSnapshot.region', limit: 5 },
      },
    ),
  })
}

describe('widget data route error mapping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    analyticsRegistry.getRequiredFeatures.mockReturnValue(null)
  })

  test('reports why an encrypted group source could not be aggregated', async () => {
    fetchWidgetData.mockRejectedValue(
      new WidgetDataScanLimitError('Too many rows to group encrypted field shippingAddressSnapshot.region (limit 20000)'),
    )

    const response = await POST(buildRequest())

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({
      error: 'Too many rows to group encrypted field shippingAddressSnapshot.region (limit 20000)',
    })
  })

  test('reports an unresolvable encryption stack as a retryable 503', async () => {
    fetchWidgetData.mockRejectedValue(
      new WidgetDataEncryptionUnavailableError(
        'Cannot group encrypted field shippingAddressSnapshot.region: tenant encryption key is unavailable',
      ),
    )

    const response = await POST(buildRequest())

    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body).toEqual({
      error: 'Cannot group encrypted field shippingAddressSnapshot.region: tenant encryption key is unavailable',
    })
    expect(JSON.stringify(body)).not.toContain(':v1')
  })

  test('keeps validation errors on 400', async () => {
    fetchWidgetData.mockRejectedValue(new WidgetDataValidationError('Invalid groupBy field: nope'))

    const response = await POST(buildRequest())

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Invalid groupBy field: nope' })
  })

  // The payload is valid in every respect except the null filter value, so the 400 can only come
  // from that filter. Before the boundary rejected it, `column IN (NULL)` evaluated to SQL NULL
  // for every row and the aggregation returned zero rows with no error (#4821 review).
  test('refuses a null set filter value at the boundary instead of aggregating zero rows', async () => {
    const response = await POST(
      buildRequest({
        entityType: 'sales:orders',
        metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
        filters: [{ field: 'status', operator: 'in', value: null }],
      }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid request payload')
    expect(Array.isArray(body.issues)).toBe(true)
    expect(fetchWidgetData).not.toHaveBeenCalled()
  })

  test('masks unexpected failures as a 500', async () => {
    fetchWidgetData.mockRejectedValue(new Error('connection terminated with an internal detail'))

    const response = await POST(buildRequest())

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({
      error: 'An error occurred while processing your request',
    })
  })
})

describe('widget data set filter bound (#4852)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    analyticsRegistry.getRequiredFeatures.mockReturnValue(null)
    fetchWidgetData.mockResolvedValue({
      value: 0,
      data: [],
      metadata: { fetchedAt: '2026-08-02T00:00:00.000Z', recordCount: 0 },
    })
  })

  function buildSetFilterRequest(memberCount: number): Request {
    return buildRequest({
      entityType: 'sales:orders',
      metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
      filters: [
        {
          field: 'status',
          operator: 'in',
          value: Array.from({ length: memberCount }, (_, index) => `status-${index}`),
        },
      ],
    })
  }

  test('rejects an oversized set filter with a 400 that names the offending filter', async () => {
    const response = await POST(buildSetFilterRequest(MAX_SET_FILTER_VALUES + 1))

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid request payload')
    expect(body.issues[0].path).toEqual(['filters', 0, 'value'])
    expect(fetchWidgetData).not.toHaveBeenCalled()
  })

  test('passes a set filter at the limit through to the aggregation untruncated', async () => {
    const response = await POST(buildSetFilterRequest(MAX_SET_FILTER_VALUES))

    expect(response.status).toBe(200)
    expect(fetchWidgetData).toHaveBeenCalledTimes(1)
    expect(fetchWidgetData.mock.calls[0][0].filters[0].value).toHaveLength(MAX_SET_FILTER_VALUES)
  })

  test('publishes the bound in the generated OpenAPI schema so integrators can discover it', () => {
    const modules: Module[] = [
      {
        id: 'dashboards',
        apis: [
          {
            path: '/dashboards/widgets/data',
            metadata: { POST: { requireAuth: true } },
            handlers: { POST },
            docs: openApi,
          },
        ],
      },
    ]

    const doc = buildOpenApiDocument(modules)
    const post = doc.paths['/dashboards/widgets/data']?.post as unknown as OpenApiOperationNode
    const bodySchema = post.requestBody?.content?.['application/json']?.schema
    const filterSchema = bodySchema?.properties?.filters?.items
    const setFilterBranch = (filterSchema?.oneOf ?? []).find(
      (branch) => branch.properties?.value?.type === 'array',
    )

    expect(setFilterBranch?.properties?.operator?.enum).toEqual(['in', 'not_in'])
    expect(setFilterBranch?.properties?.value?.maxItems).toBe(MAX_SET_FILTER_VALUES)
    expect(setFilterBranch?.properties?.value?.minItems).toBeUndefined()
  })
})

describe('widget data organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    analyticsRegistry.getRequiredFeatures.mockReturnValue(null)
    fetchWidgetData.mockResolvedValue({
      value: 0,
      data: [],
      metadata: { fetchedAt: '2026-10-04T00:00:00.000Z', recordCount: 0 },
    })
  })

  test('passes an explicit empty scope through as deny-all instead of using auth.orgId', async () => {
    const { resolveOrganizationScopeForRequest } = jest.requireMock(
      '@open-mercato/core/modules/directory/utils/organizationScope',
    ) as { resolveOrganizationScopeForRequest: jest.Mock }
    const { createWidgetDataService } = jest.requireMock(
      '../../../../services/widgetDataService',
    ) as { createWidgetDataService: jest.Mock }
    resolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })

    const response = await POST(buildRequest())

    expect(response.status).toBe(200)
    expect(createWidgetDataService).toHaveBeenCalledWith(
      em,
      { tenantId, organizationIds: [] },
      analyticsRegistry,
      cache,
      undefined,
    )
  })
<<<<<<< HEAD
=======

  test('passes trusted actor identity and policy partition key into WidgetDataService (#10337)', async () => {
    const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
      getAuthFromRequest: jest.Mock
    }
    const { createWidgetDataService } = jest.requireMock(
      '../../../../services/widgetDataService',
    ) as { createWidgetDataService: jest.Mock }
    const managerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const employeeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

    getAuthFromRequest.mockResolvedValueOnce({ sub: managerId, tenantId, orgId: organizationId, features: [] })
    rbacService.getGrantedFeatures.mockResolvedValueOnce(['analytics.view', 'staff.time_entries.view_all'])
    await POST(buildRequest())

    getAuthFromRequest.mockResolvedValueOnce({ sub: employeeId, tenantId, orgId: organizationId, features: [] })
    rbacService.getGrantedFeatures.mockResolvedValueOnce(['analytics.view'])
    await POST(buildRequest())

    const managerScope = createWidgetDataService.mock.calls[0][1]
    const employeeScope = createWidgetDataService.mock.calls[1][1]
    expect(managerScope.actorUserId).toBe(managerId)
    expect(employeeScope.actorUserId).toBe(employeeId)
    expect(managerScope.cachePartitionKey).not.toBe(employeeScope.cachePartitionKey)
  })

  test('narrows multi-org and all-orgs requests to entity-approved organizations via resolveFeatureScopedOrganizationIds', async () => {
    const siblingOrgId = '44444444-4444-4444-8444-444444444444'
    const {
      resolveOrganizationScopeForRequest,
      resolveFeatureScopedOrganizationIds,
    } = jest.requireMock('@open-mercato/core/modules/directory/utils/organizationScope') as {
      resolveOrganizationScopeForRequest: jest.Mock
      resolveFeatureScopedOrganizationIds: jest.Mock
    }
    const { createWidgetDataService } = jest.requireMock(
      '../../../../services/widgetDataService',
    ) as { createWidgetDataService: jest.Mock }

    rbacService.resolveFeatureOrganizationAccess = jest.fn()
    try {
      analyticsRegistry.getRequiredFeatures.mockReturnValue(['sales.orders.view'])
      resolveOrganizationScopeForRequest.mockResolvedValueOnce({
        selectedId: null,
        filterIds: [organizationId, siblingOrgId],
        allowedIds: [organizationId, siblingOrgId],
        tenantId,
      })
      resolveFeatureScopedOrganizationIds.mockResolvedValueOnce([organizationId])

      const response = await POST(buildRequest())
      expect(response.status).toBe(200)
      expect(resolveFeatureScopedOrganizationIds).toHaveBeenCalledWith(expect.objectContaining({
        subject: userId,
        tenantId,
        organizationIds: [organizationId, siblingOrgId],
        requiredFeatures: ['sales.orders.view'],
      }))
      expect(createWidgetDataService).toHaveBeenLastCalledWith(
        em,
        expect.objectContaining({ organizationIds: [organizationId] }),
        analyticsRegistry,
        cache,
        undefined,
        expect.anything(),
      )
      expect(runApiInterceptorsBefore).toHaveBeenLastCalledWith(expect.objectContaining({
        context: expect.objectContaining({
          organizationId,
          organizationIds: [organizationId],
        }),
      }))

      // All-orgs scope (filterIds: null) returning no approved orgs -> 403 Forbidden
      resolveOrganizationScopeForRequest.mockResolvedValueOnce({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId,
      })
      resolveFeatureScopedOrganizationIds.mockResolvedValueOnce([])
      fetchWidgetData.mockClear()

      const denied = await POST(buildRequest())
      expect(denied.status).toBe(403)
      expect(fetchWidgetData).not.toHaveBeenCalled()
    } finally {
      delete rbacService.resolveFeatureOrganizationAccess
    }
  })

  test('falls back to per-organization feature checks when resolveFeatureOrganizationAccess is unavailable', async () => {
    const siblingOrgId = '44444444-4444-4444-8444-444444444444'
    const { resolveOrganizationScopeForRequest } = jest.requireMock(
      '@open-mercato/core/modules/directory/utils/organizationScope',
    ) as { resolveOrganizationScopeForRequest: jest.Mock }
    const { createWidgetDataService } = jest.requireMock(
      '../../../../services/widgetDataService',
    ) as { createWidgetDataService: jest.Mock }

    analyticsRegistry.getRequiredFeatures.mockReturnValue(['sales.orders.view'])
    resolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [organizationId, siblingOrgId],
      allowedIds: [organizationId, siblingOrgId],
      tenantId,
    })
    rbacService.userHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId: string | null }) =>
        scope.organizationId === siblingOrgId,
    )

    const response = await POST(buildRequest())
    expect(response.status).toBe(200)
    expect(createWidgetDataService).toHaveBeenLastCalledWith(
      em,
      expect.objectContaining({ organizationIds: [siblingOrgId] }),
      analyticsRegistry,
      cache,
      undefined,
      expect.anything(),
    )
  })
})

describe('widget data read-replica routing', () => {
  afterEach(() => {
    registerReadReplicaRouter(undefined)
  })

  test('aggregates inside a replica-eligible api scope', async () => {
    jest.clearAllMocks()
    analyticsRegistry.getRequiredFeatures.mockReturnValue(null)
    const routedModules: Array<string | undefined> = []
    registerReadReplicaRouter({ allowsSource: (source) => source === 'api', replicaAvailability: (module) => { routedModules.push(module); return 'available' } })
    let eligible: boolean | undefined
    fetchWidgetData.mockImplementation(async () => {
      eligible = isReadReplicaEligible()
      return { value: 1, data: [], metadata: { fetchedAt: '2026-12-08T00:00:00.000Z', recordCount: 1 } }
    })
    const response = await POST(buildRequest())
    expect(response.status).toBe(200)
    expect(eligible).toBe(true)
    expect(new Set(routedModules)).toEqual(new Set(['dashboards']))
  })
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
})
