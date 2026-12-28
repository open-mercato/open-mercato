/** @jest-environment node */
import { GET, metadata } from '@open-mercato/core/modules/auth/api/users/consents/events/route'
import { computeConsentEventIntegrityHash } from '@open-mercato/core/modules/auth/lib/consentIntegrity'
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

describe('GET /api/auth/users/consents/events', () => {
  const userId = '11111111-1111-4111-8111-111111111111'
  const tenantId = '22222222-2222-4222-8222-222222222222'
  const orgId = '33333333-3333-4333-8333-333333333333'
  const context = { auth: { sub: 'actor', tenantId, orgId } }
  const docId = '44444444-4444-4444-8444-444444444444'
  const subjectRef = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

  let em: { count: jest.Mock }
  let rbacService: { loadAcl: jest.Mock }
  let consentLogService: { resolveSubjectRef: jest.Mock }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.CONSENT_INTEGRITY_SECRET = 'events-route-secret'
    em = { count: jest.fn(async () => 1) }
    rbacService = { loadAcl: jest.fn(async () => ({ isSuperAdmin: false })) }
    consentLogService = { resolveSubjectRef: jest.fn(async () => subjectRef) }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'em') return em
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

  it('requires auth.users.edit feature in metadata', () => {
    expect(metadata).toMatchObject({
      path: '/auth/users/consents/events',
      GET: { requireAuth: true, requireFeatures: ['auth.users.edit'] },
    })
  })

  it('returns 401 when unauthenticated and 403 when organization scope is explicitly empty', async () => {
    const unauth = await GET(new Request(`http://localhost/api/auth/users/consents/events?userId=${userId}`), { auth: null })
    expect(unauth.status).toBe(401)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()

    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })
    const emptyScope = await GET(new Request(`http://localhost/api/auth/users/consents/events?userId=${userId}`), context)
    expect(emptyScope.status).toBe(403)
  })

  it('propagates 403 from assertActorCanModifySuperAdminUserTarget for superadmin targets', async () => {
    mockAssertCanModifySuperAdmin.mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden' }))

    const res = await GET(new Request(`http://localhost/api/auth/users/consents/events?userId=${userId}`), context)
    expect(res.status).toBe(403)
    expect(mockAssertCanAccess).not.toHaveBeenCalled()
  })

  it('propagates 403 from assertActorCanAccessUserTarget for cross-tenant targets', async () => {
    mockAssertCanAccess.mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden' }))

    const res = await GET(new Request(`http://localhost/api/auth/users/consents/events?userId=${userId}`), context)
    expect(res.status).toBe(403)
  })

  it('returns empty page when subject has been erased under Art. 17', async () => {
    consentLogService.resolveSubjectRef.mockResolvedValueOnce(null)

    const res = await GET(new Request(`http://localhost/api/auth/users/consents/events?userId=${userId}`), context)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ ok: true, items: [], total: 0, page: 1, pageSize: 20 })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('filters unconditionally by organization scope and verifies cev1 seal per event', async () => {
    const occurredAt = new Date('2026-12-12T12:00:00.000Z')
    const integrityHash = computeConsentEventIntegrityHash({
      subjectRef,
      tenantId,
      consentType: 'terms',
      action: 'granted',
      occurredAt,
      source: 'onboarding',
      documentId: docId,
      documentKind: 'terms',
      documentVersion: 2,
      documentContentHash: 'sha256:beef',
    })
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        id: 'ev-1',
        subjectRef,
        tenantId,
        organizationId: orgId,
        consentType: 'terms',
        action: 'granted',
        occurredAt,
        source: 'onboarding',
        documentId: docId,
        documentKind: 'terms',
        documentVersion: 2,
        documentContentHash: 'sha256:beef',
        integrityHash,
        anonymizedAt: null,
      },
    ])

    const res = await GET(new Request(`http://localhost/api/auth/users/consents/events?userId=${userId}&page=1&pageSize=10`), context)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.total).toBe(1)
    expect(body.items[0]).toMatchObject({
      id: 'ev-1',
      consentType: 'terms',
      action: 'granted',
      source: 'onboarding',
      documentVersion: 2,
      integrityValid: true,
    })
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)
    expect(mockResolveOrgScope).toHaveBeenCalledWith(expect.objectContaining(context))
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({
        subjectRef,
        tenantId,
        organizationId: { $in: [orgId] },
      }),
      expect.objectContaining({ limit: 10, offset: 0 }),
      expect.any(Object),
    )
  })
})
