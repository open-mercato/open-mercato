const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' }
const selectedScope = { selectedId: 'org-b', filterIds: ['org-b'], allowedIds: ['org-a', 'org-b'], tenantId: 'tenant-1' }
const em = { fork: jest.fn() }
const rbac = { userHasAllFeatures: jest.fn(), getGrantedFeatures: jest.fn(async () => []) }
const salesOrdersConfig = {
  entityId: 'sales:orders',
  requiredFeatures: ['sales.orders.view'],
  entityConfig: { dateField: 'createdAt' },
  fieldMappings: { createdAt: { dbColumn: 'created_at', type: 'timestamp' } },
}
const registry = {
  getRequiredFeatures: (type: string) => type === 'sales:orders' ? ['sales.orders.view'] : null,
  getAllEntityConfigs: () => [salesOrdersConfig],
  getEntityConfig: (entityType: string) => (entityType === salesOrdersConfig.entityId ? salesOrdersConfig : null),
}
const cache = {}
const baseCurrencyService = { resolveBaseCurrency: jest.fn() }
const services: Record<string, unknown> = { em, rbacService: rbac, analyticsRegistry: registry, cache, baseCurrencyService }
const container = {
  resolve: (name: string) => services[name],
}

const mockRecordGuard = { isActive: false }
jest.mock('@open-mercato/shared/lib/access/route', () => ({
  resolveRouteRecordReadGuard: jest.fn(() => mockRecordGuard),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn(async () => auth) }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn(async () => container) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ locale: 'en', translate: (key: string, fallback?: string) => fallback ?? key })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => selectedScope),
}))
jest.mock('../../../lib/insights', () => ({ computeInsights: jest.fn() }))
jest.mock('../../../services/widgetDataService', () => ({
  buildWidgetDataCachePartitionKey: () => 'actor-features',
  createWidgetDataService: jest.fn(() => ({})),
  WidgetDataValidationError: class extends Error {},
}))

import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { computeInsights } from '../../../lib/insights'
import { createWidgetDataService } from '../../../services/widgetDataService'
import { GET as insights } from '../route'
import { GET as catalog } from '../../analytics/catalog/route'
import { POST as generateMetric } from '../../analytics/custom-metric/ai/route'

describe('dashboard analytics request organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRecordGuard.isActive = false
    em.fork.mockReturnValue(em)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(selectedScope)
    rbac.userHasAllFeatures.mockImplementation(async (_userId: string, _features: string[], scope: { organizationId: string | null }) => scope.organizationId === 'org-a')
    jest.mocked(computeInsights).mockImplementation(async (deps) => ({
      metrics: [],
      digest: null,
      aiAvailable: Boolean(deps.allowedEntityTypes?.has('sales:orders')),
      findings: [],
      cached: false,
    }))
  })

  test('insights checks entity permissions in the selected organization', async () => {
    const response = await insights(new Request('http://localhost/api/dashboards/insights?from=2026-06-01&to=2026-06-30'))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ aiAvailable: false })
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', ['sales.orders.view'], { tenantId: 'tenant-1', organizationId: 'org-b' })
    expect(createWidgetDataService).not.toHaveBeenCalled()
    expect(jest.mocked(computeInsights).mock.calls[0][0].cache).toBe(cache)
  })

  test('insights applies record access and bypasses organization-wide caches when active', async () => {
    mockRecordGuard.isActive = true
    rbac.userHasAllFeatures.mockResolvedValue(true)
    const response = await insights(new Request('http://localhost/api/dashboards/insights?from=2026-06-01&to=2026-06-30'))

    expect(response.status).toBe(200)
    expect(createWidgetDataService).toHaveBeenCalledWith(em, { tenantId: 'tenant-1', organizationIds: ['org-b'], actorUserId: auth.sub, cachePartitionKey: 'actor-features' }, registry, undefined, baseCurrencyService, mockRecordGuard)
    expect(jest.mocked(computeInsights).mock.calls[0][0].cache).toBeUndefined()
  })

  test('catalog excludes entities granted only in the token organization', async () => {
    const response = await catalog(new Request('http://localhost/api/dashboards/analytics/catalog'))

    expect(await response.json()).toEqual({ entities: [] })
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', ['sales.orders.view'], { tenantId: 'tenant-1', organizationId: 'org-b' })
  })

  test('AI configuration uses the selected organization catalog', async () => {
    const response = await generateMetric(new Request('http://localhost/api/dashboards/analytics/custom-metric/ai', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'Orders per day' }),
    }))

    expect(response.status).toBe(200)
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', ['sales.orders.view'], { tenantId: 'tenant-1', organizationId: 'org-b' })
  })

  test.each([
    ['AI Assistant is absent', undefined],
    ['the configured factory has no provider', { resolveModel: () => { throw new Error('[internal] No provider') } }],
  ])('AI configuration falls back to the keyword draft when %s', async (_label, factory) => {
    services.aiModelFactory = factory
    rbac.userHasAllFeatures.mockResolvedValue(true)
    const response = await generateMetric(new Request('http://localhost/api/dashboards/analytics/custom-metric/ai', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'Orders per day' }),
    }))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.aiAvailable).toBe(false)
    expect(body.config).toEqual(expect.objectContaining({ entityType: 'sales:orders', aggregate: 'count' }))
    delete services.aiModelFactory
  })

  test('insights preserves a denied empty organization scope in queries and cache identity', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({ ...selectedScope, selectedId: null, filterIds: [], allowedIds: [] })

    await insights(new Request('http://localhost/api/dashboards/insights?from=2026-06-01&to=2026-06-30'))

    expect(createWidgetDataService).not.toHaveBeenCalled()
    expect(computeInsights).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant-1', organizationIds: [], effectiveOrgScope: [], partitions: [],
    }, expect.anything())
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
  })
})
