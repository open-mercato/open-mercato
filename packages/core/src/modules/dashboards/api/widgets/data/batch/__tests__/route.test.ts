/**
 * @jest-environment node
 */
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const fetchWidgetData = jest.fn()
const mockBeforeInterceptors = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => ({
  runApiInterceptorsBefore: (input: unknown) => mockBeforeInterceptors(input),
}))

const em = { fork: jest.fn(() => em) }
const analyticsRegistry = { getRequiredFeatures: jest.fn(() => null) }
const rbacService = { userHasAllFeatures: jest.fn(async () => true), getGrantedFeatures: jest.fn(async () => []) }
const cache = {}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'analyticsRegistry') return analyticsRegistry
    if (name === 'rbacService') return rbacService
    if (name === 'cache') return cache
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
}))

jest.mock('../../../../../services/widgetDataService', () => ({
  ...jest.requireActual('../../../../../services/widgetDataService'),
  createWidgetDataService: jest.fn(() => ({ fetchWidgetData })),
}))

import { POST } from '../route'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import {
  buildWidgetDataCachePartitionKey,
  WidgetDataEncryptionUnavailableError,
  WidgetDataScanLimitError,
  WidgetDataValidationError,
} from '../../../../../services/widgetDataService'

type BatchResult = { id: string; ok: boolean; data?: unknown; error?: string }

const regionRequest = {
  entityType: 'sales:orders',
  metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
  groupBy: { field: 'shippingAddressSnapshot.region', limit: 5 },
}

function buildRequest(ids: string[] = ['region', 'status']): Request {
  return new Request('http://localhost/api/dashboards/widgets/data/batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requests: ids.map((id) => ({ id, request: regionRequest })),
    }),
  })
}

async function readResults(response: Response): Promise<BatchResult[]> {
  const body = (await response.json()) as { results?: BatchResult[] }
  return body.results ?? []
}

describe('widget data batch route error mapping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockBeforeInterceptors.mockImplementation(async ({ request }) => ({ ok: true, request }))
    analyticsRegistry.getRequiredFeatures.mockReturnValue(null)
    rbacService.userHasAllFeatures.mockResolvedValue(true)
  })

  test('returns successful widget data per request id', async () => {
    fetchWidgetData.mockResolvedValue({
      value: 300.5,
      data: [{ groupKey: 'Mazowieckie', value: 300.5 }],
      metadata: { fetchedAt: new Date().toISOString(), recordCount: 1 },
    })

    const response = await POST(buildRequest(['region']))
    const results = await readResults(response)

    expect(response.status).toBe(200)
    expect(results).toHaveLength(1)
    expect(results[0]).toEqual(expect.objectContaining({ id: 'region', ok: true }))
  })

  test('applies the single-widget before-interceptors to every batch item', async () => {
    const scopedFilters = [{ field: 'ownerId', operator: 'eq', value: userId }]
    mockBeforeInterceptors.mockImplementationOnce(async ({ request }) => ({
      ok: true, request: { ...request, body: { ...request.body, filters: scopedFilters } },
    }))
    mockBeforeInterceptors.mockResolvedValueOnce({ ok: false, statusCode: 403, body: { error: 'Forbidden' } })
    fetchWidgetData.mockResolvedValue({ value: 0, data: [] })

    const results = await readResults(await POST(buildRequest()))
    expect(mockBeforeInterceptors).toHaveBeenCalledWith(expect.objectContaining({
      routePath: 'dashboards/widgets/data',
      context: expect.objectContaining({ userId, tenantId }),
    }))
    expect(fetchWidgetData).toHaveBeenCalledTimes(1)
    expect(fetchWidgetData).toHaveBeenCalledWith(expect.objectContaining({ filters: scopedFilters }))
    expect(results[1]).toEqual({ id: 'status', ok: false, error: 'Forbidden' })
  })

  test('refuses an interceptor result that changes the authorized analytics entity', async () => {
    mockBeforeInterceptors.mockImplementationOnce(async ({ request }) => ({
      ok: true, request: { ...request, body: { ...request.body, entityType: 'staff:staff_time_entries' } },
    }))
    const results = await readResults(await POST(buildRequest(['region'])))

    expect(results).toEqual([{ id: 'region', ok: false, error: 'Invalid widget data request' }])
    expect(fetchWidgetData).not.toHaveBeenCalled()
  })

  test('surfaces the encrypted-scan limit reason instead of a masked message', async () => {
    fetchWidgetData.mockRejectedValue(
      new WidgetDataScanLimitError(
        'Too many rows to group encrypted field shippingAddressSnapshot.region (limit 20000)',
      ),
    )

    const results = await readResults(await POST(buildRequest(['region'])))

    expect(results[0]).toEqual({
      id: 'region',
      ok: false,
      error: 'Too many rows to group encrypted field shippingAddressSnapshot.region (limit 20000)',
    })
  })

  test('surfaces an unresolvable encryption stack per request', async () => {
    fetchWidgetData.mockRejectedValue(
      new WidgetDataEncryptionUnavailableError(
        'Cannot group encrypted field shippingAddressSnapshot.region: tenant encryption key is unavailable',
      ),
    )

    const results = await readResults(await POST(buildRequest(['region'])))

    expect(results[0]).toEqual({
      id: 'region',
      ok: false,
      error:
        'Cannot group encrypted field shippingAddressSnapshot.region: tenant encryption key is unavailable',
    })
    // A failed encrypted grouping must not fall back to a payload carrying ciphertext.
    expect(JSON.stringify(results)).not.toContain(':v1')
  })

  test('keeps validation errors readable and unexpected errors masked', async () => {
    fetchWidgetData
      .mockRejectedValueOnce(new WidgetDataValidationError('Invalid groupBy field: nope'))
      .mockRejectedValueOnce(new Error('connection terminated with an internal detail'))

    const results = await readResults(await POST(buildRequest(['invalid', 'boom'])))

    expect(results).toEqual([
      { id: 'invalid', ok: false, error: 'Invalid groupBy field: nope' },
      { id: 'boom', ok: false, error: 'An error occurred while processing your request' },
    ])
  })

  test('rejects a request without a tenant scope', async () => {
    const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
      getAuthFromRequest: jest.Mock
    }
    getAuthFromRequest.mockResolvedValueOnce({ sub: userId, tenantId: null, orgId: organizationId, features: [] })

    const response = await POST(buildRequest(['region']))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Tenant context is required' })
    expect(fetchWidgetData).not.toHaveBeenCalled()
  })

  test('passes an explicit empty scope through as deny-all instead of using auth.orgId', async () => {
    const { resolveOrganizationScopeForRequest } = jest.requireMock(
      '@open-mercato/core/modules/directory/utils/organizationScope',
    ) as { resolveOrganizationScopeForRequest: jest.Mock }
    const { createWidgetDataService } = jest.requireMock(
      '../../../../../services/widgetDataService',
    ) as { createWidgetDataService: jest.Mock }
    resolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })
    fetchWidgetData.mockResolvedValue({
      value: 0,
      data: [],
      metadata: { fetchedAt: '2026-10-04T00:00:00.000Z', recordCount: 0 },
    })

    const response = await POST(buildRequest(['region']))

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
    )
  })

  test('passes actor identity and policy partition key into batch WidgetDataService and isolates mixed interceptor outcomes (#10337)', async () => {
    const { createWidgetDataService } = jest.requireMock(
      '../../../../../services/widgetDataService',
    ) as { createWidgetDataService: jest.Mock }
    rbacService.getGrantedFeatures.mockResolvedValueOnce(['analytics.view', 'sales.orders.view'])
    const permittedPredicate = { sql: 'owner_id = ?', params: [userId] }
    mockBeforeInterceptors
      .mockImplementationOnce(async ({ request }) => ({
        ok: true,
        request,
        metadataByInterceptor: { scope: { [ANALYTICS_WIDGET_SCOPE_FILTER]: permittedPredicate } },
      }))
      .mockResolvedValueOnce({ ok: false, statusCode: 403, body: {} })
      .mockImplementationOnce(async ({ request }) => ({
        ok: true,
        request,
      }))
    fetchWidgetData
      .mockResolvedValueOnce({ value: 42, data: [], metadata: { fetchedAt: '2026-12-10T00:00:00.000Z', recordCount: 1 } })
      .mockResolvedValueOnce({ value: 99, data: [], metadata: { fetchedAt: '2026-12-10T00:00:00.000Z', recordCount: 1 } })

    const response = await POST(buildRequest(['scoped-ok', 'denied', 'open-ok']))
    const results = await readResults(response)

    expect(response.status).toBe(200)
    expect(createWidgetDataService).toHaveBeenCalledWith(
      em,
      expect.objectContaining({
        tenantId,
        organizationIds: [organizationId],
        actorUserId: userId,
        cachePartitionKey: buildWidgetDataCachePartitionKey({
          actorUserId: userId,
          userFeatures: ['analytics.view', 'sales.orders.view'],
          isSuperAdmin: undefined,
        }),
      }),
      analyticsRegistry,
      cache,
      undefined,
      expect.objectContaining({ isActive: false }),
    )
    expect(fetchWidgetData).toHaveBeenCalledTimes(2)
    expect(fetchWidgetData).toHaveBeenNthCalledWith(1, expect.objectContaining({
      authorizationPredicate: { sql: '(owner_id = ?)', params: [userId] },
    }))
    expect(results).toEqual([
      expect.objectContaining({ id: 'scoped-ok', ok: true, data: expect.objectContaining({ value: 42 }) }),
      { id: 'denied', ok: false, error: 'Forbidden' },
      expect.objectContaining({ id: 'open-ok', ok: true, data: expect.objectContaining({ value: 99 }) }),
    ])
  })
})
