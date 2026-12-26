/** @jest-environment node */
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'

const mockGetCustomerAuth = jest.fn()
const mockRequireCustomerFeature = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockEm = {
  findOne: jest.fn(),
  transactional: jest.fn(async (work: (tx: typeof mockEm) => Promise<unknown>) => work(mockEm)),
}
const mockSoftDelete = jest.fn()
const mockRevokeAllUserSessions = jest.fn()
const mockInvalidateUserCache = jest.fn()
const mockEmit = jest.fn(async () => undefined)

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'customerRbacService') return { loadAcl: async () => ({ isPortalAdmin: true }), invalidateUserCache: mockInvalidateUserCache }
    if (token === 'customerUserService') return { softDelete: mockSoftDelete }
    if (token === 'customerSessionService') return { revokeAllUserSessions: mockRevokeAllUserSessions }
    return null
  }),
}

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (req: Request) => mockGetCustomerAuth(req),
  requireCustomerFeature: (...args: unknown[]) => mockRequireCustomerFeature(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

import { DELETE } from '../users/[id]'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
const ACTOR_ID = '44444444-4444-4444-8444-444444444444'
const TARGET_ID = '55555555-5555-4555-8555-555555555555'

describe('portal DELETE /api/customer_accounts/portal/users/[id]', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetCustomerAuth.mockResolvedValue({
      sub: ACTOR_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      customerEntityId: COMPANY_ID,
    })
    mockRequireCustomerFeature.mockResolvedValue(undefined)
  })

  it('scopes the target lookup by tenant, organization, and company and passes scope to softDelete', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: TARGET_ID,
      email: 'member@example.com',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      customerEntityId: COMPANY_ID,
    })

    const res = await DELETE(
      new Request(`http://localhost/api/customer_accounts/portal/users/${TARGET_ID}`, { method: 'DELETE' }),
      { params: { id: TARGET_ID } },
    )

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      CustomerUser,
      {
        id: TARGET_ID,
        customerEntityId: COMPANY_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        deletedAt: null,
      },
      expect.objectContaining({ refresh: true }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockSoftDelete).toHaveBeenCalledWith(
      TARGET_ID,
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      },
      { ownerTx: mockEm },
    )
    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(TARGET_ID)
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(TARGET_ID, TENANT_ID)
  })

  it('returns 404 without mutating when target user is outside tenant/organization/company scope', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)

    const res = await DELETE(
      new Request(`http://localhost/api/customer_accounts/portal/users/${TARGET_ID}`, { method: 'DELETE' }),
      { params: { id: TARGET_ID } },
    )

    expect(res.status).toBe(404)
    expect(mockSoftDelete).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })
})
