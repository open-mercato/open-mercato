/**
 * @jest-environment node
 */
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const fetchWidgetData = jest.fn()

const em = { fork: jest.fn(() => em) }
const analyticsRegistry = {
  getRequiredFeatures: jest.fn((): string[] | null => null),
  getLegacyRequiredFeatures: jest.fn((): string[][] => []),
}
const rbacService: {
  getGrantedFeatures: jest.Mock
  userHasAllFeatures: jest.Mock
  resolveFeatureOrganizationAccess?: jest.Mock
} = { getGrantedFeatures: jest.fn(async () => []), userHasAllFeatures: jest.fn() }
const cache = {}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'analyticsRegistry') return analyticsRegistry
    if (name === 'cache') return cache
    if (name === 'rbacService') return rbacService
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
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: organizationId, filterIds: [organizationId], tenantId })),
  resolveFeatureScopedOrganizationIds: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/customers/lib/dealStatusVocabulary', () => ({
  resolveDealStatusVocabulary: jest.fn(async () => ({
    vocabulary: { won: ['win', 'won'], lost: ['lost', 'loose'], closed: ['closed'] },
    source: 'default', updatedAt: null,
  })),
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
import { isReadReplicaEligible, registerReadReplicaRouter } from '@open-mercato/shared/lib/db/read-routing'
import {
  buildWidgetDataCachePartitionKey,
  WidgetDataEncryptionUnavailableError,
  WidgetDataForbiddenError,
  WidgetDataScanLimitError,
  WidgetDataValidationError,
} from '../../../../services/widgetDataService'
import { MAX_SET_FILTER_VALUES } from '../schema'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi'
import type { Module } from '@open-mercato/shared/modules/registry'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { interceptors } from '@open-mercato/core/modules/customers/api/interceptors'
import { resolveDealStatusVocabulary } from '@open-mercato/core/modules/customers/lib/dealStatusVocabulary'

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

  test('maps WidgetDataForbiddenError from the service to 403 Forbidden', async () => {
    fetchWidgetData.mockRejectedValue(new WidgetDataForbiddenError('Forbidden'))

    const response = await POST(buildRequest())

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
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

  test('applies server authorization filters separately from the public set-filter limit', async () => {
    const authorizedIds = Array.from({ length: MAX_SET_FILTER_VALUES + 1 }, (_, index) =>
      `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
    )
    const authorizationFilter = { field: 'id', operator: 'in', value: authorizedIds }
    jest.mocked(runApiInterceptorsBefore).mockImplementationOnce(async ({ request }) => ({
      ok: true,
      request,
      metadataByInterceptor: { permittedRows: { [ANALYTICS_WIDGET_SCOPE_FILTER]: authorizationFilter } },
    }))

    const response = await POST(buildSetFilterRequest(2))

    expect(response.status).toBe(200)
    expect(fetchWidgetData).toHaveBeenCalledWith(expect.objectContaining({ filters: [expect.anything(), authorizationFilter] }))
  })

  test('accepts a bound server predicate without exposing raw predicates to clients', async () => {
    const predicate = { sql: 'organization_id = ?', params: [organizationId] }
    jest.mocked(runApiInterceptorsBefore).mockImplementationOnce(async ({ request }) => ({
      ok: true,
      request,
      metadataByInterceptor: { permittedRows: { [ANALYTICS_WIDGET_SCOPE_FILTER]: predicate } },
    }))

    expect((await POST(buildSetFilterRequest(2))).status).toBe(200)
    expect(fetchWidgetData).toHaveBeenLastCalledWith(expect.objectContaining({
      authorizationPredicate: { sql: '(organization_id = ?)', params: [organizationId] },
    }))

    fetchWidgetData.mockClear()
    expect((await POST(buildRequest({
      entityType: 'sales:orders',
      metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
      authorizationPredicate: { sql: 'TRUE', params: [] },
    }))).status).toBe(200)
    expect(fetchWidgetData.mock.calls[0][0]).not.toHaveProperty('authorizationPredicate')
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

  test.each([true, false])('uses the same scope for a legacy grant when its check returns %s', async (allowed) => {
    const primary = ['catalog.products.view']
    const legacy = ['catalog.view']
    analyticsRegistry.getRequiredFeatures.mockReturnValueOnce(primary)
    analyticsRegistry.getLegacyRequiredFeatures.mockReturnValueOnce([legacy])
    rbacService.userHasAllFeatures.mockResolvedValueOnce(false).mockResolvedValueOnce(allowed)

    const response = await POST(buildRequest({ entityType: 'catalog:products', metric: { field: 'id', aggregate: 'count' } }))

    expect(analyticsRegistry.getLegacyRequiredFeatures).toHaveBeenCalledWith('catalog:products')
    expect(rbacService.userHasAllFeatures.mock.calls).toEqual([
      [userId, primary, { tenantId, organizationId }],
      [userId, legacy, { tenantId, organizationId }],
    ])
    expect(response.status).toBe(allowed ? 200 : 403)
    expect(fetchWidgetData).toHaveBeenCalledTimes(allowed ? 1 : 0)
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
      {
        tenantId,
        organizationIds: [],
        actorUserId: userId,
        cachePartitionKey: buildWidgetDataCachePartitionKey({
          actorUserId: userId,
          userFeatures: [],
          isSuperAdmin: undefined,
        }),
      },
      analyticsRegistry,
      cache,
      undefined,
      expect.objectContaining({ isActive: false }),
      { rbacService, subject: userId, rbacOrganizationId: null },
    )
  })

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
        { rbacService, subject: userId, rbacOrganizationId: organizationId },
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
      { rbacService, subject: userId, rbacOrganizationId: siblingOrgId },
    )
  })


  test.each(['eq', 'neq'])('preserves scalar %s arrays without a trusted set predicate', async (operator) => {
    jest.mocked(runApiInterceptorsBefore).mockImplementationOnce(async (args) => {
      const result = await interceptors[0].before!(args.request, args.context)
      return { ok: true, request: { ...args.request, body: result.body ?? args.request.body }, metadataByInterceptor: { vocabulary: result.metadata ?? {} } }
    })
    const filters = [{ field: 'status', operator, value: ['win', ...Array.from({ length: 200 }, (_, index) => `Review ${index}`)] }]
    fetchWidgetData.mockResolvedValue({ value: 1 })
    expect((await POST(buildRequest({ entityType: 'customers:deals', metric: { field: 'id', aggregate: 'count' }, filters }))).status).toBe(200)
    expect(fetchWidgetData.mock.calls[0][0]).toMatchObject({ filters })
    expect(fetchWidgetData.mock.calls[0][0]).not.toHaveProperty('authorizationPredicate')
  })

  test('accepts a full mixed status set through bounded normalization', async () => {
    jest.mocked(runApiInterceptorsBefore).mockImplementationOnce(async (args) => {
      const result = await interceptors[0].before!(args.request, args.context)
      return { ok: true, request: { ...args.request, body: result.body ?? args.request.body }, metadataByInterceptor: { vocabulary: result.metadata ?? {} } }
    })
    const values = ['win', ...Array.from({ length: 199 }, (_, index) => `Review ${index}`)]
    fetchWidgetData.mockResolvedValue({ value: 1 })
    const response = await POST(buildRequest({
      entityType: 'customers:deals', metric: { field: 'id', aggregate: 'count' }, filters: [{ field: 'status', operator: 'in', value: values }],
    }))
    expect(response.status).toBe(200)
    expect(fetchWidgetData).toHaveBeenCalledWith(expect.objectContaining({
      authorizationPredicate: { sql: expect.stringContaining(' OR status IN ('), params: values },
    }))
  })

  test('normalizes a headerless trusted-auth request using the original authenticated scope', async () => {
    const actualAuth = jest.requireActual<typeof import('@open-mercato/shared/lib/auth/server')>('@open-mercato/shared/lib/auth/server')
    const auth = { sub: userId, tenantId, orgId: organizationId, features: ['analytics.view', 'customers.deals.view'] }
    const original = actualAuth.attachTrustedAuthContext(buildRequest({
      entityType: 'customers:deals',
      metric: { field: 'valueAmount', aggregate: 'sum' },
      filters: [{ field: 'status', operator: 'neq', value: 'win' }],
      metadata: { authenticatedScope: { auth: { sub: 'untrusted', tenantId: 'other-tenant' } } },
    }), { auth })
    jest.mocked(getAuthFromRequest).mockImplementationOnce(actualAuth.getAuthFromRequest)
    jest.mocked(runApiInterceptorsBefore).mockImplementationOnce(async (args) => {
      const result = await interceptors[0].before!(args.request, args.context)
      return result.ok
        ? { ok: true, request: { ...args.request, body: result.body ?? args.request.body }, metadataByInterceptor: { vocabulary: result.metadata ?? {} } }
        : { ok: false, statusCode: result.statusCode ?? 400, body: { error: result.message } }
    })

    const response = await POST(original)

    expect(response.status).toBe(200)
    expect(original.headers.has('authorization')).toBe(false)
    expect(original.headers.has('cookie')).toBe(false)
    expect(getAuthFromRequest).toHaveBeenCalledTimes(1)
    expect(getAuthFromRequest).toHaveBeenCalledWith(original)
    expect(runApiInterceptorsBefore).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ metadata: { authenticatedScope: expect.objectContaining({
        auth, organizationIds: [organizationId], organizationScope: expect.objectContaining({ tenantId, filterIds: [organizationId] }),
      }) } }),
    }))
    expect(fetchWidgetData).toHaveBeenCalledWith(expect.objectContaining({
      filters: [{ field: 'status', operator: 'is_not_null' }],
      authorizationPredicate: { sql: expect.stringContaining('NOT ('), params: ['win'] },
    }))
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
})
