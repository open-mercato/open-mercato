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
  userHasAllFeatures: jest.Mock
  getGrantedFeatures: jest.Mock
  resolveFeatureOrganizationAccess?: jest.Mock
} = { userHasAllFeatures: jest.fn(async () => true), getGrantedFeatures: jest.fn(async () => []) }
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
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: organizationId, filterIds: [organizationId], tenantId })),
  resolveFeatureScopedOrganizationIds: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => ({
  runApiInterceptorsBefore: jest.fn(async ({ request }: { request: { body: unknown } }) => ({ ok: true, request: { body: request.body } })),
}))

jest.mock('@open-mercato/core/modules/customers/lib/dealStatusVocabulary', () => ({
  resolveDealStatusVocabulary: jest.fn(async () => ({
    vocabulary: { won: ['win', 'won'], lost: ['lost', 'loose'], closed: ['closed'] },
    source: 'default', updatedAt: null,
  })),
}))

jest.mock('../../../../../services/widgetDataService', () => ({
  ...jest.requireActual('../../../../../services/widgetDataService'),
  createWidgetDataService: jest.fn(() => ({ fetchWidgetData })),
}))

import { POST } from '../route'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { interceptors } from '@open-mercato/core/modules/customers/api/interceptors'
import { resolveDealStatusVocabulary } from '@open-mercato/core/modules/customers/lib/dealStatusVocabulary'
import {
  buildWidgetDataCachePartitionKey,
  WidgetDataEncryptionUnavailableError,
  WidgetDataForbiddenError,
  WidgetDataScanLimitError,
  WidgetDataValidationError,
} from '../../../../../services/widgetDataService'

const mockBeforeInterceptors = jest.mocked(runApiInterceptorsBefore)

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
    mockBeforeInterceptors.mockReset().mockImplementation(async ({ request }) => ({ ok: true, request, metadataByInterceptor: {} }))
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
    rbacService.getGrantedFeatures.mockResolvedValueOnce(['analytics.view'])
    const scopedFilters = [{ field: 'ownerId', operator: 'eq', value: userId }]
    mockBeforeInterceptors.mockImplementationOnce(async ({ request }) => ({
      ok: true, request: { ...request, body: { ...request.body, filters: scopedFilters } },
    }))
    mockBeforeInterceptors.mockResolvedValueOnce({ ok: false, statusCode: 403, body: { error: 'Forbidden' } })
    fetchWidgetData.mockResolvedValue({ value: 0, data: [] })

    const results = await readResults(await POST(buildRequest()))
    expect(mockBeforeInterceptors).toHaveBeenCalledWith(expect.objectContaining({
      routePath: 'dashboards/widgets/data',
      context: expect.objectContaining({ userId, tenantId, userFeatures: ['analytics.view'] }),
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
      {
        rbacService: expect.objectContaining({
          userHasAllFeatures: expect.any(Function),
        }),
        subject: userId,
        rbacOrganizationId: null,
      },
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
      {
        rbacService: expect.objectContaining({
          userHasAllFeatures: expect.any(Function),
        }),
        subject: userId,
        rbacOrganizationId: organizationId,
      },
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

  test('caches per-entity approved organizations in multi-org batches and scopes each widget service independently', async () => {
    const siblingOrgId = '44444444-4444-4444-8444-444444444444'
    const {
      resolveOrganizationScopeForRequest,
      resolveFeatureScopedOrganizationIds,
    } = jest.requireMock('@open-mercato/core/modules/directory/utils/organizationScope') as {
      resolveOrganizationScopeForRequest: jest.Mock
      resolveFeatureScopedOrganizationIds: jest.Mock
    }
    const { createWidgetDataService } = jest.requireMock(
      '../../../../../services/widgetDataService',
    ) as { createWidgetDataService: jest.Mock }

    rbacService.resolveFeatureOrganizationAccess = jest.fn()
    try {
      resolveOrganizationScopeForRequest.mockResolvedValueOnce({
        selectedId: null,
        filterIds: [organizationId, siblingOrgId],
        allowedIds: [organizationId, siblingOrgId],
        tenantId,
      })
      analyticsRegistry.getRequiredFeatures.mockImplementation((entityType: string) => {
        if (entityType === 'sales:orders') return ['sales.orders.view']
        if (entityType === 'customers:deals') return ['customers.deals.view']
        if (entityType === 'hr:payroll') return ['hr.payroll.view']
        return null
      })
      resolveFeatureScopedOrganizationIds.mockImplementation(
        async ({ requiredFeatures }: { requiredFeatures: string[] }) => {
          if (requiredFeatures.includes('sales.orders.view')) return [organizationId]
          if (requiredFeatures.includes('customers.deals.view')) return [organizationId, siblingOrgId]
          return []
        },
      )
      fetchWidgetData.mockResolvedValue({
        value: 10,
        data: [],
        metadata: { fetchedAt: '2026-12-10T00:00:00.000Z', recordCount: 1 },
      })

      const request = new Request('http://localhost/api/dashboards/widgets/data/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: [
            { id: 'orders-1', request: { entityType: 'sales:orders', metric: { field: 'id', aggregate: 'count' } } },
            { id: 'orders-2', request: { entityType: 'sales:orders', metric: { field: 'id', aggregate: 'count' } } },
            { id: 'deals-1', request: { entityType: 'customers:deals', metric: { field: 'id', aggregate: 'count' } } },
            { id: 'payroll-1', request: { entityType: 'hr:payroll', metric: { field: 'id', aggregate: 'count' } } },
          ],
        }),
      })

      const response = await POST(request)
      const results = await readResults(response)

      expect(response.status).toBe(200)
      // Resolved once per distinct entityType (3), not once per widget (4).
      expect(resolveFeatureScopedOrganizationIds).toHaveBeenCalledTimes(3)
      expect(results).toEqual([
        expect.objectContaining({ id: 'orders-1', ok: true }),
        expect.objectContaining({ id: 'orders-2', ok: true }),
        expect.objectContaining({ id: 'deals-1', ok: true }),
        { id: 'payroll-1', ok: false, error: 'Forbidden' },
      ])
      const createdScopes = createWidgetDataService.mock.calls.map(([, scope]) => scope.organizationIds)
      expect(createdScopes).toEqual([
        [organizationId],
        [organizationId, siblingOrgId],
      ])
      expect(mockBeforeInterceptors).toHaveBeenCalledTimes(3)
      expect(mockBeforeInterceptors.mock.calls[0][0].context.organizationIds).toEqual([organizationId])
      expect(mockBeforeInterceptors.mock.calls[1][0].context.organizationIds).toEqual([organizationId])
      expect(mockBeforeInterceptors.mock.calls[2][0].context.organizationIds).toEqual([organizationId, siblingOrgId])
      expect(mockBeforeInterceptors.mock.calls[0][0].context.metadata).toEqual({
        authenticatedScope: expect.objectContaining({
          organizationIds: [organizationId],
          selectedOrganizationId: organizationId,
          organizationScope: expect.objectContaining({ filterIds: [organizationId] }),
        }),
      })
      expect(mockBeforeInterceptors.mock.calls[2][0].context.metadata).toEqual({
        authenticatedScope: expect.objectContaining({
          organizationIds: [organizationId, siblingOrgId],
          selectedOrganizationId: null,
          organizationScope: expect.objectContaining({ filterIds: [organizationId, siblingOrgId] }),
        }),
      })
    } finally {
      delete rbacService.resolveFeatureOrganizationAccess
    }
  })

  test('normalizes authorized widgets before service/cache and isolates denial and interceptor failure', async () => {
    analyticsRegistry.getRequiredFeatures.mockImplementation((entityType: string) => entityType === 'sales:orders' ? ['sales.orders.view'] : ['customers.deals.view'])
    rbacService.userHasAllFeatures.mockImplementation(async (_userId: string, features: string[]) => features.every((feature) => feature === 'customers.deals.view'))
    jest.mocked(resolveDealStatusVocabulary).mockRejectedValueOnce(new Error('database unavailable'))
    jest.mocked(runApiInterceptorsBefore).mockImplementation(async (args) => {
      const result = await interceptors[1].before!(args.request, args.context)
      return result.ok
        ? { ok: true, request: { ...args.request, body: result.body ?? args.request.body }, metadataByInterceptor: { vocabulary: result.metadata ?? {} } }
        : { ok: false, statusCode: result.statusCode ?? 400, body: { error: result.message } }
    })
    fetchWidgetData.mockResolvedValue({ value: 20, data: [], metadata: { fetchedAt: '2026-10-25T00:00:00.000Z', recordCount: 1 } })
    const dealRequest = { entityType: 'customers:deals', metric: { field: 'valueAmount', aggregate: 'sum' }, filters: [{ field: 'status', operator: 'neq', value: 'win' }] }
    const response = await POST(new Request('http://localhost/api/dashboards/widgets/data/batch', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requests: [
        { id: 'denied', request: regionRequest },
        { id: 'failed', request: dealRequest },
        { id: 'normalized', request: dealRequest },
      ] }),
    }))

    expect(response.status).toBe(200)
    expect(await readResults(response)).toEqual([
      { id: 'denied', ok: false, error: 'Forbidden' },
      { id: 'failed', ok: false, error: 'An error occurred while processing your request' },
      { id: 'normalized', ok: true, data: expect.objectContaining({ value: 20 }) },
    ])
    expect(rbacService.userHasAllFeatures.mock.calls.map((call) => call[1])).toEqual([
      ['sales.orders.view', 'customers.deals.view'], ['sales.orders.view'], ['customers.deals.view'],
    ])
    expect(runApiInterceptorsBefore).toHaveBeenCalledTimes(2)
    expect(runApiInterceptorsBefore).toHaveBeenCalledWith(expect.objectContaining({
      routePath: 'dashboards/widgets/data', context: expect.objectContaining({ metadata: { authenticatedScope: expect.objectContaining({ organizationIds: [organizationId], auth: expect.objectContaining({ sub: userId, tenantId }) }) } }),
    }))
    expect(fetchWidgetData).toHaveBeenCalledTimes(1)
    expect(fetchWidgetData).toHaveBeenCalledWith(expect.objectContaining({ filters: [{ field: 'status', operator: 'is_not_null' }],
      authorizationPredicate: { sql: expect.stringContaining('NOT ('), params: ['win'] } }))
  })


  test.each(['eq', 'neq'])('preserves scalar %s arrays without trusted set predicates in a batch', async (operator) => {
    jest.mocked(runApiInterceptorsBefore).mockImplementation(async (args) => {
      const result = await interceptors[1].before!(args.request, args.context)
      return { ok: true, request: { ...args.request, body: result.body ?? args.request.body }, metadataByInterceptor: { vocabulary: result.metadata ?? {} } }
    })
    const filters = [{ field: 'status', operator, value: ['win', ...Array.from({ length: 200 }, (_, index) => `Review ${index}`)] }]
    fetchWidgetData.mockResolvedValue({ value: 1 })
    const response = await POST(new Request('http://localhost/api/dashboards/widgets/data/batch', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requests: [{
        id: 'scalar', request: { entityType: 'customers:deals', metric: { field: 'id', aggregate: 'count' }, filters },
      }] }),
    }))
    expect(await readResults(response)).toEqual([{ id: 'scalar', ok: true, data: { value: 1 } }])
    expect(fetchWidgetData.mock.calls[0][0]).toMatchObject({ filters })
    expect(fetchWidgetData.mock.calls[0][0]).not.toHaveProperty('authorizationPredicate')
  })

  test('accepts a full mixed status set through bounded normalization in a batch', async () => {
    jest.mocked(runApiInterceptorsBefore).mockImplementation(async (args) => {
      const result = await interceptors[1].before!(args.request, args.context)
      return { ok: true, request: { ...args.request, body: result.body ?? args.request.body }, metadataByInterceptor: { vocabulary: result.metadata ?? {} } }
    })
    const values = ['win', ...Array.from({ length: 199 }, (_, index) => `Review ${index}`)]
    fetchWidgetData.mockResolvedValue({ value: 1 })
    const response = await POST(new Request('http://localhost/api/dashboards/widgets/data/batch', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requests: [{
        id: 'bounded', request: { entityType: 'customers:deals', metric: { field: 'id', aggregate: 'count' }, filters: [{ field: 'status', operator: 'in', value: values }] },
      }] }),
    }))
    expect(await readResults(response)).toEqual([{ id: 'bounded', ok: true, data: { value: 1 } }])
    expect(fetchWidgetData).toHaveBeenCalledWith(expect.objectContaining({
      authorizationPredicate: { sql: expect.stringContaining(' OR status IN ('), params: values },
    }))
  })

  test('keeps a rejected interceptor response local to its widget', async () => {
    jest.mocked(runApiInterceptorsBefore)
      .mockResolvedValueOnce({ ok: false, statusCode: 403, body: { error: 'Access denied' } })
      .mockImplementationOnce(async ({ request }) => ({ ok: true, request, metadataByInterceptor: {} }))
    fetchWidgetData.mockResolvedValue({ value: 1 })

    expect(await readResults(await POST(buildRequest(['blocked', 'allowed'])))).toEqual([
      { id: 'blocked', ok: false, error: 'Access denied' },
      { id: 'allowed', ok: true, data: { value: 1 } },
    ])
    expect(fetchWidgetData).toHaveBeenCalledTimes(1)
  })

  test('maps WidgetDataForbiddenError from the service to a per-widget Forbidden error', async () => {
    fetchWidgetData
      .mockRejectedValueOnce(new WidgetDataForbiddenError('Forbidden'))
      .mockResolvedValueOnce({ value: 7 })

    expect(await readResults(await POST(buildRequest(['denied', 'allowed'])))).toEqual([
      { id: 'denied', ok: false, error: 'Forbidden' },
      { id: 'allowed', ok: true, data: { value: 7 } },
    ])
  })

  test('memoizes repeated RBAC feature checks across widgets in one batch request', async () => {
    const { createWidgetDataService } = jest.requireMock(
      '../../../../../services/widgetDataService',
    ) as { createWidgetDataService: jest.Mock }
    rbacService.userHasAllFeatures.mockClear()
    analyticsRegistry.getRequiredFeatures.mockImplementation((entityType: string) => {
      if (entityType === 'sales:orders') return ['sales.orders.view']
      if (entityType === 'hr:payroll') return ['hr.payroll.view']
      return null
    })
    rbacService.userHasAllFeatures.mockImplementation(async (_sub: string, features: string[]) => (
      features.includes('sales.orders.view')
    ))
    fetchWidgetData.mockResolvedValue({ value: 1 })

    const response = await POST(buildRequest(['a', 'b', 'c']))
    expect(response.status).toBe(200)

    const featureAccess = createWidgetDataService.mock.calls[0][6] as {
      rbacService: { userHasAllFeatures: (sub: string, features: string[], scope: { tenantId: string | null; organizationId: string | null }) => Promise<boolean> }
    }
    const callsBefore = rbacService.userHasAllFeatures.mock.calls.length
    expect(await featureAccess.rbacService.userHasAllFeatures(userId, ['sales.orders.view'], { tenantId, organizationId })).toBe(true)
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledTimes(callsBefore)

    // Different required feature misses the per-request cache and is checked fresh.
    expect(await featureAccess.rbacService.userHasAllFeatures(userId, ['hr.payroll.view'], { tenantId, organizationId })).toBe(false)
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledTimes(callsBefore + 1)
  })
})
