/** @jest-environment node */

import { GET, metadata } from '@open-mercato/core/modules/auth/api/users/consents/route'
import { computeConsentIntegrityHash } from '@open-mercato/core/modules/auth/lib/consentIntegrity'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockCreateRequestContainer = jest.fn()
const mockResolveOrgScope = jest.fn()
const mockAssertCanAccess = jest.fn()
const mockAssertCanModifySuperAdmin = jest.fn()
const mockFindWithDecryption = jest.fn()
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
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('GET /api/auth/users/consents', () => {
  const userId = '11111111-1111-4111-8111-111111111111'
  const tenantId = '22222222-2222-4222-8222-222222222222'
  const homeOrgId = '33333333-3333-4333-8333-333333333333'
  const selectedOrgId = '44444444-4444-4444-8444-444444444444'
  const extraOrgId = '55555555-5555-4555-8555-555555555555'
  const context = { auth: { sub: 'actor', tenantId, orgId: homeOrgId } }

  let em: Record<string, unknown>
  let rbacService: { loadAcl: jest.Mock }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.CONSENT_INTEGRITY_SECRET = 'consents-route-secret'
    em = {}
    rbacService = { loadAcl: jest.fn(async () => ({ isSuperAdmin: false })) }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'em') return em
        if (key === 'rbacService') return rbacService
        return null
      },
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [selectedOrgId],
      tenantId,
    })
    mockAssertCanAccess.mockResolvedValue(undefined)
    mockAssertCanModifySuperAdmin.mockResolvedValue(undefined)
    mockFindWithDecryption.mockResolvedValue([])
  })

  it('requires the auth user edit feature', () => {
    expect(metadata).toMatchObject({
      path: '/auth/users/consents',
      GET: {
        requireAuth: true,
        requireFeatures: ['auth.users.edit'],
      },
    })
  })

  it('returns 401 when unauthenticated and 400 for invalid userId', async () => {
    const unauth = await GET(new Request(`http://localhost/api/auth/users/consents?userId=${userId}`), {
      auth: null as never,
    })
    expect(unauth.status).toBe(401)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()

    const invalid = await GET(new Request('http://localhost/api/auth/users/consents?userId=not-a-uuid'), context)
    expect(invalid.status).toBe(400)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  it('returns 403 when organization scope is explicitly empty (empty filterIds or allowedIds)', async () => {
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })
    const emptyFilterRes = await GET(new Request(`http://localhost/api/auth/users/consents?userId=${userId}`), context)
    expect(emptyFilterRes.status).toBe(403)
    expect(rbacService.loadAcl).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()

    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: [],
      tenantId,
    })
    const emptyAllowedRes = await GET(new Request(`http://localhost/api/auth/users/consents?userId=${userId}`), context)
    expect(emptyAllowedRes.status).toBe(403)
    expect(rbacService.loadAcl).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid and expires selection cookie when selectionRejected is true', async () => {
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [homeOrgId],
      allowedIds: [homeOrgId],
      tenantId,
      selectionRejected: true,
    })

    const res = await GET(new Request(`http://localhost/api/auth/users/consents?userId=${userId}`), context)
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      code: 'organization_selection_invalid',
    })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=')
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(rbacService.loadAcl).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('scopes RBAC, target guards, query filter, and decrypt scope to authorized selected Org B instead of raw home Org A', async () => {
    const grantedAt = new Date('2026-12-12T12:00:00.000Z')
    const integrityHash = computeConsentIntegrityHash({
      userId,
      tenantId,
      consentType: 'terms',
      isGranted: true,
      grantedAt,
      withdrawnAt: null,
      ipAddress: '198.51.100.10',
      source: 'onboarding',
      documentId: null,
      documentKind: null,
      documentVersion: null,
      documentContentHash: null,
    })
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        id: 'consent-1',
        userId,
        tenantId,
        organizationId: selectedOrgId,
        consentType: 'terms',
        isGranted: true,
        grantedAt,
        withdrawnAt: null,
        source: 'onboarding',
        ipAddress: '198.51.100.10',
        documentId: null,
        documentKind: null,
        documentVersion: null,
        documentContentHash: null,
        integrityHash,
        createdAt: grantedAt,
        updatedAt: grantedAt,
      },
    ])

    const res = await GET(new Request(`http://localhost/api/auth/users/consents?userId=${userId}`), context)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({ id: 'consent-1', consentType: 'terms', integrityValid: true })

    expect(rbacService.loadAcl).toHaveBeenCalledWith('actor', {
      tenantId,
      organizationId: selectedOrgId,
    })
    expect(mockAssertCanModifySuperAdmin).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: 'actor',
      tenantId,
      organizationId: selectedOrgId,
      targetUserId: userId,
      actorIsSuperAdmin: false,
    }))
    expect(mockAssertCanAccess).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: 'actor',
      tenantId,
      organizationId: selectedOrgId,
      targetUserId: userId,
      actorIsSuperAdmin: false,
      organizationScope: expect.objectContaining({
        selectedId: selectedOrgId,
        filterIds: [selectedOrgId],
        allowedIds: [selectedOrgId],
      }),
    }))
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      {
        userId,
        deletedAt: null,
        tenantId,
        organizationId: { $in: [selectedOrgId] },
      },
      { orderBy: { createdAt: 'DESC' } },
      { tenantId, organizationId: selectedOrgId },
    )
  })

  it('scopes an org-less actor with bounded allowedIds and null filterIds instead of omitting organizationId', async () => {
    const orgLessContext = { auth: { sub: 'actor', tenantId, orgId: null } }
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: [selectedOrgId],
      tenantId,
    })

    const res = await GET(new Request(`http://localhost/api/auth/users/consents?userId=${userId}`), orgLessContext)
    expect(res.status).toBe(200)
    expect(rbacService.loadAcl).toHaveBeenCalledWith('actor', {
      tenantId,
      organizationId: selectedOrgId,
    })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      {
        userId,
        deletedAt: null,
        tenantId,
        organizationId: { $in: [selectedOrgId] },
      },
      { orderBy: { createdAt: 'DESC' } },
      { tenantId, organizationId: selectedOrgId },
    )
  })

  it('uses authorized multi-org filterIds without falling back to raw home org in RBAC or decryptScope', async () => {
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [selectedOrgId, extraOrgId],
      allowedIds: [selectedOrgId, extraOrgId],
      tenantId,
    })

    const res = await GET(new Request(`http://localhost/api/auth/users/consents?userId=${userId}`), context)
    expect(res.status).toBe(200)
    expect(rbacService.loadAcl).toHaveBeenCalledWith('actor', {
      tenantId,
      organizationId: selectedOrgId,
    })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      {
        userId,
        deletedAt: null,
        tenantId,
        organizationId: { $in: [selectedOrgId, extraOrgId] },
      },
      { orderBy: { createdAt: 'DESC' } },
      { tenantId, organizationId: null },
    )
  })

  it('allows unrestricted all-organizations scope without clamping to raw home org', async () => {
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })

    const res = await GET(new Request(`http://localhost/api/auth/users/consents?userId=${userId}`), context)
    expect(res.status).toBe(200)
    expect(rbacService.loadAcl).toHaveBeenCalledWith('actor', {
      tenantId,
      organizationId: null,
    })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      {
        userId,
        deletedAt: null,
        tenantId,
      },
      { orderBy: { createdAt: 'DESC' } },
      { tenantId, organizationId: null },
    )
  })

  it('propagates 403 from target access guards', async () => {
    mockAssertCanAccess.mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden' }))

    const res = await GET(new Request(`http://localhost/api/auth/users/consents?userId=${userId}`), context)
    expect(res.status).toBe(403)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})
