/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const customerEntityId = '33333333-3333-4333-8333-333333333333'
const callerId = '44444444-4444-4444-8444-444444444444'
const elevatedRoleId = '66666666-6666-4666-8666-666666666661'
const buyerRoleId = '66666666-6666-4666-8666-666666666662'

const mockGetCustomerAuthFromRequest = jest.fn()
const mockRequireCustomerFeature = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockLoadAcl = jest.fn()
const mockCreateInvitation = jest.fn()
const mockSendInvitationEmail = jest.fn(async () => undefined)
const mockEmitCustomerAccountsEvent = jest.fn(async () => undefined)

const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return {}
    if (token === 'customerRbacService') return { loadAcl: mockLoadAcl }
    if (token === 'customerInvitationService') {
      return {
        createInvitation: mockCreateInvitation,
        rollbackInvitation: jest.fn(async () => undefined),
      }
    }
    throw new Error(`Unexpected token: ${token}`)
  }),
}

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
  requireCustomerFeature: (...args: unknown[]) => mockRequireCustomerFeature(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/rateLimiter', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  customerInviteRateLimitConfig: { points: 10, duration: 60, keyPrefix: 'customer-invite' },
  customerInviteIpRateLimitConfig: { points: 30, duration: 60, keyPrefix: 'customer-invite-ip' },
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/invitationEmail', () => ({
  sendCustomerInvitationEmail: (...args: unknown[]) => mockSendInvitationEmail(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmitCustomerAccountsEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import { CustomerRole, CustomerRoleAcl } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { POST } from '../../users-invite'

function makeInviteRequest(roleIds: string[]): Request {
  return new Request('http://localhost/api/customer_accounts/portal/users-invite', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'invitee@example.com',
      displayName: 'Invitee',
      roleIds,
    }),
  })
}

const elevatedRole = {
  id: elevatedRoleId,
  slug: 'finance_manager',
  name: 'Finance Manager',
  tenantId,
  organizationId,
  customerAssignable: true,
}

const buyerRole = {
  id: buyerRoleId,
  slug: 'buyer',
  name: 'Buyer',
  tenantId,
  organizationId,
  customerAssignable: true,
}

describe('POST /api/customer_accounts/portal/users-invite role ceiling (#9121)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetCustomerAuthFromRequest.mockResolvedValue({
      sub: callerId,
      tenantId,
      orgId: organizationId,
      customerEntityId,
    })
    mockRequireCustomerFeature.mockResolvedValue(undefined)
    mockLoadAcl.mockResolvedValue({
      isPortalAdmin: false,
      features: ['portal.users.manage', 'portal.orders.view'],
    })
    mockCreateInvitation.mockResolvedValue({
      invitation: {
        id: '77777777-7777-4777-8777-777777777777',
        email: 'invitee@example.com',
        customerEntityId,
        expiresAt: new Date('2026-12-20T00:00:00.000Z'),
      },
      rawToken: 'raw-token',
      rollbackState: {},
    })
  })

  it('refuses (403) inviting a user with a role granting features the caller does not hold', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [elevatedRole]
      if (entity === CustomerRoleAcl) {
        return [{ role: elevatedRole, isPortalAdmin: false, featuresJson: ['portal.invoices.pay'] }]
      }
      return []
    })

    const res = await POST(makeInviteRequest([elevatedRoleId]))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot assign a role with permissions you do not hold' })
    expect(mockCreateInvitation).not.toHaveBeenCalled()
    expect(mockSendInvitationEmail).not.toHaveBeenCalled()
  })

  it('refuses (403) inviting a user with a role whose ACL grants isPortalAdmin=true', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [elevatedRole]
      if (entity === CustomerRoleAcl) {
        return [{ role: elevatedRole, isPortalAdmin: true, featuresJson: ['portal.orders.view'] }]
      }
      return []
    })

    const res = await POST(makeInviteRequest([elevatedRoleId]))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot assign a Portal Admin role' })
    expect(mockCreateInvitation).not.toHaveBeenCalled()
  })

  it('allows inviting a user with an assignable role within the caller feature ceiling', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [buyerRole]
      if (entity === CustomerRoleAcl) {
        return [{ role: buyerRole, isPortalAdmin: false, featuresJson: ['portal.orders.view'] }]
      }
      return []
    })

    const res = await POST(makeInviteRequest([buyerRoleId]))

    expect(res.status).toBe(201)
    expect(mockCreateInvitation).toHaveBeenCalledTimes(1)
    expect(mockSendInvitationEmail).toHaveBeenCalledTimes(1)
  })

  it('refuses (403) replacing a pending invitation whose roles exceed the caller privilege ceiling', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, filter: Record<string, unknown>) => {
      if (entity === CustomerRole) {
        const ids = (filter?.id as { $in?: string[] } | undefined)?.$in ?? []
        if (ids.includes(elevatedRoleId)) return [elevatedRole]
        return [buyerRole]
      }
      if (entity === CustomerRoleAcl) {
        const roleFilter = (filter?.role as { $in?: string[] } | undefined)?.$in ?? []
        if (roleFilter.includes(elevatedRoleId)) {
          return [{ role: elevatedRole, isPortalAdmin: false, featuresJson: ['portal.invoices.pay'] }]
        }
        return [{ role: buyerRole, isPortalAdmin: false, featuresJson: ['portal.orders.view'] }]
      }
      return []
    })
    mockCreateInvitation.mockImplementationOnce(async (
      _email: string,
      _scope: unknown,
      options: { assertCanReplaceExisting?: (existing: { roleIdsJson: string[] }, tx: unknown) => Promise<void> },
    ) => {
      await options.assertCanReplaceExisting?.({ roleIdsJson: [elevatedRoleId] }, {})
      return {
        invitation: {
          id: '77777777-7777-4777-8777-777777777777',
          email: 'invitee@example.com',
          customerEntityId,
          expiresAt: new Date('2026-12-20T00:00:00.000Z'),
        },
        rawToken: 'raw-token',
        rollbackState: {},
      }
    })

    const res = await POST(makeInviteRequest([buyerRoleId]))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Cannot modify roles of a user with permissions you do not hold',
    })
    expect(mockSendInvitationEmail).not.toHaveBeenCalled()
  })

  it('refuses (403) replacing a pending invitation that grants a Portal Admin role', async () => {
    const portalAdminRole = {
      id: elevatedRoleId,
      slug: `portal_admin:${organizationId}`,
      name: 'Portal Admin',
      tenantId,
      organizationId,
      customerAssignable: true,
    }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, filter: Record<string, unknown>) => {
      if (entity === CustomerRole) {
        const ids = (filter?.id as { $in?: string[] } | undefined)?.$in ?? []
        if (ids.includes(elevatedRoleId)) return [portalAdminRole]
        return [buyerRole]
      }
      if (entity === CustomerRoleAcl) {
        return [{ role: buyerRole, isPortalAdmin: false, featuresJson: ['portal.orders.view'] }]
      }
      return []
    })
    mockCreateInvitation.mockImplementationOnce(async (
      _email: string,
      _scope: unknown,
      options: { assertCanReplaceExisting?: (existing: { roleIdsJson: string[] }, tx: unknown) => Promise<void> },
    ) => {
      await options.assertCanReplaceExisting?.({ roleIdsJson: [elevatedRoleId] }, {})
      return {
        invitation: {
          id: '77777777-7777-4777-8777-777777777777',
          email: 'invitee@example.com',
          customerEntityId,
          expiresAt: new Date('2026-12-20T00:00:00.000Z'),
        },
        rawToken: 'raw-token',
        rollbackState: {},
      }
    })

    const res = await POST(makeInviteRequest([buyerRoleId]))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Cannot modify roles of a user with protected roles',
    })
    expect(mockSendInvitationEmail).not.toHaveBeenCalled()
  })
})
