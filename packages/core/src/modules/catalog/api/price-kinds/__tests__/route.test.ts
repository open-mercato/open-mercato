const mockCrudGet = jest.fn(async () => new Response(JSON.stringify({ items: [{ id: 'pk-1', code: 'regular' }] }), { status: 200 }))
const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockResolveFeatureCheckContext = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({
    GET: mockCrudGet,
    POST: jest.fn(),
    PUT: jest.fn(),
    DELETE: jest.fn(),
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (...args: unknown[]) => mockResolveFeatureCheckContext(...args),
}))

import { GET, metadata } from '../route'

describe('GET /api/catalog/price-kinds authorization (#8866)', () => {
  const rbacService = {
    userHasAllFeatures: jest.fn(),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => (name === 'rbacService' ? rbacService : undefined),
    })
    mockResolveFeatureCheckContext.mockResolvedValue({
      organizationId: 'org-1',
      outsideScope: false,
      scope: { tenantId: 'tenant-1' },
      allowedOrganizationIds: ['org-1'],
    })
  })

  it('keeps write methods restricted to catalog.settings.manage', () => {
    expect(metadata.GET).toEqual({ requireAuth: true })
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['catalog.settings.manage'] })
    expect(metadata.PUT).toEqual({ requireAuth: true, requireFeatures: ['catalog.settings.manage'] })
    expect(metadata.DELETE).toEqual({ requireAuth: true, requireFeatures: ['catalog.settings.manage'] })
  })

  it('returns 401 when unauthenticated', async () => {
    mockGetAuthFromRequest.mockResolvedValue(null)
    const response = await GET(new Request('http://localhost/api/catalog/price-kinds'))
    expect(response.status).toBe(401)
    expect(mockCrudGet).not.toHaveBeenCalled()
  })

  it.each([
    'catalog.products.view',
    'catalog.variants.manage',
    'catalog.pricing.manage',
    'catalog.settings.view',
    'catalog.settings.manage',
  ])('allows read access when caller holds %s', async (grantedFeature) => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    rbacService.userHasAllFeatures.mockImplementation(async (_sub: string, required: string[]) => (
      required.length === 1 && required[0] === grantedFeature
    ))

    const response = await GET(new Request('http://localhost/api/catalog/price-kinds?pageSize=100'))
    expect(response.status).toBe(200)
    expect(mockCrudGet).toHaveBeenCalledTimes(1)
  })

  it('returns 403 when caller holds no catalog read/pricing/settings feature', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    rbacService.userHasAllFeatures.mockResolvedValue(false)

    const response = await GET(new Request('http://localhost/api/catalog/price-kinds'))
    expect(response.status).toBe(403)
    expect(mockCrudGet).not.toHaveBeenCalled()
  })

  it('returns 403 when selected organization is outside caller scope', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    mockResolveFeatureCheckContext.mockResolvedValue({
      organizationId: 'org-2',
      outsideScope: true,
      scope: { tenantId: 'tenant-1' },
      allowedOrganizationIds: ['org-1'],
    })
    rbacService.userHasAllFeatures.mockResolvedValue(true)

    const response = await GET(new Request('http://localhost/api/catalog/price-kinds'))
    expect(response.status).toBe(403)
    expect(mockCrudGet).not.toHaveBeenCalled()
  })

  it('returns 403 when resolved organization scope is explicitly empty', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    mockResolveFeatureCheckContext.mockResolvedValue({
      organizationId: null,
      outsideScope: false,
      scope: { tenantId: 'tenant-1' },
      allowedOrganizationIds: [],
    })
    rbacService.userHasAllFeatures.mockResolvedValue(true)

    const response = await GET(new Request('http://localhost/api/catalog/price-kinds'))
    expect(response.status).toBe(403)
    expect(mockCrudGet).not.toHaveBeenCalled()
  })

  it('reuses dispatcher ctx.auth without re-calling getAuthFromRequest', async () => {
    rbacService.userHasAllFeatures.mockResolvedValue(true)

    const response = await GET(new Request('http://localhost/api/catalog/price-kinds'), {
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', roles: ['employee'] },
    })
    expect(response.status).toBe(200)
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()
    expect(mockCrudGet).toHaveBeenCalledTimes(1)
  })
})
