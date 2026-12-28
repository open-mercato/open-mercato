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

  it('continues past 500 non-matches using the last scanned id, even on empty pages', async () => {
    const products = Array.from({ length: 501 }, (_, i) => ({
      id: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`, hs_code: i === 500 ? '1801' : '210120',
    }))
    mockQuery.mockImplementation(async (_entity: unknown, options: QueryOptions) => {
      expect(options.sort).toEqual([{ field: 'id', dir: 'asc' }])
      const filters = options.filters as Array<{ field: string; op: string; value: string }>
      const cursor = filters.find((filter) => filter.field === 'id' && filter.op === 'gt')?.value ?? ''
      return { items: products.filter(({ id }) => id > cursor).slice(0, 100) }
    })
    let after = ''
    for (let i = 0; i < 6; i++) {
      const res = await getHandler(new Request(`http://localhost/api/eudr/product-mappings/suggestions${after}`))
      const body = await res.json()
      if (i < 5) {
        expect(body.items).toEqual([])
        expect(body.nextCursor).toBe(products[i * 100 + 99].id)
        after = `?after=${body.nextCursor}`
      } else {
        expect(body.items[0].productId).toBe(products[500].id)
        expect(body.nextCursor).toBeNull()
      }
    }
  })

  it('rejects invalid cursors and distinguishes a failed catalog query from no matches', async () => {
    const url = 'http://localhost/api/eudr/product-mappings/suggestions'
    expect((await getHandler(new Request(url + '?after=bad'))).status).toBe(400)
    expect(mockQuery).not.toHaveBeenCalled()
    mockQuery.mockRejectedValueOnce(new Error('catalog unavailable'))
    expect((await getHandler(new Request(url))).status).toBe(500)
  })

  it('prefers the dispatcher-bound route feature context', async () => {
    const request = new Request('http://localhost/api/eudr/product-mappings/suggestions')
    bindRouteFeatureContext(request, { requireFeatures: ['eudr.mappings.view'], effectiveOrganizationId: 'org-effective' })
    await getHandler(request)
    const options = mockQuery.mock.calls[0][1] as QueryOptions
    expect(options.accessSubject).toMatchObject({ userId: 'user-1', effectiveOrganizationId: 'org-effective' })
  })
})
