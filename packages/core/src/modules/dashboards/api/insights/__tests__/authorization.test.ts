import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import type { WidgetDataRequest } from '../../../services/widgetDataService'
import { GET } from '../route'

const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' }
const features = ['sales.orders.view']
const getGrantedFeatures = jest.fn(async () => features)
const em = {}
const entries = new Map<string, unknown>()
const cache = {
  get: jest.fn(async (key: string) => entries.get(key)),
  set: jest.fn(async (key: string, value: unknown) => {
    entries.set(key, value)
  }),
}
const services: Record<string, unknown> = {
  em: { fork: () => em },
  aiModelFactory: { resolveModel: () => ({ model: {} }) },
  cache,
  analyticsRegistry: { getRequiredFeatures: () => [], getEntityConfig: () => null },
  rbacService: { getGrantedFeatures },
}
const container = { resolve: (name: string) => services[name] }
const fetchWidgetData = jest.fn(async (_request: WidgetDataRequest) => ({
  value: 1, data: [], metadata: { fetchedAt: '2026-06-30', recordCount: 1 },
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => container }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'en', translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: 'org-b' }),
}))
jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => ({ runApiInterceptorsBefore: jest.fn() }))
jest.mock('../../../services/widgetDataService', () => ({
  buildWidgetDataCachePartitionKey: ({ actorUserId }: { actorUserId: string }) => actorUserId,
  createWidgetDataService: () => ({ fetchWidgetData }), WidgetDataValidationError: class extends Error {},
}))
jest.mock('ai', () => ({ generateObject: async () => ({ object: { bullets: ['Orders held steady.'] } }) }))

const url = 'http://localhost/api/dashboards/insights?from=2026-06-01&to=2026-06-30'
const filter = { field: 'id', operator: 'in', value: ['11111111-1111-4111-8111-111111111111'] }
const runner = jest.mocked(runApiInterceptorsBefore)

beforeEach(() => {
  jest.clearAllMocks()
  entries.clear()
  runner.mockImplementation(async ({ request }) => ({ ok: true, request, metadataByInterceptor: {} }))
})

test('applies widget scope metadata to every KPI and trend read with the selected organization and grants', async () => {
  runner.mockImplementation(async ({ request }) => ({
    ok: true, request, metadataByInterceptor: { permittedRows: { [ANALYTICS_WIDGET_SCOPE_FILTER]: filter } },
  }))

  const response = await GET(new Request(url, { headers: { 'x-request-id': 'insights-test' } }))

  expect(response.status).toBe(200)
  expect(getGrantedFeatures).toHaveBeenCalledWith(auth.sub, { tenantId: auth.tenantId, organizationId: 'org-b' })
  const scopedAuth = { ...auth, orgId: 'org-b' }
  expect(runner).toHaveBeenCalledWith({
    routePath: 'dashboards/widgets/data', method: 'POST',
    request: expect.objectContaining({ url, headers: { 'x-request-id': 'insights-test' } }),
    context: {
      auth: scopedAuth, container, em, userId: auth.sub, tenantId: auth.tenantId,
      organizationId: 'org-b', organizationIds: ['org-b'], userFeatures: features,
      metadata: { authenticatedScope: {
        auth: scopedAuth, organizationScope: { selectedId: 'org-b', filterIds: ['org-b'] },
        selectedOrganizationId: 'org-b', organizationIds: ['org-b'],
      } },
    },
  })
  expect(runner).toHaveBeenCalledTimes(8)
  const requests = fetchWidgetData.mock.calls.map(([request]) => request)
  expect(requests.filter(({ groupBy }) => groupBy)).toHaveLength(4)
  expect(requests.filter(({ groupBy }) => !groupBy)).toHaveLength(4)
  for (const request of requests) expect(request.filters).toEqual([filter])
})

test.each(['KPI', 'series'])('propagates a %s rejection before serving a cached digest', async (kind) => {
  expect((await GET(new Request(url))).status).toBe(200)
  expect(entries.size).toBe(1)
  jest.clearAllMocks()
  const body = { error: 'Row access denied', interceptorId: 'permittedRows' }
  runner.mockImplementation(async ({ request }) => Boolean(request.body?.groupBy) === (kind === 'series')
    ? { ok: false, statusCode: 403, body }
    : { ok: true, request, metadataByInterceptor: {} })

  const response = await GET(new Request(url))

  expect(response.status).toBe(403)
  expect(await response.json()).toEqual(body)
  expect(cache.get).not.toHaveBeenCalled()
  expect(cache.set).not.toHaveBeenCalled()
  expect(fetchWidgetData).not.toHaveBeenCalled()
})

test('returns 503 when a trend interceptor supplies malformed scope metadata', async () => {
  runner.mockImplementation(async ({ request }) => ({
    ok: true, request,
    metadataByInterceptor: request.body?.groupBy
      ? { permittedRows: { [ANALYTICS_WIDGET_SCOPE_FILTER]: { field: 'id' } } }
      : {},
  }))

  const response = await GET(new Request(url))

  expect(response.status).toBe(503)
  expect(cache.get).not.toHaveBeenCalled()
  expect(fetchWidgetData).not.toHaveBeenCalled()
})

test.each(['KPI', 'series'])('partitions the cache by the effective %s predicate and reuses identical requests', async (kind) => {
  await GET(new Request(url))
  const [unrestrictedKey] = entries.keys()
  expect(entries.size).toBe(1)

  for (const [owner, cached] of [['owner-a', false], ['owner-b', false], ['owner-a', true]] as const) {
    runner.mockImplementation(async ({ request }) => ({
      ok: true, request,
      metadataByInterceptor: Boolean(request.body?.groupBy) === (kind === 'series')
        ? { permittedRows: { [ANALYTICS_WIDGET_SCOPE_FILTER]: { sql: 'owner_id = ?', params: [owner] } } }
        : {},
    }))
    const response = await GET(new Request(url))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ cached })
  }

  const [, first, second, repeated] = cache.get.mock.calls.map(([key]) => key)
  expect(new Set([unrestrictedKey, first, second]).size).toBe(3)
  expect(repeated).toBe(first)
  expect(cache.set).toHaveBeenCalledTimes(3)
})

test('keeps digests separate when the actor changes within the same organization', async () => {
  const initial = auth.sub
  try {
    await GET(new Request(url))
    auth.sub = 'another-actor'
    await GET(new Request(url))
    expect(entries.size).toBe(2)
  } finally {
    auth.sub = initial
  }
})
