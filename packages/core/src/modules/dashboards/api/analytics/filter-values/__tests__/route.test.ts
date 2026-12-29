/** @jest-environment node */
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { analyticsConfig } from '../../../../../customers/analytics'
import { createAnalyticsRegistry } from '../../../../services/analyticsRegistry'
import { POST } from '../route'

const auth = { sub: 'user-1', tenantId: 'tenant', orgId: 'home' }
const registry = createAnalyticsRegistry([analyticsConfig])
const mockRecordGuard = { isActive: true }
const fetchWidgetData = jest.fn(async () => ({
  value: null, data: [{ groupKey: 'owner-1', groupLabel: 'Anna', value: 1 }],
  metadata: { fetchedAt: '2026-07-12', recordCount: 1 },
}))
const createService = jest.fn((..._args: unknown[]) => ({ fetchWidgetData }))
const em = {}
const services: Record<string, unknown> = {
  em: { fork: () => em },
  analyticsRegistry: registry,
  rbacService: {
    getGrantedFeatures: async () => ['customers.*'],
    userHasAllFeatures: async (_id: string, _features: string[], scope: { organizationId: string }) => scope.organizationId === 'allowed',
  },
}
const container = { resolve: (name: string) => services[name] }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => container }))
jest.mock('@open-mercato/shared/lib/access/route', () => ({ resolveRouteRecordReadGuard: () => mockRecordGuard }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: null, filterIds: ['home', 'allowed'] }),
}))
jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => ({ runApiInterceptorsBefore: jest.fn() }))
jest.mock('../../../../services/widgetDataService', () => ({
  buildWidgetDataCachePartitionKey: () => 'actor-features',
  createWidgetDataService: (...args: unknown[]) => createService(...args),
}))

const runner = jest.mocked(runApiInterceptorsBefore)
function request() {
  return new Request('http://localhost/api/dashboards/analytics/filter-values', {
    method: 'POST', body: JSON.stringify({ entityTypes: ['customers:deals'], dimension: 'owner' }),
  })
}

beforeEach(() => jest.clearAllMocks())

test('filter values use the entity grant, actor, record guard and narrowed interceptor scope', async () => {
  runner.mockImplementation(async ({ request }) => ({ ok: true, request, metadataByInterceptor: {} }))
  const response = await POST(request())
  expect(await response.json()).toEqual({ items: [{ value: 'owner-1', label: 'Anna' }], truncated: false })
  expect(createService).toHaveBeenCalledWith(em, expect.objectContaining({
    tenantId: 'tenant', organizationIds: ['allowed'], actorUserId: auth.sub, cachePartitionKey: 'actor-features',
  }), registry, undefined, undefined, mockRecordGuard)
  expect(runner).toHaveBeenCalledWith(expect.objectContaining({
    context: expect.objectContaining({
      organizationId: 'allowed', organizationIds: ['allowed'],
      metadata: { authenticatedScope: expect.objectContaining({ organizationIds: ['allowed'] }) },
    }),
  }))
})

test('an intercepted denial omits values without running the group query', async () => {
  runner.mockResolvedValue({ ok: false, statusCode: 403, body: { error: 'Forbidden' } })
  expect(await (await POST(request())).json()).toEqual({ items: [], truncated: false })
  expect(fetchWidgetData).not.toHaveBeenCalled()
})
