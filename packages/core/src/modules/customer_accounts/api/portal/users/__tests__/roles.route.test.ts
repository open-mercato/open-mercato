/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const customerEntityId = '33333333-3333-4333-8333-333333333333'
const callerId = '44444444-4444-4444-8444-444444444444'
const targetUserId = '55555555-5555-4555-8555-555555555555'
const portalAdminRoleId = '66666666-6666-4666-8666-666666666661'
const nonAssignableRoleId = '66666666-6666-4666-8666-666666666662'
const viewerRoleId = '66666666-6666-4666-8666-666666666663'
const buyerRoleId = '66666666-6666-4666-8666-666666666664'
const ordersWildcardRoleId = '66666666-6666-4666-8666-666666666665'

const mockGetCustomerAuthFromRequest = jest.fn()
const mockRequireCustomerFeature = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockLoadAcl = jest.fn()
const mockInvalidateUserCache = jest.fn(async () => undefined)

const tx = {
  nativeDelete: jest.fn(async () => 1),
  create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
  persist: jest.fn(),
}

const em = {
  find: jest.fn(),
  transactional: jest.fn(async (work: (manager: typeof tx) => Promise<void>) => work(tx)),
}

const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return em
    if (token === 'customerRbacService') {
      return {
        loadAcl: mockLoadAcl,
        invalidateUserCache: mockInvalidateUserCache,
      }
    }
    throw new Error(`Unexpected token: ${token}`)
  }),
}

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
  requireCustomerFeature: (...args: unknown[]) => mockRequireCustomerFeature(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import { CustomerRole, CustomerRoleAcl, CustomerUserRole } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { PUT } from '../[id]/roles'

const viewerRole = {
  id: viewerRoleId,
  slug: 'viewer',
  name: 'Viewer',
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

const ordersWildcardRole = {
  id: ordersWildcardRoleId,
  slug: 'orders_manager',
  name: 'Orders Manager',
  tenantId,
  organizationId,
  customerAssignable: true,
}

function makePutRequest(id: string, roleIds: string[]): Request {
  return new Request(`http://localhost/api/customer_accounts/portal/users/${id}/roles`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roleIds }),
  })
}

describe('PUT /api/customer_accounts/portal/users/[id]/roles (#9121)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetCustomerAuthFromRequest.mockResolvedValue({
      sub: callerId,
      tenantId,
      orgId: organizationId,
      customerEntityId,
    })
    mockRequireCustomerFeature.mockResolvedValue(undefined)
    mockFindOneWithDecryption.mockImplementation(async (_em, _entity, where: Record<string, unknown>) => ({
      id: where.id,
      tenantId,
      organizationId,
      customerEntityId,
    }))
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [viewerRole]
      return []
    })
    em.find.mockResolvedValue([])
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return {
          isPortalAdmin: false,
          features: ['portal.users.roles.manage', 'portal.orders.*'],
        }
      }
      return {
        isPortalAdmin: false,
        features: ['portal.orders.view'],
      }
    })
  })

  it('refuses (403) non-portal-admin modifying roles of a target holding portal_admin', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [viewerRole]
      if (entity === CustomerUserRole) {
        return [{ role: { id: portalAdminRoleId, slug: 'portal_admin', organizationId, customerAssignable: false } }]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [viewerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot modify roles of a user with protected roles' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
  })

  it('refuses (403) non-portal-admin modifying roles of a target holding any non-customerAssignable role', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [viewerRole]
      if (entity === CustomerUserRole) {
        return [{ role: { id: nonAssignableRoleId, slug: 'staff_assigned_vip', organizationId, customerAssignable: false } }]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [viewerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot modify roles of a user with protected roles' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
  })

  it('refuses (403) non-portal-admin modifying roles of a target whose ACL has isPortalAdmin=true', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [viewerRole]
      if (entity === CustomerUserRole) {
        return [{ role: viewerRole }]
      }
      return []
    })
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.roles.manage', 'portal.orders.view'] }
      }
      return { isPortalAdmin: true, features: ['portal.*'] }
    })

    const res = await PUT(makePutRequest(targetUserId, [viewerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot modify roles of a Portal Admin' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
  })

  it('refuses (403) self-role modification for non-portal-admins', async () => {
    const res = await PUT(makePutRequest(callerId, [viewerRoleId]), { params: { id: callerId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot modify your own roles' })
    expect(em.transactional).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
  })

  it('refuses (403) non-portal-admin assigning a role granting features the caller does not hold', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where?: { role?: { $in?: string[] } }) => {
      if (entity === CustomerRole) return [buyerRole]
      if (entity === CustomerUserRole) return [{ role: viewerRole }]
      if (entity === CustomerRoleAcl) {
        const ids = where?.role?.$in ?? []
        if (ids.includes(buyerRoleId)) {
          return [{ role: buyerRole, isPortalAdmin: false, featuresJson: ['portal.orders.view', 'portal.quotes.manage'] }]
        }
        return [{ role: viewerRole, isPortalAdmin: false, featuresJson: ['portal.orders.view'] }]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [buyerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot assign a role with permissions you do not hold' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
  })

  it('refuses (403) wildcard escalation when caller holds only concrete feature and role grants wildcard', async () => {
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.roles.manage', 'portal.orders.view'] }
      }
      return { isPortalAdmin: false, features: [] }
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [ordersWildcardRole]
      if (entity === CustomerUserRole) return []
      if (entity === CustomerRoleAcl) {
        return [{ role: ordersWildcardRole, isPortalAdmin: false, featuresJson: ['portal.orders.*'] }]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [ordersWildcardRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot assign a role with permissions you do not hold' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
  })

  it('refuses (403) non-portal-admin assigning a role whose CustomerRoleAcl has isPortalAdmin=true', async () => {
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.*'] }
      }
      return { isPortalAdmin: false, features: [] }
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [buyerRole]
      if (entity === CustomerUserRole) return []
      if (entity === CustomerRoleAcl) {
        return [{ role: buyerRole, isPortalAdmin: true, featuresJson: ['portal.orders.view'] }]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [buyerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot assign a Portal Admin role' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
  })

  it('refuses (403) non-portal-admin assigning portal_admin by slug even without a CustomerRoleAcl row', async () => {
    const portalAdminAssignable = {
      id: portalAdminRoleId,
      slug: 'portal_admin',
      name: 'Portal Admin',
      tenantId,
      organizationId,
      customerAssignable: true,
    }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [portalAdminAssignable]
      if (entity === CustomerUserRole) return []
      if (entity === CustomerRoleAcl) return []
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [portalAdminRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot assign a Portal Admin role' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
  })

  it('refuses (403) replacing roles of a colleague with permissions the caller does not hold (#13952)', async () => {
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.roles.manage', 'portal.orders.view'] }
      }
      return { isPortalAdmin: false, features: ['portal.orders.view', 'portal.quotes.manage'] }
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [viewerRole]
      if (entity === CustomerUserRole) return [{ role: buyerRole }]
      if (entity === CustomerRoleAcl) {
        return [{ role: viewerRole, isPortalAdmin: false, featuresJson: ['portal.orders.view'] }]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [viewerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot modify roles of a user with permissions you do not hold' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
  })

  it('refuses (403) replacing roles of a colleague holding a wildcard feature when caller only holds a concrete feature (#13952)', async () => {
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.roles.manage', 'portal.orders.view'] }
      }
      return { isPortalAdmin: false, features: ['portal.orders.*'] }
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [viewerRole]
      if (entity === CustomerUserRole) return [{ role: ordersWildcardRole }]
      if (entity === CustomerRoleAcl) {
        return [{ role: viewerRole, isPortalAdmin: false, featuresJson: ['portal.orders.view'] }]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [viewerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot modify roles of a user with permissions you do not hold' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
  })

  it('refuses (403) replacing roles when CustomerUserAcl is restrictive but target holds a higher-privileged CustomerRoleAcl (#13952)', async () => {
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.roles.manage', 'portal.orders.view'] }
      }
      return { isPortalAdmin: false, features: ['portal.orders.view'] }
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where?: { role?: { $in?: string[] } }) => {
      if (entity === CustomerRole) return [viewerRole]
      if (entity === CustomerUserRole) return [{ role: buyerRole }]
      if (entity === CustomerRoleAcl) {
        const ids = where?.role?.$in ?? []
        if (ids.includes(buyerRoleId)) {
          return [{ role: buyerRole, isPortalAdmin: false, featuresJson: ['portal.quotes.manage'] }]
        }
        return [{ role: viewerRole, isPortalAdmin: false, featuresJson: ['portal.orders.view'] }]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [viewerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot modify roles of a user with permissions you do not hold' })
    expect(tx.nativeDelete).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
  })

  it('allows non-portal-admin assigning a role whose features are covered by caller wildcard grants', async () => {
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [buyerRole]
      if (entity === CustomerUserRole) return [{ role: viewerRole }]
      if (entity === CustomerRoleAcl) {
        return [{ role: buyerRole, isPortalAdmin: false, featuresJson: ['portal.orders.view', 'portal.orders.create'] }]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [buyerRoleId, buyerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserRole, { user: targetUserId, deletedAt: null })
    expect(tx.persist).toHaveBeenCalledTimes(1)
    expect(tx.create).toHaveBeenCalledWith(
      CustomerUserRole,
      expect.objectContaining({ role: buyerRole }),
    )
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(targetUserId, tenantId)
  })

  it('preserves target existing non-assignable and other-organization roles when Portal Admin updates roles', async () => {
    const otherOrgRoleId = '66666666-6666-4666-8666-666666666669'
    mockLoadAcl.mockResolvedValue({ isPortalAdmin: true, features: ['portal.*'] })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [buyerRole]
      if (entity === CustomerUserRole) {
        return [
          { role: { id: portalAdminRoleId, slug: 'portal_admin', organizationId, customerAssignable: false } },
          { role: { id: nonAssignableRoleId, slug: 'vip_partner', organizationId, customerAssignable: false } },
          { role: { id: otherOrgRoleId, slug: 'other_org_role', organizationId: '99999999-9999-4999-8999-999999999999', customerAssignable: true } },
          { role: viewerRole },
        ]
      }
      return []
    })

    const res = await PUT(makePutRequest(targetUserId, [buyerRoleId]), { params: { id: targetUserId } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserRole, {
      user: targetUserId,
      deletedAt: null,
      role: { $nin: [portalAdminRoleId, nonAssignableRoleId, otherOrgRoleId] },
    })
    expect(tx.persist).toHaveBeenCalledTimes(1)
    expect(tx.create).toHaveBeenCalledWith(
      CustomerUserRole,
      expect.objectContaining({ role: buyerRole }),
    )
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(targetUserId, tenantId)
  })

  it('allows Portal Admin self-role modification while preserving their portal_admin role', async () => {
    mockLoadAcl.mockResolvedValue({ isPortalAdmin: true, features: ['portal.*'] })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerRole) return [buyerRole]
      if (entity === CustomerUserRole) {
        return [
          { role: { id: portalAdminRoleId, slug: 'portal_admin', organizationId, customerAssignable: false } },
          { role: viewerRole },
        ]
      }
      return []
    })

    const res = await PUT(makePutRequest(callerId, [buyerRoleId]), { params: { id: callerId } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(tx.nativeDelete).toHaveBeenCalledWith(CustomerUserRole, {
      user: callerId,
      deletedAt: null,
      role: { $nin: [portalAdminRoleId] },
    })
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(callerId, tenantId)
  })
})
