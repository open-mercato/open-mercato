import { E } from '#generated/entities.ids.generated'
import { GET } from '../route'

const mockFindWithDecryption = jest.fn()
const mockFilterRows = jest.fn()
const mockResolveGuard = jest.fn()
const mockUserHasAllFeatures = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => (name === 'rbacService' ? { userHasAllFeatures: mockUserHasAllFeatures } : {}),
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(async () => ({
    organizationId: 'org-1',
    scope: { tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], selectionRejected: false },
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/access/route', () => ({
  resolveRouteRecordReadGuard: (...args: unknown[]) => mockResolveGuard(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key })),
}))

const FIRST = '11111111-1111-4111-8111-111111111111'
const HIDDEN = '22222222-2222-4222-8222-222222222222'

describe('GET /api/sales/dashboard/order-watch', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveGuard.mockReturnValue({ filterRows: mockFilterRows })
    mockFindWithDecryption.mockResolvedValue([
      { id: FIRST, orderNumber: 'SO-1', customerEntityId: null, organizationId: 'org-1' },
      { id: HIDDEN, orderNumber: 'SO-2', customerEntityId: null, organizationId: 'org-1' },
    ])
    mockFilterRows.mockImplementation(async (_entityId: string, rows: Array<{ id: string }>) => rows.filter((row) => row.id !== HIDDEN))
  })

  it('leaves out watched orders the record access guard does not let the user read', async () => {
    const response = await GET(new Request(`http://localhost/api/sales/dashboard/order-watch?ids=${FIRST},${HIDDEN}`))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.records).toEqual([{ id: FIRST, orderNumber: 'SO-1', customerId: null }])
    expect(mockFilterRows).toHaveBeenCalledWith(E.sales.sales_order, expect.any(Array), expect.any(Function), expect.any(Function))
    const [, , getId, getOrganizationId] = mockFilterRows.mock.calls[0]
    expect(getId({ id: FIRST, organizationId: 'org-1' })).toBe(FIRST)
    expect(getOrganizationId({ id: FIRST, organizationId: 'org-1' })).toBe('org-1')
  })
})
