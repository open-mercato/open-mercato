/** @jest-environment node */

const mockGetAuth = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockCreatePasswordReset = jest.fn()
const mockFindOrganization = jest.fn()
const mockResolveActiveDomain = jest.fn()
const mockEmFindOne = jest.fn()
const mockEmNativeUpdate = jest.fn()
const mockRevoke = jest.fn()
const mockTx = { findOne: mockEmFindOne, nativeUpdate: mockEmNativeUpdate }
const mockEmit = jest.fn(async () => undefined)
const mockResolveOrganizationScope = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
    if (token === 'orgService') return { findById: mockFindOrganization }
    if (token === 'domainMappingService') return { resolveActiveByOrg: mockResolveActiveDomain }
    if (token === 'customerTokenService') return { createPasswordReset: mockCreatePasswordReset }
    if (token === 'customerSessionService') return { revokeAllUserSessions: mockRevoke }
    if (token === 'em') return { ...mockTx, transactional: (operation: (tx: typeof mockTx) => unknown) => operation(mockTx) }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuth(req)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import { POST as sendResetLink } from '@open-mercato/core/modules/customer_accounts/api/admin/users/[id]/send-reset-link'
import { POST as verifyEmail } from '@open-mercato/core/modules/customer_accounts/api/admin/users/[id]/verify-email'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const foreignOrgId = '33333333-3333-4333-8333-333333333333'
const adminId = '44444444-4444-4444-8444-444444444444'
const userId = '55555555-5555-4555-8555-555555555555'

const foreignUser = {
  id: userId,
  tenantId,
  organizationId: foreignOrgId,
  email: 'foreign@example.com',
  emailVerifiedAt: null,
  isActive: true,
  createdAt: new Date(),
}

const localUser = { ...foreignUser, organizationId: orgId }

function grantFeaturesOnlyIn(grantedOrganizationId: string) {
  return async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
    scope.organizationId === grantedOrganizationId
}

function organizationScope(filterIds: string[] | null) {
  return { selectedId: filterIds?.[0] ?? null, filterIds, allowedIds: filterIds, tenantId }
}

function matchesOrganizationFilter(filter: unknown, organizationId: string): boolean {
  if (filter === undefined) return true
  if (typeof filter === 'string') return filter === organizationId
  const candidates = (filter as { $in?: unknown })?.$in
  return Array.isArray(candidates) && candidates.includes(organizationId)
}

function buildRequest(action: 'send-reset-link' | 'verify-email') {
  return new Request(
    `http://localhost/api/customer_accounts/admin/users/${userId}/${action}`,
    { method: 'POST' },
  )
}

describe('admin customer-user actions — target organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuth.mockResolvedValue({ sub: adminId, tenantId, orgId })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockCreatePasswordReset.mockResolvedValue('raw-reset-token')
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([orgId]))
    mockFindOrganization.mockResolvedValue({ id: orgId, slug: 'acme-corp' })
    mockResolveActiveDomain.mockResolvedValue(null)
    mockEmFindOne.mockImplementation(async (
      _entity: unknown,
      where: Record<string, unknown>,
    ) => where.id === userId && where.tenantId === tenantId && matchesOrganizationFilter(where.organizationId, foreignOrgId)
      ? foreignUser
      : null)
  })

  describe('password reset links for a local user', () => {
    beforeEach(() => {
      jest.replaceProperty(process, 'env', { ...process.env, PLATFORM_PORTAL_BASE_URL: '' })
      mockEmFindOne.mockResolvedValueOnce(localUser)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    function issueResetLink() {
      const req = new Request(`http://localhost:3600/api/customer_accounts/admin/users/${userId}/send-reset-link`, {
        method: 'POST',
        headers: { 'x-forwarded-host': 'untrusted.example' },
      })
      return sendResetLink(req, { params: { id: userId } })
    }

    it.each([
      ['', '/acme-corp/portal/reset-password?token=raw-reset-token'],
      ['https://portal.example.com/', 'https://portal.example.com/acme-corp/portal/reset-password?token=raw-reset-token'],
    ])('builds the organization reset URL with platform base %j', async (baseUrl, expected) => {
      process.env.PLATFORM_PORTAL_BASE_URL = baseUrl

      const res = await issueResetLink()

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        resetLink: '/portal/reset-password?token=raw-reset-token',
        resolvedResetLink: expected,
      })
      expect(mockFindOrganization).toHaveBeenCalledWith(orgId)
      expect(mockCreatePasswordReset).toHaveBeenCalledWith(userId, tenantId)
    })

    it('prefers the customer organization custom domain', async () => {
      process.env.PLATFORM_PORTAL_BASE_URL = 'https://portal.example.com'
      mockResolveActiveDomain.mockResolvedValue({ hostname: 'customers.example.com' })

      const res = await issueResetLink()

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        resetLink: '/portal/reset-password?token=raw-reset-token',
        resolvedResetLink: 'https://customers.example.com/reset-password?token=raw-reset-token',
      })
      expect(mockResolveActiveDomain).toHaveBeenCalledWith(orgId)
    })

    it('issues a legacy reset link when the portal has no address', async () => {
      mockFindOrganization.mockResolvedValue({ id: orgId, slug: null })

      const res = await issueResetLink()

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, resetLink: '/portal/reset-password?token=raw-reset-token' })
      expect(mockCreatePasswordReset).toHaveBeenCalledWith(userId, tenantId)
      expect(mockEmit).toHaveBeenCalled()
    })
  })

  it('returns 404 before creating a reset token for a same-tenant user outside the caller organization scope', async () => {
    const res = await sendResetLink(buildRequest('send-reset-link'), { params: { id: userId } })

    expect(res.status).toBe(404)
    expect(mockCreatePasswordReset).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 404 before verifying the email of a same-tenant user outside the caller organization scope', async () => {
    const res = await verifyEmail(buildRequest('verify-email'), { params: { id: userId } })

    expect(res.status).toBe(404)
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('creates a reset link for a user of another organization selected in the switcher (#5577)', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))

    const res = await sendResetLink(buildRequest('send-reset-link'), { params: { id: userId } })

    expect(res.status).toBe(200)
    expect(mockCreatePasswordReset).toHaveBeenCalledWith(userId, tenantId)
  })

  it('verifies the email of a user from any tenant organization under "All organizations" (#5577)', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope(null))

    const res = await verifyEmail(buildRequest('verify-email'), { params: { id: userId } })

    expect(res.status).toBe(200)
    expect(mockEmNativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      { id: userId, tenantId, organizationId: foreignOrgId },
      expect.objectContaining({ emailVerifiedAt: expect.any(Date) }),
    )
  })

  it('returns 403 before creating a reset token when the caller lacks customer_accounts.manage in the target user organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))
    mockUserHasAllFeatures.mockImplementation(grantFeaturesOnlyIn(orgId))

    const res = await sendResetLink(buildRequest('send-reset-link'), { params: { id: userId } })

    expect(res.status).toBe(403)
    expect(mockUserHasAllFeatures).toHaveBeenLastCalledWith(
      adminId,
      ['customer_accounts.manage'],
      { tenantId, organizationId: foreignOrgId },
    )
    expect(mockCreatePasswordReset).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 403 before verifying the email when the caller lacks customer_accounts.manage in the target user organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope(null))
    mockUserHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
        scope.organizationId === null || scope.organizationId === orgId,
    )

    const res = await verifyEmail(buildRequest('verify-email'), { params: { id: userId } })

    expect(res.status).toBe(403)
    expect(mockUserHasAllFeatures).toHaveBeenLastCalledWith(
      adminId,
      ['customer_accounts.manage'],
      { tenantId, organizationId: foreignOrgId },
    )
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 422 without expiring cookie before creating a reset token when the organization selection was rejected', async () => {
    mockResolveOrganizationScope.mockResolvedValue({ ...organizationScope([foreignOrgId]), selectionRejected: true })

    const res = await sendResetLink(buildRequest('send-reset-link'), { params: { id: userId } })

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(mockEmFindOne).not.toHaveBeenCalled()
    expect(mockCreatePasswordReset).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 422 without expiring cookie before verifying the email when the organization selection was rejected', async () => {
    mockResolveOrganizationScope.mockResolvedValue({ ...organizationScope([foreignOrgId]), selectionRejected: true })

    const res = await verifyEmail(buildRequest('verify-email'), { params: { id: userId } })

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(mockEmFindOne).not.toHaveBeenCalled()
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 403 for both actions when the organization scope is explicitly empty', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([]))

    expect((await sendResetLink(buildRequest('send-reset-link'), { params: { id: userId } })).status).toBe(403)
    expect((await verifyEmail(buildRequest('verify-email'), { params: { id: userId } })).status).toBe(403)
    expect(mockEmFindOne).not.toHaveBeenCalled()
    expect(mockCreatePasswordReset).not.toHaveBeenCalled()
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
  })

  it('allows both actions when manage is granted only in the selected non-home organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))
    mockUserHasAllFeatures.mockImplementation(grantFeaturesOnlyIn(foreignOrgId))

    const resetRes = await sendResetLink(buildRequest('send-reset-link'), { params: { id: userId } })
    expect(resetRes.status).toBe(200)

    const verifyRes = await verifyEmail(buildRequest('verify-email'), { params: { id: userId } })
    expect(verifyRes.status).toBe(200)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalledWith(
      adminId,
      expect.anything(),
      expect.objectContaining({ organizationId: orgId }),
    )
  })

  it('returns 403 for a home-org user under All organizations when manage is only granted in another organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      selectedId: null,
      filterIds: [orgId, foreignOrgId],
      allowedIds: [orgId, foreignOrgId],
      tenantId,
    })
    mockEmFindOne.mockResolvedValue(localUser)
    mockUserHasAllFeatures.mockImplementation(
      async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
        scope.organizationId === null || scope.organizationId === foreignOrgId,
    )

    expect((await sendResetLink(buildRequest('send-reset-link'), { params: { id: userId } })).status).toBe(403)
    expect((await verifyEmail(buildRequest('verify-email'), { params: { id: userId } })).status).toBe(403)
    expect(mockCreatePasswordReset).not.toHaveBeenCalled()
    expect(mockEmNativeUpdate).not.toHaveBeenCalled()
  })

  it('clears the pending password and revokes sessions when staff verifies a local account', async () => {
    mockEmFindOne.mockResolvedValue(localUser)

    expect((await verifyEmail(buildRequest('verify-email'), { params: { id: userId } })).status).toBe(200)
    expect(mockEmNativeUpdate).toHaveBeenCalledWith(expect.anything(), {
      id: userId, tenantId, organizationId: orgId,
    }, { emailVerifiedAt: expect.any(Date), passwordHash: null })
    expect(mockRevoke).toHaveBeenCalledWith(userId, mockTx)
    expect(mockEmit).toHaveBeenCalledWith(
      'customer_accounts.email.verified',
      expect.objectContaining({ userId, verifiedBy: adminId }),
      { tenantId, organizationId: orgId },
    )
  })
})
