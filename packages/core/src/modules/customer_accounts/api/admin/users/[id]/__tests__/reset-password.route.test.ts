/** @jest-environment node */

const mockGetAuth = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockEmFindOne = jest.fn()
const mockUpdatePassword = jest.fn()
const mockRevokeAllUserSessions = jest.fn()
const mockTransactional = jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb({}))
const mockEmit = jest.fn(async () => undefined)
const mockTranslate = jest.fn()

const rbacService = { userHasAllFeatures: mockUserHasAllFeatures }

const customerUserService = {
  updatePassword: mockUpdatePassword,
}

const customerSessionService = {
  revokeAllUserSessions: mockRevokeAllUserSessions,
}

const mockEm = {
  findOne: (entity: unknown, where: Record<string, unknown>) => mockEmFindOne(entity, where),
  transactional: (cb: (trx: unknown) => Promise<unknown>) => mockTransactional(cb),
}

const mockResolveOrganizationScope = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'rbacService') return rbacService
    if (token === 'customerUserService') return customerUserService
    if (token === 'customerSessionService') return customerSessionService
    if (token === 'em') return mockEm
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuth(req)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: mockTranslate }),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
}))

import { POST } from '@open-mercato/core/modules/customer_accounts/api/admin/users/[id]/reset-password'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '33333333-3333-4333-8333-333333333333'
const foreignOrgId = '55555555-5555-4555-8555-555555555555'
const adminId = '44444444-4444-4444-8444-444444444444'
const userId = '22222222-2222-4222-8222-222222222222'

function makeRequest(body: Record<string, unknown>) {
  return new Request(`http://localhost/api/customer_accounts/admin/users/${userId}/reset-password`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

describe('admin /api/customer_accounts/admin/users/[id]/reset-password — atomicity and audit events', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuth.mockResolvedValue({ sub: adminId, tenantId, orgId })
    mockTranslate.mockReturnValue('Check the password requirements and try again.')
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveOrganizationScope.mockResolvedValue({ selectedId: orgId, filterIds: [orgId], allowedIds: [orgId], tenantId })
    mockEmFindOne.mockResolvedValue({ id: userId, tenantId, organizationId: orgId, email: 'user@example.com' })
    mockUpdatePassword.mockResolvedValue(undefined)
    mockRevokeAllUserSessions.mockResolvedValue(undefined)
    mockTransactional.mockImplementation(async (cb) => cb({}))
    mockEmit.mockResolvedValue(undefined)
  })

  it.each(['longpassword', 'LongPassword1', 'long-password-1!', 'Long-password!'])(
    'rejects a sub-policy credential before mutation: %s',
    async (password) => {
      const response = await POST(makeRequest({ newPassword: password }), { params: { id: userId } })
      expect(response.status).toBe(400)
      expect(mockUpdatePassword).not.toHaveBeenCalled()
      expect(mockTransactional).not.toHaveBeenCalled()
      expect(mockEmit).not.toHaveBeenCalled()
    },
  )

  it('localizes policy rejection before user lookup or mutation', async () => {
    mockTranslate.mockReturnValueOnce('Sprawdź wymagania dotyczące hasła i spróbuj ponownie.')
    const response = await POST(makeRequest({ newPassword: 'longpassword' }), { params: { id: userId } })
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toBe('Sprawdź wymagania dotyczące hasła i spróbuj ponownie.')
    expect(body.details).toHaveProperty('newPassword')
    expect(mockTranslate).toHaveBeenCalledWith('customer_accounts.admin.detail.resetPassword.error.validation')
    expect(mockEmFindOne).not.toHaveBeenCalled()
    expect(mockTransactional).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('runs updatePassword + revokeAllUserSessions inside em.transactional and emits both password.reset and password.changed after commit', async () => {
    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true })
    expect(mockTransactional).toHaveBeenCalledTimes(1)
    expect(mockUpdatePassword).toHaveBeenCalledTimes(1)
    expect(mockRevokeAllUserSessions).toHaveBeenCalledTimes(1)
    expect(mockEmit).toHaveBeenCalledTimes(2)

    const txOrder = mockTransactional.mock.invocationCallOrder[0]
    const firstEmitOrder = mockEmit.mock.invocationCallOrder[0]
    expect(txOrder).toBeLessThan(firstEmitOrder)

    const emittedIds = mockEmit.mock.calls.map((c: unknown[]) => c[0])
    expect(emittedIds).toContain('customer_accounts.password.reset')
    expect(emittedIds).toContain('customer_accounts.password.changed')

    const resetCall = mockEmit.mock.calls.find((c: unknown[]) => c[0] === 'customer_accounts.password.reset')
    expect(resetCall?.[1]).toMatchObject({
      id: userId,
      recipientUserId: userId,
      tenantId,
      organizationId: orgId,
      resetBy: adminId,
    })

    const changedCall = mockEmit.mock.calls.find((c: unknown[]) => c[0] === 'customer_accounts.password.changed')
    expect(changedCall).toBeDefined()
    expect(changedCall?.[2]).toEqual({ tenantId, organizationId: orgId })
    const payload = changedCall![1] as Record<string, unknown>
    expect(payload).toMatchObject({
      userId,
      tenantId,
      organizationId: orgId,
      changedBy: 'admin',
      changedById: adminId,
    })
    expect(typeof payload.at).toBe('string')
    expect(() => new Date(payload.at as string).toISOString()).not.toThrow()
  })

  it('does NOT emit any audit event when the transaction rolls back because revokeAllUserSessions throws', async () => {
    mockRevokeAllUserSessions.mockRejectedValue(new Error('boom'))

    await expect(
      POST(
        makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
        { params: { id: userId } },
      ),
    ).rejects.toThrow('boom')

    expect(mockUpdatePassword).toHaveBeenCalledTimes(1)
    expect(mockRevokeAllUserSessions).toHaveBeenCalledTimes(1)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('does NOT run the transaction or emit when the caller is not authenticated', async () => {
    mockGetAuth.mockResolvedValue(null)

    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(401)
    expect(mockTransactional).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('does NOT run the transaction or emit when the caller lacks customer_accounts.manage', async () => {
    mockUserHasAllFeatures.mockResolvedValue(false)

    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(403)
    expect(mockTransactional).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('does NOT run the transaction or emit when the target user cannot be found', async () => {
    mockEmFindOne.mockResolvedValue(null)

    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(404)
    expect(mockTransactional).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 404 before changing the password of a same-tenant user outside the caller organization scope', async () => {
    const foreignUser = {
      id: userId,
      tenantId,
      organizationId: foreignOrgId,
      email: 'foreign@example.com',
    }
    mockEmFindOne.mockImplementation(async (
      _entity: unknown,
      where: Record<string, unknown>,
    ) => {
      const allowed = (where.organizationId as { $in?: string[] } | undefined)?.$in
      return allowed?.includes(foreignOrgId) ? foreignUser : null
    })

    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(404)
    expect(mockTransactional).not.toHaveBeenCalled()
    expect(mockUpdatePassword).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()

    mockResolveOrganizationScope.mockResolvedValue({ selectedId: foreignOrgId, filterIds: [foreignOrgId], allowedIds: [foreignOrgId], tenantId })

    const inScope = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(inScope.status).toBe(200)
    expect(mockUpdatePassword).toHaveBeenCalledWith(foreignUser, 'new-strong-Passw0rd!', expect.anything())
  })

  it('returns 403 before changing the password when the caller lacks customer_accounts.manage in the target user organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue({ selectedId: foreignOrgId, filterIds: [foreignOrgId], allowedIds: [foreignOrgId], tenantId })
    mockEmFindOne.mockResolvedValue({ id: userId, tenantId, organizationId: foreignOrgId, email: 'foreign@example.com' })
    mockUserHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId?: string | null }) => scope.organizationId === orgId,
    )

    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(403)
    expect(mockUserHasAllFeatures).toHaveBeenLastCalledWith(
      adminId,
      ['customer_accounts.manage'],
      { tenantId, organizationId: foreignOrgId },
    )
    expect(mockTransactional).not.toHaveBeenCalled()
    expect(mockUpdatePassword).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('does NOT run the transaction or emit when the body fails validation', async () => {
    const res = await POST(
      makeRequest({ newPassword: 'x' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(400)
    expect(mockTransactional).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 422 without expiring cookie when the organization selection was rejected', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: [orgId],
      allowedIds: [orgId],
      tenantId,
      selectionRejected: true,
    })

    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(mockEmFindOne).not.toHaveBeenCalled()
    expect(mockTransactional).not.toHaveBeenCalled()
  })

  it('returns 403 when the organization scope is explicitly empty', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })

    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(403)
    expect(mockEmFindOne).not.toHaveBeenCalled()
    expect(mockTransactional).not.toHaveBeenCalled()
  })

  it('allows resetting password when manage is granted only in the selected non-home organization', async () => {
    const foreignUser = { id: userId, tenantId, organizationId: foreignOrgId, email: 'foreign@example.com' }
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: foreignOrgId,
      filterIds: [foreignOrgId],
      allowedIds: [foreignOrgId],
      tenantId,
    })
    mockEmFindOne.mockResolvedValue(foreignUser)
    mockUserHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
        scope.organizationId === foreignOrgId,
    )

    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(200)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalledWith(
      adminId,
      expect.anything(),
      expect.objectContaining({ organizationId: orgId }),
    )
    expect(mockUpdatePassword).toHaveBeenCalledWith(foreignUser, 'new-strong-Passw0rd!', expect.anything())
  })

  it('returns 403 for a home-org user under All organizations when manage is only granted in another organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: [orgId, foreignOrgId],
      allowedIds: [orgId, foreignOrgId],
      tenantId,
    })
    mockUserHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
        scope.organizationId === null || scope.organizationId === foreignOrgId,
    )

    const res = await POST(
      makeRequest({ newPassword: 'new-strong-Passw0rd!' }),
      { params: { id: userId } },
    )

    expect(res.status).toBe(403)
    expect(mockTransactional).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })
})
