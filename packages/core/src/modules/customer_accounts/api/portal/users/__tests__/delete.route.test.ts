/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const customerEntityId = '33333333-3333-4333-8333-333333333333'
const callerId = '44444444-4444-4444-8444-444444444444'
const targetUserId = '55555555-5555-4555-8555-555555555555'
const portalAdminRoleId = '66666666-6666-4666-8666-666666666661'
const nonAssignableRoleId = '66666666-6666-4666-8666-666666666662'
const buyerRoleId = '66666666-6666-4666-8666-666666666663'

const mockGetCustomerAuthFromRequest = jest.fn()
const mockRequireCustomerFeature = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockLoadAcl = jest.fn()
const mockSoftDelete = jest.fn(async () => undefined)
const mockRevokeAllUserSessions = jest.fn(async () => undefined)
const mockEmitCustomerAccountsEvent = jest.fn().mockResolvedValue(undefined)

const mockInvalidateUserCache = jest.fn(async () => undefined)

const em = {
  findOne: jest.fn(),
  find: jest.fn(),
  nativeUpdate: jest.fn(async () => 1),
  transactional: jest.fn(async (work: (manager: typeof em) => Promise<unknown>) => work(em)),
}

const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return em
    if (token === 'customerRbacService') return { loadAcl: mockLoadAcl, invalidateUserCache: mockInvalidateUserCache }
    if (token === 'customerUserService') return { softDelete: mockSoftDelete }
    if (token === 'customerSessionService') return { revokeAllUserSessions: mockRevokeAllUserSessions }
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

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmitCustomerAccountsEvent(...args),
}))

import { DELETE } from '../[id]'

function makeDeleteRequest(id = targetUserId): Request {
  return new Request(`http://localhost/api/customer_accounts/portal/users/${id}`, {
    method: 'DELETE',
  })
}

describe('DELETE /api/customer_accounts/portal/users/[id] (#9121)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetCustomerAuthFromRequest.mockResolvedValue({
      sub: callerId,
      tenantId,
      orgId: organizationId,
      customerEntityId,
    })
    mockRequireCustomerFeature.mockResolvedValue(undefined)
    mockFindOneWithDecryption.mockResolvedValue({
      id: targetUserId,
      email: 'target@example.com',
      tenantId,
      organizationId,
      customerEntityId,
      deletedAt: null,
    })
    em.find.mockResolvedValue([])
    mockFindWithDecryption.mockResolvedValue([])
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.view'] }
      }
      return { isPortalAdmin: false, features: ['portal.orders.view'] }
    })
  })

  it('refuses (403) deleting a target holding portal_admin unless caller is a Portal Admin', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { role: { id: portalAdminRoleId, slug: 'portal_admin', customerAssignable: false } },
    ])

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot delete a user with protected roles' })
    expect(mockSoftDelete).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })

  it('refuses (403) deleting a target holding any non-customerAssignable role unless caller is a Portal Admin', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { role: { id: nonAssignableRoleId, slug: 'vip_partner', customerAssignable: false } },
    ])

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot delete a user with protected roles' })
    expect(mockSoftDelete).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
  })

  it('refuses (403) deleting a target with isPortalAdmin ACL flag unless caller is a Portal Admin', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { role: { id: buyerRoleId, slug: 'buyer', customerAssignable: true } },
    ])
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.manage'] }
      }
      return { isPortalAdmin: true, features: ['portal.*'] }
    })

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot delete a Portal Admin' })
    expect(mockSoftDelete).not.toHaveBeenCalled()
  })

  it('allows a non-portal-admin manager to delete a regular user holding only assignable roles', async () => {
    const targetRecord = {
      id: targetUserId,
      email: 'target@example.com',
      tenantId,
      organizationId,
      customerEntityId,
    }
    mockFindOneWithDecryption.mockResolvedValueOnce(targetRecord)
    mockFindWithDecryption.mockResolvedValueOnce([
      { role: { id: buyerRoleId, slug: 'buyer', customerAssignable: true } },
    ])
    mockSoftDelete.mockImplementationOnce(async () => {
      // Simulate MikroORM shared identity-map anonymization mutating the managed entity in place
      targetRecord.email = `erased+${targetUserId}@erased.invalid`
    })

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      {
        id: targetUserId,
        customerEntityId,
        tenantId,
        organizationId,
        deletedAt: null,
      },
      expect.objectContaining({ refresh: true }),
      { tenantId, organizationId },
    )
    expect(em.findOne).not.toHaveBeenCalled()
    expect(mockSoftDelete).toHaveBeenCalledWith(targetUserId, { tenantId, organizationId }, { ownerTx: em })
    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(targetUserId)
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(targetUserId, tenantId)
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.user.deleted',
      { id: targetUserId, email: 'target@example.com', tenantId, organizationId },
      { tenantId, organizationId, persistent: true },
    )
  })

  it('surfaces a deletion enqueue failure after the user deletion commits', async () => {
    const enqueueError = new Error('test enqueue failure')
    const deletion = Promise.withResolvers<undefined>()
    const deletionStarted = Promise.withResolvers<void>()
    mockSoftDelete.mockImplementationOnce(() => {
      deletionStarted.resolve()
      return deletion.promise
    })
    mockEmitCustomerAccountsEvent.mockRejectedValueOnce(enqueueError)

    const response = DELETE(makeDeleteRequest(), { params: { id: targetUserId } })
    await Promise.race([deletionStarted.promise, response])
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
    deletion.resolve(undefined)

    await expect(response).rejects.toBe(enqueueError)
    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(targetUserId)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: targetUserId, tenantId, organizationId, deletionCleanupPendingAt: { $ne: null } }),
      expect.objectContaining({ deletionCleanupAttempts: 1, deletionCleanupNextAttemptAt: expect.any(Date) }),
    )
  })

  it('resumes and clears pending deletion cleanup when portal DELETE is retried after an enqueue failure', async () => {
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
      if (where.deletedAt === null) return null
      if (where.deletionCleanupPendingAt) {
        return {
          id: targetUserId,
          email: `erased+${targetUserId}@erased.invalid`,
          tenantId,
          organizationId,
          customerEntityId,
          deletedAt: new Date('2026-12-22T10:00:00.000Z'),
          deletionCleanupPendingAt: new Date('2026-12-22T10:00:00.000Z'),
          deletionCleanupAttempts: 1,
        }
      }
      return null
    })

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(mockFindOneWithDecryption).toHaveBeenNthCalledWith(
      2,
      em,
      expect.anything(),
      {
        id: targetUserId,
        customerEntityId,
        tenantId,
        organizationId,
        deletedAt: { $ne: null },
        deletionCleanupPendingAt: { $ne: null },
      },
      undefined,
      { tenantId, organizationId },
    )
    expect(em.findOne).not.toHaveBeenCalled()
    expect(mockSoftDelete).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(targetUserId)
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.user.deleted',
      { id: targetUserId, email: `erased+${targetUserId}@erased.invalid`, tenantId, organizationId },
      { tenantId, organizationId, persistent: true },
    )
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: targetUserId, tenantId, organizationId, deletionCleanupPendingAt: { $ne: null } }),
      {
        deletionCleanupPendingAt: null,
        deletionCleanupDeletedBy: null,
        deletionCleanupNextAttemptAt: null,
        deletionCleanupAttempts: 0,
      },
    )
  })

  it('returns 404 when repeating portal DELETE for a deleted user without pending cleanup', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(404)
    expect(mockSoftDelete).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })

  it('allows a Portal Admin to delete a target holding portal_admin or non-assignable roles', async () => {
    mockLoadAcl.mockResolvedValueOnce({ isPortalAdmin: true, features: ['portal.*'] })

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      {
        id: targetUserId,
        customerEntityId,
        tenantId,
        organizationId,
        deletedAt: null,
      },
      expect.objectContaining({ refresh: true }),
      { tenantId, organizationId },
    )
    expect(em.findOne).not.toHaveBeenCalled()
    expect(mockSoftDelete).toHaveBeenCalledWith(targetUserId, { tenantId, organizationId }, { ownerTx: em })
    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(targetUserId)
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(targetUserId, tenantId)
  })

  it('refuses (403) deleting a colleague holding an active role in a sibling organization (#13952)', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        role: {
          id: buyerRoleId,
          slug: 'sibling_org_role',
          organizationId: '99999999-9999-4999-8999-999999999999',
          customerAssignable: true,
        },
      },
    ])

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot delete a user with protected roles' })
    expect(mockSoftDelete).not.toHaveBeenCalled()
  })

  it('refuses (403) deleting a colleague holding an org-scoped portal_admin:<orgId> role (#13952)', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        role: {
          id: portalAdminRoleId,
          slug: `portal_admin:${organizationId}`,
          organizationId,
          customerAssignable: true,
        },
      },
    ])

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot delete a user with protected roles' })
    expect(mockSoftDelete).not.toHaveBeenCalled()
  })

  it('refuses (403) deleting a colleague when CustomerUserAcl is restrictive but CustomerRoleAcl grants higher features (#13952)', async () => {
    mockFindWithDecryption
      .mockResolvedValueOnce([{ role: { id: buyerRoleId, slug: 'buyer', organizationId, customerAssignable: true } }])
      .mockResolvedValueOnce([{ role: buyerRoleId, isPortalAdmin: false, featuresJson: ['portal.quotes.manage'] }])
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.view'] }
      }
      return { isPortalAdmin: false, features: ['portal.orders.view'] }
    })

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot delete a user with permissions you do not hold' })
    expect(mockSoftDelete).not.toHaveBeenCalled()
  })

  it('refuses (403) deleting a colleague with permissions the caller does not hold (#13952)', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { role: { id: buyerRoleId, slug: 'buyer', customerAssignable: true } },
    ])
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.view'] }
      }
      return { isPortalAdmin: false, features: ['portal.orders.view', 'portal.quotes.manage'] }
    })

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot delete a user with permissions you do not hold' })
    expect(mockSoftDelete).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })

  it('refuses (403) deleting a colleague holding a wildcard feature when caller only holds a concrete feature (#13952)', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { role: { id: buyerRoleId, slug: 'orders_manager', customerAssignable: true } },
    ])
    mockLoadAcl.mockImplementation(async (userId: string) => {
      if (userId === callerId) {
        return { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.view'] }
      }
      return { isPortalAdmin: false, features: ['portal.orders.*'] }
    })

    const res = await DELETE(makeDeleteRequest(), { params: { id: targetUserId } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot delete a user with permissions you do not hold' })
    expect(mockSoftDelete).not.toHaveBeenCalled()
  })

  it('still rejects self-deletion with 400', async () => {
    const res = await DELETE(makeDeleteRequest(callerId), { params: { id: callerId } })

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ ok: false, error: 'Cannot delete your own account' })
    expect(mockSoftDelete).not.toHaveBeenCalled()
  })
})
