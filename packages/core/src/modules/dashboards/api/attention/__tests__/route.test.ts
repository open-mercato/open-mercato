import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { ANALYTICS_WIDGET_SCOPE_FILTER, type AnalyticsAttentionRule } from '@open-mercato/shared/modules/analytics'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { WidgetDataRequest } from '../../../services/widgetDataService'
import { GET } from '../route'

const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' }
const features = ['sales.orders.view']
const getGrantedFeatures = jest.fn(async () => features)
const userHasAllFeatures = jest.fn(async (_user: string, _features: string[], _scope: { organizationId: string | null }) => true)
const mockRecordGuard = { isActive: false }
jest.mock('@open-mercato/shared/lib/access/route', () => ({
  resolveRouteRecordReadGuard: () => mockRecordGuard,
}))
const em = {}
const services: Record<string, unknown> = {
  em: { fork: () => em },
  cache: { get: jest.fn(), set: jest.fn() },
  analyticsRegistry: { getRequiredFeatures: () => ['sales.orders.view'] },
  rbacService: { getGrantedFeatures, userHasAllFeatures },
}
const container = { resolve: (name: string) => services[name] }
const fetchWidgetData = jest.fn(async (_request: WidgetDataRequest) => ({
  value: 4, data: [], metadata: { fetchedAt: '2026-12-10', recordCount: 4 },
}))
const createWidgetDataService = jest.fn((..._args: unknown[]) => ({ fetchWidgetData }))
let orgScope: OrganizationScope | null = null

const rule: AnalyticsAttentionRule = {
  id: 'sales.orders.unpaid',
  entityId: 'sales:orders',
  labelKey: 'sales.attention.ordersUnpaid',
  labelFallback: 'Orders unpaid: {count}',
  severity: 'high',
  href: '/backend/sales/orders',
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => container }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn(async () => []) }))
jest.mock('@open-mercato/shared/modules/analytics', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/analytics'),
  getAllAnalyticsAttentionRules: () => [rule],
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => orgScope,
}))
jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => ({ runApiInterceptorsBefore: jest.fn() }))
const reportTelemetryError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: (...args: unknown[]) => reportTelemetryError(...args) }))
jest.mock('../../../services/widgetDataService', () => ({
  buildWidgetDataCachePartitionKey: () => 'actor-features',
  createWidgetDataService: (...args: unknown[]) => createWidgetDataService(...args),
}))

const url = 'http://localhost/api/dashboards/attention'
const runner = jest.mocked(runApiInterceptorsBefore)
const findStates = jest.mocked(findWithDecryption)

function scope(overrides: Partial<OrganizationScope>): OrganizationScope {
  return { selectedId: null, filterIds: null, allowedIds: null, tenantId: auth.tenantId, ...overrides } as OrganizationScope
}

beforeEach(() => {
  jest.clearAllMocks()
  mockRecordGuard.isActive = false
  orgScope = scope({ selectedId: 'org-a', filterIds: ['org-a'], allowedIds: ['org-a'] })
  runner.mockImplementation(async ({ request }) => ({ ok: true, request, metadataByInterceptor: {} }))
})

test('an explicitly empty organization scope counts nothing and never falls back to the session organization', async () => {
  orgScope = scope({ filterIds: [], allowedIds: [] })

  const response = await GET(new Request(url))

  expect(response.status).toBe(200)
  expect(createWidgetDataService).not.toHaveBeenCalled()
  expect(fetchWidgetData).not.toHaveBeenCalled()
  expect(findStates.mock.calls[0][2]).toEqual({ userId: auth.sub, tenantId: auth.tenantId, organizationId: null })
})

test('a switched organization is used for counts, permissions, interceptors and stored states alike', async () => {
  orgScope = scope({ selectedId: 'org-b', filterIds: ['org-b'] })

  const response = await GET(new Request(url))
  const body = await response.json()

  expect(body.items).toEqual([expect.objectContaining({ id: rule.id, count: 4 })])
  expect(createWidgetDataService.mock.calls[0][1]).toMatchObject({ tenantId: auth.tenantId, organizationIds: ['org-b'], actorUserId: auth.sub, cachePartitionKey: 'actor-features' })
  expect(getGrantedFeatures).toHaveBeenCalledWith(auth.sub, { tenantId: auth.tenantId, organizationId: 'org-b' })
  expect(userHasAllFeatures).toHaveBeenCalledWith(auth.sub, ['sales.orders.view'], { tenantId: auth.tenantId, organizationId: 'org-b' })
  expect(findStates.mock.calls[0][2]).toEqual({ userId: auth.sub, tenantId: auth.tenantId, organizationId: 'org-b' })
  expect(runner).toHaveBeenCalledWith(expect.objectContaining({
    routePath: 'dashboards/widgets/data',
    method: 'POST',
    context: expect.objectContaining({ organizationId: 'org-b', organizationIds: ['org-b'], userFeatures: features }),
  }))
})

test('a widget interceptor that narrows rows narrows the attention count', async () => {
  const filter = { field: 'id', operator: 'in', value: ['11111111-1111-4111-8111-111111111111'] }
  runner.mockImplementation(async ({ request }) => ({
    ok: true, request, metadataByInterceptor: { permittedRows: { [ANALYTICS_WIDGET_SCOPE_FILTER]: filter } },
  }))

  expect((await GET(new Request(url))).status).toBe(200)

  expect(fetchWidgetData).toHaveBeenCalledTimes(1)
  expect(fetchWidgetData.mock.calls[0][0].filters).toEqual([filter])
})

test('a widget interceptor that denies the read hides the rule without failing the queue', async () => {
  runner.mockImplementation(async () => ({ ok: false, statusCode: 403, body: { error: 'Forbidden' } }))

  const response = await GET(new Request(url))

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ items: [], hiddenCount: 0 })
  expect(fetchWidgetData).not.toHaveBeenCalled()
})

test('a failing request is reported and answers with a generic translated message instead of the error text', async () => {
  findStates.mockRejectedValueOnce(new Error('relation "dashboard_attention_states" does not exist'))

  const response = await GET(new Request(url))
  const body = await response.json()

  expect(response.status).toBe(500)
  expect(body.error).not.toContain('dashboard_attention_states')
  expect(reportTelemetryError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ module: 'dashboards', code: 'dashboards.attention.failed' }))
})

test('restricts a combined scope per entity and passes the active record guard without caching counts', async () => {
  orgScope = scope({ filterIds: ['org-a', 'org-b'] })
  mockRecordGuard.isActive = true
  userHasAllFeatures.mockImplementationOnce(async () => false).mockImplementationOnce(async () => true)
  const response = await GET(new Request(url))
  expect(response.status).toBe(200)
  expect(createWidgetDataService).toHaveBeenCalledWith(em, expect.objectContaining({ organizationIds: ['org-b'] }),
    services.analyticsRegistry, undefined, undefined, mockRecordGuard)
  expect(runner).toHaveBeenCalledWith(expect.objectContaining({
    context: expect.objectContaining({ metadata: { authenticatedScope: expect.objectContaining({
      organizationIds: ['org-b'], selectedOrganizationId: 'org-b',
    }) } }),
  }))
})
