/** @jest-environment node */
import { bindRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockQuery = jest.fn()
const mockFind = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'queryEngine') return { query: mockQuery }
    if (token === 'em') return { find: mockFind }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))

type RouteModule = typeof import('../route')
let getHandler: RouteModule['GET']

beforeAll(async () => {
  getHandler = (await import('../route')).GET
})

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111'

describe('eudr product mapping suggestions route — access subject', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', roles: [] })
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
      tenantId: 'tenant-1',
    })
    mockQuery.mockResolvedValue({ items: [{ id: PRODUCT_ID, title: 'Cocoa beans', sku: 'CB-1', hs_code: '1801' }], total: 1 })
    mockFind.mockResolvedValue([])
  })

  it('reads catalog products as the requesting principal', async () => {
    const response = await getHandler(new Request('http://localhost/api/eudr/product-mappings/suggestions'))
    expect(response.status).toBe(200)
    expect(mockQuery).toHaveBeenCalledTimes(1)
    const options = mockQuery.mock.calls[0][1] as QueryOptions
    expect(options.accessSubject).toEqual({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'tenant-1',
      apiKeyId: null,
      requiredFeatures: ['eudr.mappings.view'],
      effectiveOrganizationId: 'org-1',
    })
    const body = await response.json() as { items: Array<{ productId: string }> }
    expect(body.items.map((item) => item.productId)).toEqual([PRODUCT_ID])
  })

  it('prefers the dispatcher-bound route feature context', async () => {
    const request = new Request('http://localhost/api/eudr/product-mappings/suggestions')
    bindRouteFeatureContext(request, { requireFeatures: ['eudr.mappings.view'], effectiveOrganizationId: 'org-effective' })
    await getHandler(request)
    const options = mockQuery.mock.calls[0][1] as QueryOptions
    expect(options.accessSubject).toMatchObject({ userId: 'user-1', effectiveOrganizationId: 'org-effective' })
  })
})
