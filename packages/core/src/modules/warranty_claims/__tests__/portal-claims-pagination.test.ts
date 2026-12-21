const mockEntityManager = { count: jest.fn(async () => 3) }
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => mockEntityManager }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('../lib/portalAuthGuard', () => ({
  resolveAuthorizedLinkedCustomerAuth: async () => ({
    sub: 'portal-user',
    tenantId: 'tenant',
    orgId: 'organization',
    customerEntityId: 'customer',
  }),
}))

import { GET } from '../api/portal/claims/route'
import { WarrantyClaim } from '../data/entities'

describe('portal warranty claims pagination', () => {
  it('orders timestamp ties by claim ID before applying the page offset', async () => {
    mockFindWithDecryption.mockResolvedValue([])
    const response = await GET(new Request('http://localhost/api/warranty_claims/portal/claims?page=2&pageSize=2'))

    expect(response.status).toBe(200)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      mockEntityManager,
      WarrantyClaim,
      expect.objectContaining({ tenantId: 'tenant', organizationId: 'organization', customerId: 'customer' }),
      { orderBy: { createdAt: 'DESC', id: 'DESC' }, limit: 2, offset: 2 },
      { tenantId: 'tenant', organizationId: 'organization' },
    )
  })
})
