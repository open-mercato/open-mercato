/** @jest-environment node */
import { GET, POST } from '@open-mercato/core/modules/auth/api/users/consents/withdrawal/route'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockCreateRequestContainer = jest.fn()
const mockResolveOrgScope = jest.fn()
const mockAssertCanAccess = jest.fn()
const mockAssertCanModifySuperAdmin = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrgScope(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  assertActorCanAccessUserTarget: (...args: unknown[]) => mockAssertCanAccess(...args),
  assertActorCanModifySuperAdminUserTarget: (...args: unknown[]) => mockAssertCanModifySuperAdmin(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('/api/auth/users/consents/withdrawal', () => {
  const actorId = '11111111-1111-4111-8111-111111111111'
  const targetUserId = '22222222-2222-4222-8222-222222222222'
  const tenantId = '33333333-3333-4333-8333-333333333333'
  const orgId = '44444444-4444-4444-8444-444444444444'
  const otherOrgId = '55555555-5555-4555-8555-555555555555'

  let rbacService: { userHasAllFeatures: jest.Mock; loadAcl: jest.Mock }
  let consentLogService: { record: jest.Mock }

  beforeEach(() => {
    jest.clearAllMocks()
    rbacService = {
      userHasAllFeatures: jest.fn(async () => true),
      loadAcl: jest.fn(async () => ({ isSuperAdmin: false })),
    }
    consentLogService = {
      record: jest.fn(async () => ({ eventId: 'ev-1', subjectRef: 'ref-1', deduplicated: false })),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'em') return {}
        if (key === 'rbacService') return rbacService
        if (key === 'consentLogService') return consentLogService
        return null
      },
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: orgId,
      filterIds: [orgId],
      allowedIds: [orgId],
      tenantId,
    })
    mockAssertCanAccess.mockResolvedValue(undefined)
    mockAssertCanModifySuperAdmin.mockResolvedValue(undefined)
  })

  it('rejects non-superadmin attempts to withdraw consent for a superadmin target', async () => {
    mockAssertCanModifySuperAdmin.mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden' }))

    const res = await POST(
      new Request('http://localhost/api/auth/users/consents/withdrawal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: targetUserId }),
      }),
      { auth: { sub: actorId, tenantId, orgId } as never },
    )

    expect(res.status).toBe(403)
    expect(mockAssertCanModifySuperAdmin).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: actorId,
      targetUserId,
      actorIsSuperAdmin: false,
    }))
    expect(mockAssertCanAccess).not.toHaveBeenCalled()
    expect(consentLogService.record).not.toHaveBeenCalled()
  })

  it('allows a tenantless superadmin to read and withdraw their own marketing consent with an empty POST body', async () => {
    rbacService.loadAcl.mockResolvedValue({ isSuperAdmin: true })
    const updatedAt = new Date('2026-12-17T10:00:00.000Z')
    mockFindOneWithDecryption
      .mockResolvedValueOnce({ id: actorId, tenantId: null, organizationId: null })
      .mockResolvedValueOnce({ id: 'consent-1', isGranted: true, updatedAt, createdAt: updatedAt })
      .mockResolvedValueOnce({ id: actorId, tenantId: null, organizationId: null })
      .mockResolvedValueOnce({ id: 'consent-1', isGranted: true, updatedAt, createdAt: updatedAt })

    const getRes = await GET(
      new Request('http://localhost/api/auth/users/consents/withdrawal', { method: 'GET' }),
      { auth: { sub: actorId, tenantId: null, orgId: null } as never },
    )
    expect(getRes.status).toBe(200)
    expect(await getRes.json()).toEqual({ isGranted: true })

    const postRes = await POST(
      new Request('http://localhost/api/auth/users/consents/withdrawal', { method: 'POST' }),
      { auth: { sub: actorId, tenantId: null, orgId: null } as never },
    )
    expect(postRes.status).toBe(200)
    expect(await postRes.json()).toEqual({ isGranted: false })
    expect(consentLogService.record).toHaveBeenCalledWith(expect.objectContaining({
      userId: actorId,
      tenantId: null,
      organizationId: null,
      action: 'withdrawn',
      source: 'profile',
    }))
    expect(mockResolveOrgScope).not.toHaveBeenCalled()
  })

  it('allows self-service withdrawal when the active organization selector differs from user.organizationId', async () => {
    const updatedAt = new Date('2026-12-17T10:00:00.000Z')
    mockFindOneWithDecryption
      .mockResolvedValueOnce({ id: actorId, tenantId, organizationId: orgId })
      .mockResolvedValueOnce({ id: 'consent-2', isGranted: true, updatedAt, createdAt: updatedAt })

    const res = await POST(
      new Request('http://localhost/api/auth/users/consents/withdrawal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { auth: { sub: actorId, tenantId, orgId: otherOrgId } as never },
    )

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ isGranted: false })
    expect(mockResolveOrgScope).not.toHaveBeenCalled()
  })
})
