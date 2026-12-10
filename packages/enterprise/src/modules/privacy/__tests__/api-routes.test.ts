import { POST as portalPost, GET as portalListGet, metadata as portalRequestsMetadata } from '../api/portal/requests/route'
import { GET as portalReceiptGet, metadata as portalReceiptMetadata } from '../api/portal/requests/[receipt]/route'
import { GET as staffEvidenceGet } from '../api/requests/[id]/evidence/route'
import * as accessMod from '../lib/access'
import { captureTrustedRequestIp } from '../lib/ip'

jest.mock('../lib/access', () => {
  const actual = jest.requireActual('../lib/access')
  return {
    ...actual,
    resolvePrivacyPortalRequest: jest.fn(),
    resolvePrivacyStaffRequest: jest.fn(),
    enforcePrivacyIntakeRateLimit: jest.fn(async () => null),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

const resolvePortalMock = accessMod.resolvePrivacyPortalRequest as jest.Mock
const resolveStaffMock = accessMod.resolvePrivacyStaffRequest as jest.Mock

describe('privacy API routes security and contracts', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const customerId = '00000000-0000-4000-8000-000000000030'

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('portal API routes opt out of staff platform auth so customer sessions reach resolvePrivacyPortalRequest', () => {
    expect(portalRequestsMetadata).toEqual({
      GET: { requireAuth: false, skipPlatformAuth: true },
      POST: { requireAuth: false, skipPlatformAuth: true },
    })
    expect(portalReceiptMetadata).toEqual({
      GET: { requireAuth: false, skipPlatformAuth: true },
    })
  })

  it('portal POST rejects spoofed subject/scope fields with 422 and sets Cache-Control: no-store', async () => {
    const mockService = {
      createPortalRemovalRequest: jest.fn(),
      listPortalRequests: jest.fn(async () => []),
    }
    resolvePortalMock.mockResolvedValue({
      ok: true,
      ctx: {
        customerAuth: { sub: customerId, tenantId, orgId, resolvedFeatures: ['portal.privacy_requests.submit'] },
        container: { resolve: () => mockService },
        em: {},
      },
    })

    const req = new Request('https://app.example.com/api/privacy/portal/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
      body: JSON.stringify({ subjectId: 'spoofed-id', tenantId: 'other-tenant' }),
    })
    const res = await portalPost(req)
    expect(res.status).toBe(422)
    expect(res.headers.get('cache-control')).toContain('no-store')
    expect(mockService.createPortalRemovalRequest).not.toHaveBeenCalled()
  })

  it('portal POST succeeds with strict empty JSON and derives target from customer session', async () => {
    const mockService = {
      createPortalRemovalRequest: jest.fn(async () => ({
        created: true,
        request: {
          receipt: 'PRV-AAAA-BBBB-CCCC',
          receivedAt: new Date('2026-12-10T10:00:00Z'),
          state: 'received',
        },
      })),
    }
    resolvePortalMock.mockResolvedValue({
      ok: true,
      ctx: {
        customerAuth: { sub: customerId, tenantId, orgId, resolvedFeatures: ['portal.privacy_requests.submit'] },
        container: { resolve: () => mockService },
        em: {},
      },
    })

    const req = new Request('https://app.example.com/api/privacy/portal/requests', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://app.example.com',
        'Idempotency-Key': 'portal-idem-1',
      },
      body: JSON.stringify({}),
    })
    const res = await portalPost(req)
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body).toEqual({
      receipt: 'PRV-AAAA-BBBB-CCCC',
      receivedAt: '2026-12-10T10:00:00.000Z',
      status: 'received',
    })
    expect(mockService.createPortalRemovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId, organizationId: orgId, customerUserId: customerId, idempotencyKey: 'portal-idem-1' }),
    )
  })

  it('portal GET /[receipt] returns 404 for unknown or foreign receipt', async () => {
    const mockService = { getPortalRequestByReceipt: jest.fn(async () => null) }
    resolvePortalMock.mockResolvedValue({
      ok: true,
      ctx: {
        customerAuth: { sub: customerId, tenantId, orgId, resolvedFeatures: ['portal.privacy_requests.submit'] },
        container: { resolve: () => mockService },
        em: {},
      },
    })

    const req = new Request('https://app.example.com/api/privacy/portal/requests/PRV-FOREIGN-0000')
    const res = await portalReceiptGet(req, { params: Promise.resolve({ receipt: 'PRV-FOREIGN-0000' }) })
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toContain('no-store')
    void portalListGet
  })

  it('staff evidence route enforces no-store headers', async () => {
    const mockService = {
      getRestrictedEvidence: jest.fn(async () => ({
        requestId: 'req-1',
        receipt: 'PRV-1111-2222-3333',
        source: 'portal',
        requesterActorKind: 'customer',
        recorderActorKind: 'customer',
        recordedByUserId: customerId,
        approvedByUserId: null,
        sourceIp: '203.0.113.10',
        sourceIpAttribution: 'portal_transport',
        sourceIpExpiresAt: null,
        sourceIpScrubbedAt: null,
        controllerReference: null,
        receivedAt: '2026-12-10T10:00:00.000Z',
        createdAt: '2026-12-10T10:00:00.000Z',
      })),
    }
    resolveStaffMock.mockResolvedValue({
      ok: true,
      ctx: {
        actor: { userId: 'staff-1', tenantId, organizationId: orgId, isSuperAdmin: false, features: ['privacy.requests.view', 'privacy.requests.evidence.view'], allowedOrganizationIds: [orgId] },
        container: { resolve: () => mockService },
      },
    })
    const req = new Request('https://app.example.com/api/privacy/requests/req-1/evidence')
    const res = await staffEvidenceGet(req, { params: Promise.resolve({ id: 'req-1' }) })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toContain('no-store')
  })

  it('verifyPortalSameOrigin rejects mismatched Origin headers and captureTrustedRequestIp validates IPs', () => {
    const actualVerify = jest.requireActual('../lib/access').verifyPortalSameOrigin as typeof accessMod.verifyPortalSameOrigin
    const badOriginReq = new Request('https://app.example.com/api/privacy/portal/requests', {
      method: 'POST',
      headers: { Origin: 'https://evil.example.net' },
    })
    expect(actualVerify(badOriginReq)).toBe(false)

    const goodOriginReq = new Request('https://app.example.com/api/privacy/portal/requests', {
      method: 'POST',
      headers: { Origin: 'https://app.example.com' },
    })
    expect(actualVerify(goodOriginReq)).toBe(true)

    const cliIp = captureTrustedRequestIp(goodOriginReq, 'cli')
    expect(cliIp).toEqual({ sourceIp: null, attribution: 'unavailable_cli' })

    const invalidIpReq = new Request('https://app.example.com/api/privacy/requests', {
      headers: { 'x-forwarded-for': 'not-an-ip' },
    })
    expect(captureTrustedRequestIp(invalidIpReq, 'staff')).toEqual({
      sourceIp: null,
      attribution: 'unavailable_no_proxy',
    })
  })
})
