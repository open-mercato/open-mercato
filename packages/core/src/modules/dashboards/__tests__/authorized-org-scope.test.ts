/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '11111111-1111-4111-8111-222222222222'
const orgA = '22222222-2222-4222-8222-111111111111'
const orgB = '22222222-2222-4222-8222-222222222222'
const orgC = '22222222-2222-4222-8222-333333333333'
const userId = '33333333-3333-4333-8333-333333333333'
const targetUserId = '55555555-5555-4555-8555-555555555555'

const mockAuth = jest.fn()
const mockScope = jest.fn()
const mockDashboardOrg = jest.fn()
const mockFetchWidgetData = jest.fn()
const mockCreateWidgetDataService = jest.fn(() => ({ fetchWidgetData: mockFetchWidgetData }))
const mockComputeInsights = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockUserDataSubject = jest.fn()

const em = {
  fork: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  remove: jest.fn(),
  flush: jest.fn(),
}

const rbacService = {
  loadAcl: jest.fn(),
  userHasAllFeatures: jest.fn(),
  getGrantedFeatures: jest.fn(),
  getEffectiveFeatures: jest.fn(),
  resolveFeatureOrganizationAccess: jest.fn(),
}

const salesOrdersConfig = {
  entityId: 'sales:orders',
  requiredFeatures: ['sales.orders.view'],
  entityConfig: { tableName: 'sales_orders', dateField: 'created_at', defaultScopeFields: ['tenant_id', 'organization_id'] },
  fieldMappings: {
    id: { dbColumn: 'id', type: 'uuid' as const },
    grandTotalGrossAmount: { dbColumn: 'grand_total_gross_amount', type: 'numeric' as const },
    status: { dbColumn: 'status', type: 'text' as const },
    createdAt: { dbColumn: 'created_at', type: 'timestamp' as const },
  },
}

const analyticsRegistry = {
  getAllEntityConfigs: jest.fn(() => [salesOrdersConfig]),
  getEntityConfig: jest.fn((entityType: string) => (entityType === 'sales:orders' ? salesOrdersConfig : null)),
  getRequiredFeatures: jest.fn((entityType: string) => (entityType === 'sales:orders' ? ['sales.orders.view'] : null)),
  getLegacyRequiredFeatures: jest.fn(() => []),
  isValidEntityType: jest.fn((entityType: string) => entityType === 'sales:orders'),
}

const cache = {
  get: jest.fn(),
  set: jest.fn(),
}

const container = {
  hasRegistration: (name: string) => ['em', 'rbacService', 'analyticsRegistry', 'cache'].includes(name),
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'rbacService') return rbacService
    if (name === 'analyticsRegistry') return analyticsRegistry
    if (name === 'cache') return cache
    if (name === 'aiModelFactory') return undefined
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope'),
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockScope(...args),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/layoutScope', () => ({
  resolveDashboardOrganization: (...args: unknown[]) => mockDashboardOrg(...args),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/widgets', () => ({
  loadAllWidgets: jest.fn(async () => [{ metadata: { id: 'sales-summary', title: 'Sales Summary', features: [] } }]),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/access', () => ({
  resolveAllowedWidgetIds: jest.fn(async () => ['sales-summary']),
}))

jest.mock('@open-mercato/core/modules/auth/lib/userDataSubject', () => ({
  resolveUserDataSubject: (...args: unknown[]) => mockUserDataSubject(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => ({
  runApiInterceptorsBefore: jest.fn(async ({ request }: { request: { body: unknown } }) => ({
    ok: true,
    request: { body: request.body },
    metadataByInterceptor: {},
  })),
}))

jest.mock('@open-mercato/shared/lib/access/route', () => ({
  resolveRouteRecordReadGuard: jest.fn(() => ({ isActive: false })),
}))

jest.mock('@open-mercato/shared/modules/analytics', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/analytics'),
  getAllAnalyticsAttentionRules: jest.fn(() => [
    {
      id: 'sales.orders.unpaid',
      entityId: 'sales:orders',
      labelKey: 'sales.attention.ordersUnpaid',
      labelFallback: 'Orders unpaid: {count}',
      severity: 'high',
      href: '/backend/sales/orders',
    },
  ]),
}))

jest.mock('../lib/insights', () => ({
  computeInsights: (...args: unknown[]) => mockComputeInsights(...args),
}))

jest.mock('../services/widgetDataService', () => ({
  ...jest.requireActual('../services/widgetDataService'),
  createWidgetDataService: (...args: unknown[]) => mockCreateWidgetDataService(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  buildCrudErrorResponse,
  createScopedFeatureChecker,
  isUnrestrictedAllOrganizationsScope,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import { GET as analyticsCatalogGet } from '../api/analytics/catalog/route'
import { POST as customMetricAiPost } from '../api/analytics/custom-metric/ai/route'
import { POST as filterValuesPost } from '../api/analytics/filter-values/route'
import { GET as attentionGet } from '../api/attention/route'
import { POST as generatePost } from '../api/generate/route'
import { GET as insightsGet } from '../api/insights/route'
import { POST as widgetDataPost } from '../api/widgets/data/route'
import { POST as widgetDataBatchPost } from '../api/widgets/data/batch/route'
import { GET as userWidgetsGet, PUT as userWidgetsPut } from '../api/users/widgets/route'

const translate = (_key: string, fallback?: string) => fallback ?? _key

describe('dashboards authorizedOrgScope helpers', () => {
  it('rejects unauthenticated requests with 401', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: orgB, filterIds: [orgB], allowedIds: [orgB] },
        auth: null,
        request: new Request('http://localhost/api/dashboards/analytics/catalog'),
        translate,
      }),
    ).rejects.toMatchObject({ status: 401 })

    expect(() =>
      resolveAuthorizedMultiOrgScope({
        scope: { tenantId, selectedId: orgB, filterIds: [orgB], allowedIds: [orgB] },
        auth: null,
        request: new Request('http://localhost/api/dashboards/analytics/catalog'),
        translate,
      }),
    ).toThrow(CrudHttpError)
  })

  it('rejects unresolved scope sentinel with 400', () => {
    expect(() =>
      resolveAuthorizedMultiOrgScope({
        scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
        auth: { sub: userId, tenantId, orgId: orgA },
        request: new Request('http://localhost/api/dashboards/analytics/catalog'),
        translate,
      }),
    ).toThrow(expect.objectContaining({ status: 400 }))
  })

  it('rejects non-superadmin tenant mismatch with 403', () => {
    expect(() =>
      resolveAuthorizedMultiOrgScope({
        scope: { tenantId: otherTenantId, selectedId: orgB, filterIds: [orgB], allowedIds: [orgB] },
        auth: { sub: userId, tenantId, orgId: orgA, isSuperAdmin: false },
        request: new Request('http://localhost/api/dashboards/analytics/catalog'),
        translate,
      }),
    ).toThrow(expect.objectContaining({ status: 403 }))
  })

  it('rejects selectionRejected on GET with 422 and clears om_selected_org cookie', async () => {
    let caught: unknown
    try {
      throwIfSelectionRejected(
        { tenantId, selectedId: orgA, filterIds: [orgA], allowedIds: [orgA], selectionRejected: true },
        new Request('http://localhost/api/dashboards/analytics/catalog', { method: 'GET' }),
        translate,
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CrudHttpError)
    const response = buildCrudErrorResponse(caught as CrudHttpError)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('rejects selectionRejected on POST with 422 without clearing om_selected_org cookie', async () => {
    let caught: unknown
    try {
      throwIfSelectionRejected(
        { tenantId, selectedId: orgA, filterIds: [orgA], allowedIds: [orgA], selectionRejected: true },
        new Request('http://localhost/api/dashboards/widgets/data', { method: 'POST' }),
        translate,
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CrudHttpError)
    const response = buildCrudErrorResponse(caught as CrudHttpError)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('rejects selectionRejected with empty allowedIds as 403 Forbidden', () => {
    expect(() =>
      throwIfSelectionRejected(
        { tenantId, selectedId: null, filterIds: [], allowedIds: [], selectionRejected: true },
        new Request('http://localhost/api/dashboards/analytics/catalog', { method: 'GET' }),
        translate,
      ),
    ).toThrow(expect.objectContaining({ status: 403 }))
  })

  it('never falls back to home auth.orgId in multi-org scope', () => {
    const resolved = resolveAuthorizedMultiOrgScope({
      scope: { tenantId, selectedId: null, filterIds: [orgB, orgC], allowedIds: [orgB, orgC] },
      auth: { sub: userId, tenantId, orgId: orgA, isSuperAdmin: false },
      request: new Request('http://localhost/api/dashboards/analytics/catalog'),
      translate,
      emptyScopeBehavior: 'empty',
    })
    expect(resolved.isEmpty).toBe(false)
    expect(resolved.selectedOrganizationId).toBeNull()
    expect(resolved.organizationIds).toEqual([orgB, orgC])
    expect(resolved.scopedAuth.orgId).toBeNull()
  })

  it('intersects filterIds with allowedIds so disallowed organizations are never included', () => {
    const resolved = resolveAuthorizedMultiOrgScope({
      scope: { tenantId, selectedId: null, filterIds: [orgA, orgB], allowedIds: [orgB] },
      auth: { sub: userId, tenantId, orgId: orgA, isSuperAdmin: false },
      request: new Request('http://localhost/api/dashboards/analytics/catalog'),
      translate,
    })
    expect(resolved.organizationIds).toEqual([orgB])
  })

  it('keeps only the selected parent organization when filterIds and allowedIds include authorized descendants', async () => {
    const parentWithChildScope = {
      tenantId,
      selectedId: orgA,
      filterIds: [orgA, orgB],
      allowedIds: [orgA, orgB],
    }
    const auth = { sub: userId, tenantId, orgId: orgA, isSuperAdmin: false }

    const multi = resolveAuthorizedMultiOrgScope({
      scope: parentWithChildScope,
      auth,
      request: new Request('http://localhost/api/dashboards/widgets/data', { method: 'POST' }),
      translate,
    })
    expect(multi.selectedOrganizationId).toBe(orgA)
    expect(multi.organizationIds).toEqual([orgA])
    expect(multi.scopedAuth.orgId).toBe(orgA)

    const single = await resolveAuthorizedSingleOrgScope({
      scope: parentWithChildScope,
      auth,
      request: new Request('http://localhost/api/dashboards/layout', { method: 'PUT' }),
      translate,
    })
    expect(single.organizationId).toBe(orgA)
    expect(single.organizationIds).toEqual([orgA])

    const superMulti = resolveAuthorizedMultiOrgScope({
      scope: { tenantId, selectedId: orgA, filterIds: [orgA, orgB], allowedIds: null },
      auth: { sub: userId, tenantId, orgId: orgA, isSuperAdmin: true },
      request: new Request('http://localhost/api/dashboards/widgets/data', { method: 'POST' }),
      translate,
    })
    expect(superMulti.organizationIds).toEqual([orgA])

    const unselected = resolveAuthorizedMultiOrgScope({
      scope: { tenantId, selectedId: null, filterIds: [orgA, orgB, orgC], allowedIds: [orgA, orgB] },
      auth,
      request: new Request('http://localhost/api/dashboards/widgets/data', { method: 'POST' }),
      translate,
    })
    expect(unselected.selectedOrganizationId).toBeNull()
    expect(unselected.organizationIds).toEqual([orgA, orgB])

    expect(() =>
      resolveAuthorizedMultiOrgScope({
        scope: { tenantId, selectedId: orgA, filterIds: [orgB], allowedIds: [orgA, orgB] },
        auth,
        request: new Request('http://localhost/api/dashboards/widgets/data', { method: 'POST' }),
        translate,
      }),
    ).toThrow(expect.objectContaining({ status: 403 }))
  })

  it('supports emptyScopeBehavior empty vs forbid', () => {
    const emptyScope = { tenantId, selectedId: null, filterIds: [], allowedIds: [] }
    const emptyResult = resolveAuthorizedMultiOrgScope({
      scope: emptyScope,
      auth: { sub: userId, tenantId, orgId: orgA },
      request: new Request('http://localhost/api/dashboards/analytics/catalog'),
      translate,
      emptyScopeBehavior: 'empty',
    })
    expect(emptyResult.isEmpty).toBe(true)
    expect(emptyResult.organizationIds).toEqual([])
    expect(emptyResult.selectedOrganizationId).toBeNull()

    expect(() =>
      resolveAuthorizedMultiOrgScope({
        scope: emptyScope,
        auth: { sub: userId, tenantId, orgId: orgA },
        request: new Request('http://localhost/api/dashboards/generate', { method: 'POST' }),
        translate,
        emptyScopeBehavior: 'forbid',
      }),
    ).toThrow(expect.objectContaining({ status: 403 }))
  })

  it('createScopedFeatureChecker never evaluates unauthorized home orgA', async () => {
    const check = jest.fn(async (_sub: string, _features: string[], scope: { organizationId?: string | null }) => (
      scope.organizationId === orgA
    ))
    const resolved = resolveAuthorizedMultiOrgScope({
      scope: { tenantId, selectedId: null, filterIds: [orgB, orgC], allowedIds: [orgB, orgC] },
      auth: { sub: userId, tenantId, orgId: orgA },
      request: new Request('http://localhost/api/dashboards/analytics/catalog'),
      translate,
    })
    const featureChecker = createScopedFeatureChecker({
      rbacService: { userHasAllFeatures: check },
      userId,
      resolved,
    })

    expect(await featureChecker(['sales.orders.view'])).toBe(false)
    expect(check).toHaveBeenCalledWith(userId, ['sales.orders.view'], { tenantId, organizationId: orgB })
    expect(check).toHaveBeenCalledWith(userId, ['sales.orders.view'], { tenantId, organizationId: orgC })
    expect(check).not.toHaveBeenCalledWith(userId, ['sales.orders.view'], { tenantId, organizationId: orgA })

    // Repeated check for the same feature set reuses the memoized result without re-calling RBAC.
    const callsBefore = check.mock.calls.length
    expect(await featureChecker(['sales.orders.view'])).toBe(false)
    expect(check).toHaveBeenCalledTimes(callsBefore)
  })

  it('supports superadmin unrestricted all-orgs, cross-tenant, and selected single-org scopes', async () => {
    const superAuth = { sub: userId, tenantId, orgId: null, isSuperAdmin: true }

    const allOrgs = resolveAuthorizedMultiOrgScope({
      scope: { tenantId: otherTenantId, selectedId: null, filterIds: null, allowedIds: null },
      auth: superAuth,
      request: new Request('http://localhost/api/dashboards/analytics/catalog'),
      translate,
    })
    expect(allOrgs.tenantId).toBe(otherTenantId)
    expect(allOrgs.selectedOrganizationId).toBeNull()
    expect(allOrgs.organizationIds).toBeNull()
    expect(allOrgs.isEmpty).toBe(false)
    expect(allOrgs.scopedAuth.tenantId).toBe(otherTenantId)

    const single = await resolveAuthorizedSingleOrgScope({
      scope: { tenantId: otherTenantId, selectedId: orgB, filterIds: [orgB], allowedIds: null },
      auth: superAuth,
      request: new Request('http://localhost/api/dashboards/layout', { method: 'PUT' }),
      translate,
    })
    expect(single.tenantId).toBe(otherTenantId)
    expect(single.organizationId).toBe(orgB)
    expect(single.organizationIds).toEqual([orgB])
    expect(single.scopedAuth.orgId).toBe(orgB)
  })

  it('enforces resolveAuthorizedSingleOrgScope rejection, empty scope, __all__ cookie, and requestedOrganizationId guards', async () => {
    const regularAuth = { sub: userId, tenantId, orgId: orgA, isSuperAdmin: false }

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: orgA, filterIds: [orgA], allowedIds: [orgA], selectionRejected: true },
        auth: regularAuth,
        request: new Request('http://localhost/api/dashboards/layout', { method: 'GET' }),
        translate,
      }),
    ).rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'organization_selection_invalid' }) })

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: null, filterIds: [], allowedIds: [] },
        auth: regularAuth,
        request: new Request('http://localhost/api/dashboards/layout', { method: 'PUT' }),
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: null, filterIds: [orgA, orgB], allowedIds: [orgA, orgB] },
        auth: regularAuth,
        request: new Request('http://localhost/api/dashboards/layout', {
          method: 'PUT',
          headers: { cookie: 'om_selected_org=__all__' },
        }),
        translate,
      }),
    ).rejects.toMatchObject({ status: 400 })

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: orgB, filterIds: [orgB], allowedIds: [orgB] },
        auth: regularAuth,
        request: new Request('http://localhost/api/dashboards/layout', { method: 'PUT' }),
        requestedOrganizationId: orgA,
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })

    const ok = await resolveAuthorizedSingleOrgScope({
      scope: { tenantId, selectedId: orgB, filterIds: [orgB], allowedIds: [orgB] },
      auth: regularAuth,
      request: new Request('http://localhost/api/dashboards/layout', { method: 'PUT' }),
      requestedOrganizationId: orgB,
      translate,
    })
    expect(ok.organizationId).toBe(orgB)
    expect(ok.scopedAuth.orgId).toBe(orgB)

    // requestedOrganizationId === '__all__' -> 400
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: orgB, filterIds: [orgB], allowedIds: [orgB] },
        auth: regularAuth,
        request: new Request('http://localhost/api/dashboards/layout', { method: 'PUT' }),
        requestedOrganizationId: '__all__',
        translate,
      }),
    ).rejects.toMatchObject({ status: 400 })

    // requestedOrganizationId + selectionRejected -> 403 (forbid) vs 422 (invalid_selection)
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: orgA, filterIds: [orgA], allowedIds: [orgA], selectionRejected: true },
        auth: regularAuth,
        request: new Request('http://localhost/api/dashboards/layout', { method: 'PUT' }),
        requestedOrganizationId: orgC,
        rejectedBodyOrganizationStatus: 'forbid',
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: orgA, filterIds: [orgA], allowedIds: [orgA], selectionRejected: true },
        auth: regularAuth,
        request: new Request('http://localhost/api/dashboards/layout', { method: 'PUT' }),
        requestedOrganizationId: orgC,
        rejectedBodyOrganizationStatus: 'invalid_selection',
        translate,
      }),
    ).rejects.toMatchObject({ status: 422, body: expect.objectContaining({ code: 'organization_selection_invalid' }) })

    // superadmin with unrestricted all-orgs scope and no om_selected_org cookie falls back to home org via container
    const superHomeAuth = { sub: userId, tenantId, orgId: orgB, isSuperAdmin: true }
    mockScope.mockResolvedValueOnce({ tenantId, selectedId: orgB, filterIds: [orgB], allowedIds: null })
    const superDefault = await resolveAuthorizedSingleOrgScope({
      container: container as never,
      scope: { tenantId, selectedId: null, filterIds: null, allowedIds: null },
      auth: superHomeAuth,
      request: new Request('http://localhost/api/dashboards/layout', { method: 'PUT' }),
      translate,
    })
    expect(superDefault.organizationId).toBe(orgB)
    expect(superDefault.scopedAuth.orgId).toBe(orgB)
  })

  it('isUnrestrictedAllOrganizationsScope returns false when selectionRejected is true', () => {
    expect(isUnrestrictedAllOrganizationsScope({
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })).toBe(true)
    expect(isUnrestrictedAllOrganizationsScope({
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      selectionRejected: true,
    })).toBe(false)
  })
})

describe('dashboards API routes fail-closed organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateWidgetDataService.mockImplementation(() => ({ fetchWidgetData: mockFetchWidgetData }))
    em.fork.mockReturnValue(em)
    em.find.mockResolvedValue([])
    em.findOne.mockResolvedValue(null)
    mockAuth.mockResolvedValue({ sub: userId, tenantId, orgId: orgA, isSuperAdmin: false })
    mockUserDataSubject.mockResolvedValue(userId)
    mockFindWithDecryption.mockResolvedValue([])
    mockDashboardOrg.mockResolvedValue(orgB)
    mockFetchWidgetData.mockResolvedValue({
      value: 1,
      data: [],
      metadata: { fetchedAt: '2026-12-10T00:00:00.000Z', recordCount: 1 },
    })
    mockComputeInsights.mockResolvedValue({
      metrics: [],
      findings: [],
      digest: null,
      aiAvailable: false,
      cached: false,
    })
    rbacService.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['dashboards.admin.assign-widgets'], organizations: [orgB] })
    rbacService.userHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId?: string | null }) => scope.organizationId === orgB,
    )
    rbacService.getGrantedFeatures.mockResolvedValue(['analytics.view', 'sales.orders.view'])
    rbacService.getEffectiveFeatures.mockResolvedValue(['dashboards.configure', 'sales.orders.view'])
    rbacService.resolveFeatureOrganizationAccess.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (orgs: Array<{ id: string }>) => orgs.filter((o) => o.id === orgB).map((o) => o.id),
    })
  })

  it('GET /api/dashboards/analytics/catalog rejects selectionRejected with 422 and clears cookie', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })

    const res = await analyticsCatalogGet(new Request('http://localhost/api/dashboards/analytics/catalog', {
      method: 'GET',
      headers: { cookie: `om_selected_org=${orgC}` },
    }))

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(rbacService.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('GET /api/dashboards/analytics/catalog returns empty entities for empty scope without falling back to home orgA', async () => {
    mockScope.mockResolvedValueOnce({ tenantId, selectedId: null, filterIds: [], allowedIds: [] })

    const res = await analyticsCatalogGet(new Request('http://localhost/api/dashboards/analytics/catalog'))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ entities: [] })
    expect(rbacService.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('POST /api/dashboards/analytics/custom-metric/ai rejects selectionRejected with 422 without clearing cookie', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })

    const res = await customMetricAiPost(new Request('http://localhost/api/dashboards/analytics/custom-metric/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `om_selected_org=${orgC}` },
      body: JSON.stringify({ prompt: 'Orders per day' }),
    }))

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(rbacService.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('POST /api/dashboards/analytics/filter-values rejects selectionRejected with 422', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })

    const res = await filterValuesPost(new Request('http://localhost/api/dashboards/analytics/filter-values', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `om_selected_org=${orgC}` },
      body: JSON.stringify({ entityTypes: ['sales:orders'], filterId: 'status' }),
    }))

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(mockFetchWidgetData).not.toHaveBeenCalled()
  })

  it('GET /api/dashboards/attention rejects selectionRejected with 422 and clears cookie', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })

    const res = await attentionGet(new Request('http://localhost/api/dashboards/attention', {
      method: 'GET',
      headers: { cookie: `om_selected_org=${orgC}` },
    }))

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('GET /api/dashboards/attention does not pass raw home auth.orgId to state query in multi-org scope', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [orgB, orgC],
      allowedIds: [orgB, orgC],
    })

    const res = await attentionGet(new Request('http://localhost/api/dashboards/attention', { method: 'GET' }))

    expect(res.status).toBe(200)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      { userId, tenantId, organizationId: null },
      {},
      { tenantId, organizationId: null },
    )
  })

  it('POST /api/dashboards/generate rejects selectionRejected with 422 and empty scope with 403', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })
    const rejected = await generatePost(new Request('http://localhost/api/dashboards/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `om_selected_org=${orgC}` },
      body: JSON.stringify({ goal: 'Sales overview' }),
    }))
    expect(rejected.status).toBe(422)
    expect(await rejected.json()).toMatchObject({ code: 'organization_selection_invalid' })

    mockScope.mockResolvedValueOnce({ tenantId, selectedId: null, filterIds: [], allowedIds: [] })
    const empty = await generatePost(new Request('http://localhost/api/dashboards/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'Sales overview' }),
    }))
    expect(empty.status).toBe(403)
  })

  it('POST /api/dashboards/generate uses authorized orgB instead of home orgA when multi-org scope excludes orgA', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [orgB],
      allowedIds: [orgB],
    })

    const res = await generatePost(new Request('http://localhost/api/dashboards/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'Sales overview' }),
    }))

    expect(res.status).toBe(200)
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(userId, ['dashboards.configure'], {
      tenantId,
      organizationId: orgB,
    })
    expect(rbacService.userHasAllFeatures).not.toHaveBeenCalledWith(
      userId,
      expect.anything(),
      expect.objectContaining({ organizationId: orgA }),
    )
  })

  it('POST /api/dashboards/generate resolves the org with dashboards.configure under multi-org [orgA, orgB] scope', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [orgA, orgB],
      allowedIds: [orgA, orgB],
    })

    const res = await generatePost(new Request('http://localhost/api/dashboards/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'Sales overview' }),
    }))

    expect(res.status).toBe(200)
    expect(rbacService.getEffectiveFeatures).toHaveBeenCalledWith(userId, {
      tenantId,
      organizationId: orgB,
    })
  })

  it('GET /api/dashboards/insights rejects selectionRejected with 422 and clears cookie', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })

    const res = await insightsGet(new Request('http://localhost/api/dashboards/insights?from=2026-06-01&to=2026-06-30', {
      method: 'GET',
      headers: { cookie: `om_selected_org=${orgC}` },
    }))

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockComputeInsights).not.toHaveBeenCalled()
  })

  it('POST /api/dashboards/widgets/data rejects selectionRejected with 422 and never falls back to home orgA', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })

    const res = await widgetDataPost(new Request('http://localhost/api/dashboards/widgets/data', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `om_selected_org=${orgC}` },
      body: JSON.stringify({
        entityType: 'sales:orders',
        metric: { field: 'id', aggregate: 'count' },
      }),
    }))

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(mockFetchWidgetData).not.toHaveBeenCalled()
  })

  it('POST /api/dashboards/widgets/data/batch rejects selectionRejected with 422 and never evaluates home orgA', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })

    const res = await widgetDataBatchPost(new Request('http://localhost/api/dashboards/widgets/data/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `om_selected_org=${orgC}` },
      body: JSON.stringify({
        requests: [{ id: 'w1', request: { entityType: 'sales:orders', metric: { field: 'id', aggregate: 'count' } } }],
      }),
    }))

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(mockFetchWidgetData).not.toHaveBeenCalled()
  })

  it('POST /api/dashboards/widgets/data/batch passes rbacOrganizationId=null (not home orgA) for multi-org scope', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [orgB, orgC],
      allowedIds: [orgB, orgC],
    })
    em.find.mockResolvedValueOnce([
      { id: orgB, ancestorIds: [] },
      { id: orgC, ancestorIds: [] },
    ])

    const res = await widgetDataBatchPost(new Request('http://localhost/api/dashboards/widgets/data/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requests: [{ id: 'w1', request: { entityType: 'sales:orders', metric: { field: 'id', aggregate: 'count' } } }],
      }),
    }))

    expect(res.status).toBe(200)
    expect(rbacService.getGrantedFeatures).toHaveBeenCalledWith(userId, {
      tenantId,
      organizationId: null,
    })
  })

  it('POST /api/dashboards/widgets/data keeps selected parent total isolated from authorized child while preserving unselected multi-org totals', async () => {
    const amountsByOrg: Record<string, number> = { [orgA]: 400, [orgB]: 55 }
    rbacService.userHasAllFeatures.mockResolvedValue(true)
    rbacService.resolveFeatureOrganizationAccess.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (orgs: Array<{ id: string }>) => orgs.map((o) => o.id),
    })
    mockCreateWidgetDataService.mockImplementation((_em: unknown, scopeArg: { organizationIds?: string[] }) => ({
      fetchWidgetData: jest.fn(async () => {
        const ids = scopeArg.organizationIds ?? []
        const sum = ids.reduce((total, id) => total + (amountsByOrg[id] ?? 0), 0)
        return {
          value: sum,
          data: [],
          metadata: { fetchedAt: '2026-12-10T00:00:00.000Z', recordCount: ids.length },
        }
      }),
    }))

    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA, orgB],
      allowedIds: [orgA, orgB],
    })
    const parentRes = await widgetDataPost(new Request('http://localhost/api/dashboards/widgets/data', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `om_selected_org=${orgA}` },
      body: JSON.stringify({
        entityType: 'sales:orders',
        metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
      }),
    }))
    expect(parentRes.status).toBe(200)
    expect(await parentRes.json()).toMatchObject({ value: 400 })
    expect(mockCreateWidgetDataService).toHaveBeenLastCalledWith(
      em,
      expect.objectContaining({ organizationIds: [orgA] }),
      analyticsRegistry,
      cache,
      undefined,
      expect.anything(),
      expect.objectContaining({ rbacOrganizationId: orgA }),
    )

    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [orgA, orgB],
      allowedIds: [orgA, orgB],
    })
    em.find.mockResolvedValueOnce([
      { id: orgA, ancestorIds: [] },
      { id: orgB, ancestorIds: [orgA] },
    ])
    const multiRes = await widgetDataPost(new Request('http://localhost/api/dashboards/widgets/data', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        entityType: 'sales:orders',
        metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
      }),
    }))
    expect(multiRes.status).toBe(200)
    expect(await multiRes.json()).toMatchObject({ value: 455 })
    expect(mockCreateWidgetDataService).toHaveBeenLastCalledWith(
      em,
      expect.objectContaining({ organizationIds: [orgA, orgB] }),
      analyticsRegistry,
      cache,
      undefined,
      expect.anything(),
      expect.objectContaining({ rbacOrganizationId: null }),
    )
  })

  it('POST /api/dashboards/widgets/data/batch keeps selected parent total isolated from authorized child while preserving unselected multi-org totals', async () => {
    const amountsByOrg: Record<string, number> = { [orgA]: 400, [orgB]: 55 }
    rbacService.userHasAllFeatures.mockResolvedValue(true)
    rbacService.resolveFeatureOrganizationAccess.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (orgs: Array<{ id: string }>) => orgs.map((o) => o.id),
    })
    mockCreateWidgetDataService.mockImplementation((_em: unknown, scopeArg: { organizationIds?: string[] }) => ({
      fetchWidgetData: jest.fn(async () => {
        const ids = scopeArg.organizationIds ?? []
        const sum = ids.reduce((total, id) => total + (amountsByOrg[id] ?? 0), 0)
        return {
          value: sum,
          data: [],
          metadata: { fetchedAt: '2026-12-10T00:00:00.000Z', recordCount: ids.length },
        }
      }),
    }))

    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA, orgB],
      allowedIds: [orgA, orgB],
    })
    const parentBatchRes = await widgetDataBatchPost(new Request('http://localhost/api/dashboards/widgets/data/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `om_selected_org=${orgA}` },
      body: JSON.stringify({
        requests: [{ id: 'w1', request: { entityType: 'sales:orders', metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' } } }],
      }),
    }))
    expect(parentBatchRes.status).toBe(200)
    expect(await parentBatchRes.json()).toMatchObject({
      results: [{ id: 'w1', ok: true, data: { value: 400 } }],
    })
    expect(mockCreateWidgetDataService).toHaveBeenLastCalledWith(
      em,
      expect.objectContaining({ organizationIds: [orgA] }),
      analyticsRegistry,
      cache,
      undefined,
      expect.anything(),
      expect.objectContaining({ rbacOrganizationId: orgA }),
    )

    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [orgA, orgB],
      allowedIds: [orgA, orgB],
    })
    em.find.mockResolvedValueOnce([
      { id: orgA, ancestorIds: [] },
      { id: orgB, ancestorIds: [orgA] },
    ])
    const multiBatchRes = await widgetDataBatchPost(new Request('http://localhost/api/dashboards/widgets/data/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requests: [{ id: 'w1', request: { entityType: 'sales:orders', metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' } } }],
      }),
    }))
    expect(multiBatchRes.status).toBe(200)
    expect(await multiBatchRes.json()).toMatchObject({
      results: [{ id: 'w1', ok: true, data: { value: 455 } }],
    })
    expect(mockCreateWidgetDataService).toHaveBeenLastCalledWith(
      em,
      expect.objectContaining({ organizationIds: [orgA, orgB] }),
      analyticsRegistry,
      cache,
      undefined,
      expect.anything(),
      expect.objectContaining({ rbacOrganizationId: null }),
    )
  })

  it('GET and PUT /api/dashboards/users/widgets reject selectionRejected scope from resolveOrganizationScopeForRequest', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })
    const getRes = await userWidgetsGet(new Request(`http://localhost/api/dashboards/users/widgets?userId=${targetUserId}`, {
      method: 'GET',
      headers: { cookie: `om_selected_org=${orgC}` },
    }))
    expect(getRes.status).toBe(422)
    expect(await getRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(getRes.headers.get('set-cookie')).toContain('om_selected_org=;')

    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })
    const putRes = await userWidgetsPut(new Request('http://localhost/api/dashboards/users/widgets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: `om_selected_org=${orgC}` },
      body: JSON.stringify({ userId: targetUserId, mode: 'override', widgetIds: ['sales-summary'] }),
    }))
    expect(putRes.status).toBe(422)
    expect(await putRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(putRes.headers.get('set-cookie')).toBeNull()
  })

  it('GET /api/dashboards/users/widgets fails closed when filterIds is explicitly empty even if allowedIds is null', async () => {
    mockScope.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: null,
    })
    em.findOne.mockResolvedValueOnce({ id: targetUserId, tenantId, organizationId: orgB })

    const res = await userWidgetsGet(new Request(`http://localhost/api/dashboards/users/widgets?userId=${targetUserId}`))

    expect(res.status).toBe(403)
  })
})
