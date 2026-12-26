import { GET as staffListGet, POST as staffPost } from '../api/requests/route'
import { POST as portalPost, GET as portalListGet, metadata as portalRequestsMetadata } from '../api/portal/requests/route'
import { GET as portalReceiptGet, metadata as portalReceiptMetadata } from '../api/portal/requests/[receipt]/route'
import { GET as staffEvidenceGet } from '../api/requests/[id]/evidence/route'
import { POST as staffApprovePost } from '../api/requests/[id]/actions/approve/route'
import { createPrivacyRequestService } from '../lib/requestService'
import * as accessMod from '../lib/access'
import { captureTrustedRequestIp } from '../lib/ip'
import { PrivacyRequestError } from '../lib/errors'
import { DataExitSubjectError } from '../../../lib/data-exit-subject-contract'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polish from '../i18n/pl.json'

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

  it.each([
    [new PrivacyRequestError('optimistic_lock_conflict'), 409, 'optimistic_lock_conflict'],
    [new DataExitSubjectError('retry_unavailable'), 422, 'retry_unavailable'],
  ] as const)('maps a domain error across runtime module boundaries', async (error, status, code) => {
    Object.setPrototypeOf(error, Error.prototype)
    const response = await accessMod.handlePrivacyRouteError(error)
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ code })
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

    // Default trustProxyDepth=0 ignores spoofed x-forwarded-for; explicit depth=1 extracts valid IPv4/IPv6
    const forwardedReq = new Request('https://app.example.com/api/privacy/requests', {
      headers: { 'x-forwarded-for': '198.51.100.7' },
    })
    expect(captureTrustedRequestIp(forwardedReq, 'staff', 0)).toEqual({
      sourceIp: null,
      attribution: 'unavailable_no_proxy',
    })
    expect(captureTrustedRequestIp(forwardedReq, 'portal', 1)).toEqual({
      sourceIp: '198.51.100.7',
      attribution: 'portal_transport',
    })

    // verifyPortalSameOrigin rejects scheme mismatch, spoofed x-forwarded-host at depth 0, empty Bearer, and cross-site GET
    expect(
      actualVerify(
        new Request('https://app.example.com/api/privacy/portal/requests', {
          method: 'POST',
          headers: { Origin: 'http://app.example.com' },
        }),
      ),
    ).toBe(false)
    expect(
      actualVerify(
        new Request('https://app.example.com/api/privacy/portal/requests', {
          method: 'POST',
          headers: { Origin: 'https://evil.example.net', 'x-forwarded-host': 'evil.example.net' },
        }),
      ),
    ).toBe(false)
    expect(
      actualVerify(
        new Request('https://app.example.com/api/privacy/portal/requests', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' },
        }),
      ),
    ).toBe(false)
    expect(
      actualVerify(
        new Request('https://app.example.com/api/privacy/portal/requests', {
          method: 'GET',
          headers: { 'Sec-Fetch-Site': 'cross-site' },
        }),
        { isSafeMethod: true },
      ),
    ).toBe(false)
  })

  it.each([
    { tenantScopeWide: undefined, organizationId: undefined, isSuperAdmin: true },
    { tenantScopeWide: false, organizationId: undefined, isSuperAdmin: true },
    { tenantScopeWide: undefined, organizationId: null, isSuperAdmin: false },
    { tenantScopeWide: true, organizationId: undefined, isSuperAdmin: false },
  ])('rejects implicit or unauthorized tenant intake: %j', async ({ isSuperAdmin, ...scopeInput }) => {
    const createStaffRequest = jest.fn()
    resolveStaffMock.mockResolvedValue({
      ok: true,
      ctx: {
        auth: { sub: 'staff-1', tenantId, orgId },
        actor: {
          userId: 'staff-1', tenantId, organizationId: null, isSuperAdmin,
          features: ['privacy.requests.intake'], allowedOrganizationIds: [orgId],
        },
        container: { hasRegistration: () => false, resolve: (name: string) => name === 'privacyRequestService' ? { createStaffRequest } : undefined },
        em: {},
      },
    })
    const response = await staffPost(new Request('https://app.example.com/api/privacy/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'tenant-intake-scope' },
      body: JSON.stringify({ requestedRight: 'access_export', controllerReference: 'REF-SCOPE', ...scopeInput }),
    }))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'scope_forbidden' })
    expect(createStaffRequest).not.toHaveBeenCalled()
  })

  it.each([
    { scopeInput: { organizationId: null }, selectedOrganizationId: null, expectedOrganizationId: null, isSuperAdmin: true, features: ['privacy.requests.intake'] },
    { scopeInput: { organizationId: null, tenantScopeWide: false }, selectedOrganizationId: null, expectedOrganizationId: null, isSuperAdmin: true, features: ['privacy.requests.intake'] },
    { scopeInput: { organizationId: null }, selectedOrganizationId: orgId, expectedOrganizationId: null, isSuperAdmin: false, features: ['privacy.requests.intake', 'data_exit.export_tenant'] },
    { scopeInput: { tenantScopeWide: true }, selectedOrganizationId: null, expectedOrganizationId: null, isSuperAdmin: true, features: ['privacy.requests.intake'] },
    { scopeInput: {}, selectedOrganizationId: orgId, expectedOrganizationId: orgId, isSuperAdmin: false, features: ['privacy.requests.intake'] },
    { scopeInput: { organizationId: orgId }, selectedOrganizationId: null, expectedOrganizationId: orgId, isSuperAdmin: false, features: ['privacy.requests.intake'] },
  ])('preserves explicit and selected intake scope: %j', async ({ scopeInput, selectedOrganizationId, expectedOrganizationId, isSuperAdmin, features }) => {
    const createStaffRequest = jest.fn(async () => ({
      created: true,
      request: {
        id: 'request-scope', receipt: 'PRV-AAAA-BBBB-CCCC', state: 'received',
        createdAt: new Date('2026-12-17T10:00:00Z'), updatedAt: new Date('2026-12-17T10:00:00Z'),
      },
    }))
    resolveStaffMock.mockResolvedValue({
      ok: true,
      ctx: {
        auth: { sub: 'staff-1', tenantId, orgId },
        actor: {
          userId: 'staff-1', tenantId, organizationId: selectedOrganizationId, isSuperAdmin,
          features, allowedOrganizationIds: null,
        },
        container: { hasRegistration: () => false, resolve: (name: string) => name === 'privacyRequestService' ? { createStaffRequest } : undefined },
        em: {},
      },
    })
    const response = await staffPost(new Request('https://app.example.com/api/privacy/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'explicit-scope' },
      body: JSON.stringify({ requestedRight: 'access_export', controllerReference: 'REF-SCOPE', ...scopeInput }),
    }))
    expect(response.status).toBe(201)
    expect(createStaffRequest).toHaveBeenCalledWith(expect.objectContaining({ tenantId, organizationId: expectedOrganizationId }))
  })

  it('rejects malformed JSON, missing Idempotency-Key, and unknown staff list query params with 422', async () => {
    const usePolishForNextResponse = () => jest.mocked(resolveTranslations).mockResolvedValueOnce({
      locale: 'pl',
      dict: polish,
      translate: createFallbackTranslator(polish),
      t: createTranslator(polish),
    })
    usePolishForNextResponse()
    usePolishForNextResponse()
    const mockService = {
      createPortalRemovalRequest: jest.fn(),
      listPortalRequests: jest.fn(async () => []),
      createStaffRequest: jest.fn(),
      listStaffRequests: jest.fn(),
      getDataExitCapabilities: jest.fn(),
    }
    resolvePortalMock.mockResolvedValue({
      ok: true,
      ctx: {
        customerAuth: { sub: customerId, tenantId, orgId, resolvedFeatures: ['portal.privacy_requests.submit'] },
        container: { resolve: () => mockService },
        em: {},
      },
    })
    const malformedPortal = await portalPost(
      new Request('https://app.example.com/api/privacy/portal/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com', 'Idempotency-Key': 'k-bad' },
        body: '{not-valid-json',
      }),
    )
    expect(malformedPortal.status).toBe(422)

    const missingKeyPortal = await portalPost(
      new Request('https://app.example.com/api/privacy/portal/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
        body: '{}',
      }),
    )
    expect(missingKeyPortal.status).toBe(422)
    await expect(missingKeyPortal.json()).resolves.toEqual({
      code: 'validation_failed',
      error: polish['privacy.errors.validation_failed'],
      fieldErrors: { idempotencyKey: [polish['privacy.errors.idempotency_key_required']] },
    })

    resolveStaffMock.mockResolvedValue({
      ok: true,
      ctx: {
        auth: { sub: 'staff-1', tenantId, orgId, isApiKey: false },
        actor: {
          userId: 'staff-1',
          tenantId,
          organizationId: orgId,
          isSuperAdmin: false,
          features: ['privacy.requests.view', 'privacy.requests.intake'],
          allowedOrganizationIds: [orgId],
        },
        container: { hasRegistration: () => false, resolve: () => mockService },
        em: {},
      },
    })
    const badListQuery = await staffListGet(
      new Request('https://app.example.com/api/privacy/requests?email=leak@example.com'),
    )
    expect(badListQuery.status).toBe(422)

    usePolishForNextResponse()
    const missingKeyStaff = await staffPost(
      new Request('https://app.example.com/api/privacy/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestedRight: 'access_export', controllerReference: 'REF-NO-KEY' }),
      }),
    )
    expect(missingKeyStaff.status).toBe(422)
    await expect(missingKeyStaff.json()).resolves.toEqual({
      code: 'validation_failed',
      error: polish['privacy.errors.validation_failed'],
      fieldErrors: { idempotencyKey: [polish['privacy.errors.idempotency_key_required']] },
    })

    usePolishForNextResponse()
    const missingIdentityStaff = await staffPost(
      new Request('https://app.example.com/api/privacy/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'missing-identity' },
        body: JSON.stringify({ requestedRight: 'access_export' }),
      }),
    )
    expect(missingIdentityStaff.status).toBe(422)
    await expect(missingIdentityStaff.json()).resolves.toMatchObject({
      fieldErrors: { subjectRef: [polish['privacy.errors.intake_identity_required']] },
    })

    usePolishForNextResponse()
    const invalidFieldsStaff = await staffPost(
      new Request('https://app.example.com/api/privacy/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestedRight: 'access_export', subjectRef: { kind: 'customer', id: '' }, idempotencyKey: ' ' }),
      }),
    )
    expect(invalidFieldsStaff.status).toBe(422)
    await expect(invalidFieldsStaff.json()).resolves.toMatchObject({
      fieldErrors: {
        subjectRef: [polish['privacy.errors.intake_identity_invalid']],
        idempotencyKey: [polish['privacy.errors.idempotency_key_invalid']],
      },
    })
    expect(mockService.createStaffRequest).not.toHaveBeenCalled()
    expect(mockService.createPortalRemovalRequest).not.toHaveBeenCalled()

    // Portal GET routes request origin verification on safe methods
    await portalListGet(new Request('https://app.example.com/api/privacy/portal/requests'))
    expect(resolvePortalMock).toHaveBeenCalledWith(expect.anything(), { verifyOrigin: true, isSafeMethod: true })

    // verifyPortalSameOrigin accepts matching Host header origin (e.g. Next.js internal localhost URL vs 127.0.0.1 Host)
    // while still rejecting cross-site origins
    const sameHostReq = new Request('http://localhost:5001/api/privacy/portal/requests', {
      method: 'POST',
      headers: { Host: '127.0.0.1:5001', Origin: 'http://127.0.0.1:5001' },
    })
    expect(accessMod.verifyPortalSameOrigin(sameHostReq)).toBe(true)
    const crossSiteReq = new Request('http://localhost:5001/api/privacy/portal/requests', {
      method: 'POST',
      headers: { Host: '127.0.0.1:5001', Origin: 'https://evil.example.net' },
    })
    expect(accessMod.verifyPortalSameOrigin(crossSiteReq)).toBe(false)
  })

  it('rejects oversized JSON bodies with 413 payload_too_large via Content-Length, stream limit, and fallback', async () => {
    const actualReadStrict = jest.requireActual('../lib/access').readStrictJsonBody as typeof accessMod.readStrictJsonBody

    // Early Content-Length rejection without reading body
    const readSpy = jest.fn()
    const oversizedHeaderReq = new Request('https://app.example.com/api/privacy/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(65 * 1024) },
      body: JSON.stringify({ ok: true }),
    })
    Object.defineProperty(oversizedHeaderReq, 'text', { value: readSpy })
    const resHeader = await actualReadStrict(oversizedHeaderReq, { maxBytes: 1024 })
    expect(resHeader.ok).toBe(false)
    if (!resHeader.ok) {
      expect(resHeader.response.status).toBe(413)
      await expect(resHeader.response.json()).resolves.toMatchObject({ code: 'payload_too_large' })
    }
    expect(readSpy).not.toHaveBeenCalled()

    // Chunked stream exceeding maxBytes without Content-Length cancels reader and returns 413
    const cancelSpy = jest.fn(async () => undefined)
    let readIndex = 0
    const chunks = [new Uint8Array(600).fill(97), new Uint8Array(600).fill(98)]
    const streamReq = {
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: jest.fn(async () => {
            if (readIndex < chunks.length) {
              return { done: false, value: chunks[readIndex++] }
            }
            return { done: true, value: undefined }
          }),
          cancel: cancelSpy,
          releaseLock: jest.fn(),
        }),
      },
    } as unknown as Request
    const resStream = await actualReadStrict(streamReq, { maxBytes: 1024 })
    expect(resStream.ok).toBe(false)
    if (!resStream.ok) {
      expect(resStream.response.status).toBe(413)
      await expect(resStream.response.json()).resolves.toMatchObject({ code: 'payload_too_large' })
    }
    expect(cancelSpy).toHaveBeenCalledTimes(1)

    // req.text() fallback enforces UTF-8 byte length
    const textFallbackReq = {
      headers: new Headers(),
      body: null,
      text: jest.fn(async () => JSON.stringify({ pad: 'x'.repeat(2000) })),
    } as unknown as Request
    const resFallback = await actualReadStrict(textFallbackReq, { maxBytes: 1024 })
    expect(resFallback.ok).toBe(false)
    if (!resFallback.ok) {
      expect(resFallback.response.status).toBe(413)
      await expect(resFallback.response.json()).resolves.toMatchObject({ code: 'payload_too_large' })
    }
  })

  it('portal POST enforces rate limit before reading the body and caps body at 1024 bytes', async () => {
    const rateLimitMock = accessMod.enforcePrivacyIntakeRateLimit as jest.Mock
    const mockService = { createPortalRemovalRequest: jest.fn() }
    resolvePortalMock.mockResolvedValue({
      ok: true,
      ctx: {
        customerAuth: { sub: customerId, tenantId, orgId, resolvedFeatures: ['portal.privacy_requests.submit'] },
        container: { resolve: () => mockService },
        em: {},
      },
    })

    // Rate limit fires BEFORE body reading
    rateLimitMock.mockResolvedValueOnce(Response.json({ error: 'Too many', code: 'rate_limited' }, { status: 429 }))
    const bodyGetReaderSpy = jest.fn()
    const rateLimitedReq = new Request('https://app.example.com/api/privacy/portal/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
      body: JSON.stringify({ pad: 'a'.repeat(5000) }),
    })
    Object.defineProperty(rateLimitedReq, 'body', { value: { getReader: bodyGetReaderSpy } })
    const res429 = await portalPost(rateLimitedReq)
    expect(res429.status).toBe(429)
    expect(bodyGetReaderSpy).not.toHaveBeenCalled()

    // Oversized body (> 1024 bytes) rejected with 413
    const res413 = await portalPost(
      new Request('https://app.example.com/api/privacy/portal/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com', 'Idempotency-Key': 'k-big' },
        body: JSON.stringify({ pad: 'a'.repeat(2048) }),
      }),
    )
    expect(res413.status).toBe(413)
    await expect(res413.json()).resolves.toMatchObject({ code: 'payload_too_large' })
    expect(mockService.createPortalRemovalRequest).not.toHaveBeenCalled()
  })

  it('POST /api/privacy/requests/[id]/actions/approve refuses API keys with 403 approval_forbidden before guards or service', async () => {
    const approveLinkedRun = jest.fn()
    resolveStaffMock.mockResolvedValue({
      ok: true,
      ctx: {
        auth: {
          sub: 'api_key:00000000-0000-4000-8000-000000000401',
          tenantId,
          orgId,
          isApiKey: true,
          keyId: '00000000-0000-4000-8000-000000000401',
        },
        actor: {
          userId: 'api_key:00000000-0000-4000-8000-000000000401',
          tenantId,
          organizationId: orgId,
          isSuperAdmin: false,
          features: ['privacy.requests.view', 'data_exit.subject_erasure_approve', 'data_exit.subject_anonymize'],
          allowedOrganizationIds: [orgId],
          isApiKey: true,
        },
        container: { resolve: () => ({ approveLinkedRun }) },
        em: {},
      },
    })

    const res = await staffApprovePost(
      new Request('https://app.example.com/api/privacy/requests/00000000-0000-4000-8000-000000000501/actions/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runId: '00000000-0000-4000-8000-000000000502',
          approvalProof: 'v1.token.sig',
        }),
      }),
      { params: Promise.resolve({ id: '00000000-0000-4000-8000-000000000501' }) },
    )
    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({ code: 'approval_forbidden' })
    expect(approveLinkedRun).not.toHaveBeenCalled()

    // Service-level defense in depth also refuses API-key actors
    const service = createPrivacyRequestService({
      container: { hasRegistration: () => false } as unknown as Parameters<typeof createPrivacyRequestService>[0]['container'],
      em: {} as unknown as Parameters<typeof createPrivacyRequestService>[0]['em'],
    })
    await expect(
      service.approveLinkedRun({
        actor: {
          userId: 'api_key:00000000-0000-4000-8000-000000000401',
          tenantId,
          organizationId: orgId,
          isSuperAdmin: false,
          features: ['privacy.requests.view', 'data_exit.subject_erasure_approve', 'data_exit.subject_anonymize'],
          allowedOrganizationIds: [orgId],
          isApiKey: true,
        },
        requestId: '00000000-0000-4000-8000-000000000501',
        runId: '00000000-0000-4000-8000-000000000502',
        approvalProof: 'v1.token.sig',
      }),
    ).rejects.toMatchObject({ code: 'approval_forbidden', status: 403 })
  })
})
