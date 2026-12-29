/** @jest-environment node */
import React from 'react'

const mockGetAuth = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockEmFindOne = jest.fn()
const mockChangeEmail = jest.fn()
const mockEmit = jest.fn()
const mockSendEmail = jest.fn()
const mockTranslate = jest.fn((_key: string, fallback?: string) => fallback ?? _key)
const mockRunRouteMutationGuards = jest.fn()
const mockGuardRunAfterSuccess = jest.fn()
const mockActionLog = jest.fn()
const mockResolveCustomerPortalRoot = jest.fn()
const mockUrlForCustomerOrg = jest.fn()
const mockReportError = jest.fn()
const mockLoggerError = jest.fn()
const mockResolveOrganizationScope = jest.fn()

const mockCustomerSessionService = { revokeAllUserSessions: jest.fn() }
const mockCustomerTokenService = { createEmailVerification: jest.fn() }

let actionLogRegistered = true

const mockContainer = {
  hasRegistration: jest.fn((token: string) => token !== 'actionLogService' || actionLogRegistered),
  resolve: jest.fn((token: string) => {
    if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
    if (token === 'em') return { findOne: mockEmFindOne }
    if (token === 'customerUserService') return { changeEmail: mockChangeEmail }
    if (token === 'customerSessionService') return mockCustomerSessionService
    if (token === 'customerTokenService') return mockCustomerTokenService
    if (token === 'actionLogService') return actionLogRegistered ? { log: mockActionLog } : null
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
  resolveTranslations: jest.fn(async () => ({ translate: mockTranslate })),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn((args: unknown) => mockSendEmail(args)),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn((args: unknown) => mockRunRouteMutationGuards(args)),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = {
    error: (...args: unknown[]) => mockLoggerError(...args),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    child: () => logger,
  }
  return { createLogger: () => logger }
})

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerUrl', () => ({
  resolveCustomerPortalRoot: (...args: unknown[]) => mockResolveCustomerPortalRoot(...args),
  urlForCustomerOrg: (...args: unknown[]) => mockUrlForCustomerOrg(...args),
}))

import { POST } from '@open-mercato/core/modules/customer_accounts/api/admin/users/[id]/change-email'
import { CustomerEmailChangeError } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const adminId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const foreignOrgId = '55555555-5555-4555-8555-555555555555'

function organizationScope(filterIds: string[] | null) {
  return { selectedId: filterIds?.[0] ?? null, filterIds, allowedIds: filterIds, tenantId }
}

function makeRequest(body: unknown, headers?: Record<string, string>) {
  return new Request(`http://localhost:3000/api/customer_accounts/admin/users/${userId}/change-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function collectLinks(node: unknown, links: string[] = []): string[] {
  if (node == null || typeof node === 'boolean') return links
  if (Array.isArray(node)) {
    for (const child of node) collectLinks(child, links)
    return links
  }
  if (React.isValidElement(node)) {
    const props = node.props as { href?: unknown; children?: unknown }
    if (typeof props.href === 'string' && props.href.length > 0) links.push(props.href)
    collectLinks(props.children, links)
  }
  return links
}

function collectText(node: unknown, parts: string[] = []): string[] {
  if (node == null || typeof node === 'boolean') return parts
  if (typeof node === 'string' || typeof node === 'number') {
    parts.push(String(node))
    return parts
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, parts)
    return parts
  }
  if (React.isValidElement(node)) {
    const props = node.props as { children?: unknown }
    collectText(props.children, parts)
  }
  return parts
}

describe('POST /api/customer_accounts/admin/users/[id]/change-email', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    actionLogRegistered = true
    mockGetAuth.mockResolvedValue({ sub: adminId, tenantId, orgId })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveOrganizationScope.mockResolvedValue(organizationScope([orgId]))
    mockEmFindOne.mockResolvedValue({
      id: userId,
      tenantId,
      organizationId: orgId,
      anonymizedAt: null,
      deletedAt: null,
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    })
    mockGuardRunAfterSuccess.mockResolvedValue(undefined)
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      runAfterSuccess: mockGuardRunAfterSuccess,
    })
    mockChangeEmail.mockResolvedValue({
      user: { id: userId, tenantId, organizationId: orgId },
      previousEmail: 'old@example.com',
      newEmail: 'new@example.com',
      verificationToken: 'raw-verify-token-123',
      updatedAt: new Date('2026-06-02T12:00:00.000Z'),
    })
    mockActionLog.mockResolvedValue(null)
    mockEmit.mockResolvedValue(undefined)
    mockResolveCustomerPortalRoot.mockResolvedValue('/acme/portal')
    mockUrlForCustomerOrg.mockResolvedValue('http://localhost:3000/acme/portal/verify?token=raw-verify-token-123&mode=email-change')
    mockSendEmail.mockResolvedValue(undefined)
  })

  it('rejects invalid user UUID with 400 before touching auth or services', async () => {
    const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: 'not-a-uuid' } })
    expect(res.status).toBe(400)
    expect(mockGetAuth).not.toHaveBeenCalled()
    expect(mockChangeEmail).not.toHaveBeenCalled()
  })

  it('returns 401 when unauthenticated and 403 when lacking customer_accounts.manage', async () => {
    mockGetAuth.mockResolvedValueOnce(null)
    expect((await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })).status).toBe(401)

    mockUserHasAllFeatures.mockResolvedValueOnce(false)
    expect((await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })).status).toBe(403)
    expect(mockChangeEmail).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 400 on malformed JSON or invalid email address', async () => {
    expect((await POST(makeRequest('{invalid'), { params: { id: userId } })).status).toBe(400)
    expect((await POST(makeRequest({ email: 'not-an-email' }), { params: { id: userId } })).status).toBe(400)
    expect(mockChangeEmail).not.toHaveBeenCalled()
  })

  it('returns 404 for another tenant/org or deleted user without running guards or emitting events', async () => {
    mockEmFindOne.mockResolvedValueOnce(null)
    expect((await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })).status).toBe(404)

    mockEmFindOne.mockResolvedValueOnce({ id: userId, tenantId, organizationId: orgId, anonymizedAt: null, deletedAt: new Date(), updatedAt: new Date() })
    expect((await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })).status).toBe(404)

    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockChangeEmail).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 409 customer_accounts.user_anonymized when anonymizedAt is set', async () => {
    mockEmFindOne.mockResolvedValueOnce({
      id: userId,
      tenantId,
      organizationId: orgId,
      anonymizedAt: new Date('2026-05-01T00:00:00.000Z'),
      deletedAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date(),
    })
    const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })
    const body = await res.json()

    expect(res.status).toBe(409)
    expect(body).toMatchObject({ ok: false, code: 'customer_accounts.user_anonymized' })
    expect(mockChangeEmail).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('maps taken address (409), anonymized user (409), unchanged address (400), and not found (404) errors from service', async () => {
    mockChangeEmail.mockRejectedValueOnce(
      new CustomerEmailChangeError('email_taken', 409, 'customer_accounts.email_taken'),
    )
    const takenRes = await POST(makeRequest({ email: 'taken@example.com' }), { params: { id: userId } })
    expect(takenRes.status).toBe(409)
    expect(await takenRes.json()).toMatchObject({ ok: false, code: 'customer_accounts.email_taken' })

    mockChangeEmail.mockRejectedValueOnce(
      new CustomerEmailChangeError('email_unchanged', 400, 'customer_accounts.email_unchanged'),
    )
    const unchangedRes = await POST(makeRequest({ email: 'old@example.com' }), { params: { id: userId } })
    expect(unchangedRes.status).toBe(400)
    expect(await unchangedRes.json()).toMatchObject({ ok: false, code: 'customer_accounts.email_unchanged' })

    mockChangeEmail.mockRejectedValueOnce(
      new CustomerEmailChangeError('user_anonymized', 409, 'customer_accounts.user_anonymized'),
    )
    const anonRes = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })
    expect(anonRes.status).toBe(409)
    expect(await anonRes.json()).toMatchObject({ ok: false, code: 'customer_accounts.user_anonymized' })

    expect(mockEmit).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockActionLog).not.toHaveBeenCalled()
  })

  it('rejects stale optimistic-lock writes before invoking guards or changeEmail', async () => {
    const res = await POST(
      makeRequest({ email: 'new@example.com' }, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-01-01T00:00:00.000Z' }),
      { params: { id: userId } },
    )
    expect(res.status).toBe(409)
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockChangeEmail).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('falls back to createdAt for optimistic locking when updatedAt is null', async () => {
    const createdAt = '2026-06-01T00:00:00.000Z'
    mockEmFindOne.mockResolvedValueOnce({
      id: userId,
      anonymizedAt: null,
      deletedAt: null,
      createdAt: new Date(createdAt),
      updatedAt: null,
    })

    const staleRes = await POST(
      makeRequest({ email: 'new@example.com' }, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-01-01T00:00:00.000Z' }),
      { params: { id: userId } },
    )
    expect(staleRes.status).toBe(409)
    expect(await staleRes.json()).toMatchObject({
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: createdAt,
    })
    expect(mockEmFindOne).toHaveBeenCalledWith(
      expect.anything(),
      { id: userId, tenantId, organizationId: { $in: [orgId] } },
      undefined,
    )
    expect(mockChangeEmail).not.toHaveBeenCalled()

    mockEmFindOne.mockResolvedValueOnce({
      id: userId,
      anonymizedAt: null,
      deletedAt: null,
      createdAt: new Date(createdAt),
      updatedAt: null,
    })
    const freshRes = await POST(
      makeRequest({ email: 'new@example.com' }, { [OPTIMISTIC_LOCK_HEADER_NAME]: createdAt }),
      { params: { id: userId } },
    )
    expect(freshRes.status).toBe(200)
    expect(mockChangeEmail).toHaveBeenCalledTimes(1)
  })

  it('honors mutation guard rejections and passes no email in the guard payload', async () => {
    mockRunRouteMutationGuards.mockResolvedValueOnce({
      ok: false,
      response: new Response(JSON.stringify({ ok: false, error: 'Locked' }), { status: 423 }),
    })

    const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })
    expect(res.status).toBe(423)
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({
        resourceKind: 'customer_accounts.user',
        resourceId: userId,
        operation: 'update',
        mutationPayload: { id: userId },
      }),
    }))
    expect(JSON.stringify(mockRunRouteMutationGuards.mock.calls[0])).not.toContain('new@example.com')
    expect(mockChangeEmail).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('updates email, logs audit without addresses, emits address-free event, and sends verification + no-link notice emails', async () => {
    const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({
      ok: true,
      email: 'new@example.com',
      emailVerifiedAt: null,
      updatedAt: '2026-06-02T12:00:00.000Z',
    })

    expect(mockChangeEmail).toHaveBeenCalledWith(
      userId,
      { tenantId, organizationId: orgId },
      'new@example.com',
      { customerSessionService: mockCustomerSessionService, customerTokenService: mockCustomerTokenService },
    )
    expect(mockGuardRunAfterSuccess).toHaveBeenCalledTimes(1)

    // Event payload MUST hold only { id, tenantId, organizationId } and NO addresses.
    expect(mockEmit).toHaveBeenCalledTimes(1)
    expect(mockEmit).toHaveBeenCalledWith('customer_accounts.user.email_changed', {
      id: userId,
      tenantId,
      organizationId: orgId,
    })
    const serializedEvent = JSON.stringify(mockEmit.mock.calls[0])
    expect(serializedEvent).not.toContain('old@example.com')
    expect(serializedEvent).not.toContain('new@example.com')
    expect(serializedEvent).not.toContain('raw-verify-token-123')

    // Audit log MUST omit email addresses and tokens.
    expect(mockActionLog).toHaveBeenCalledTimes(1)
    expect(mockActionLog).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId: orgId,
      actorUserId: adminId,
      commandId: 'customer_accounts.user.change_email',
      resourceKind: 'customer_accounts:customer_user',
      resourceId: userId,
    }))
    const serializedAudit = JSON.stringify(mockActionLog.mock.calls[0])
    expect(serializedAudit).not.toContain('old@example.com')
    expect(serializedAudit).not.toContain('new@example.com')
    expect(serializedAudit).not.toContain('raw-verify-token-123')

    // Two emails: verification link to new address, no-link notice to old address.
    expect(mockSendEmail).toHaveBeenCalledTimes(2)
    const verifyCall = mockSendEmail.mock.calls[0][0]
    expect(verifyCall.to).toBe('new@example.com')
    expect(verifyCall.tenantId).toBe(tenantId)
    expect(verifyCall.organizationId).toBe(orgId)
    const verifyLinks = collectLinks(verifyCall.react)
    expect(verifyLinks).toEqual(['http://localhost:3000/acme/portal/verify?token=raw-verify-token-123&mode=email-change'])

    const noticeCall = mockSendEmail.mock.calls[1][0]
    expect(noticeCall.to).toBe('old@example.com')
    expect(noticeCall.tenantId).toBe(tenantId)
    expect(noticeCall.organizationId).toBe(orgId)
    expect(collectLinks(noticeCall.react)).toEqual([])
    const noticeText = collectText(noticeCall.react).join(' ')
    expect(noticeText).not.toContain('new@example.com')
    expect(noticeText).not.toContain('raw-verify-token-123')
  })

  it('prefers the organization custom domain in the verification link', async () => {
    mockResolveCustomerPortalRoot.mockResolvedValueOnce('https://portal.customer.example')

    const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })
    expect(res.status).toBe(200)
    const verifyLinks = collectLinks(mockSendEmail.mock.calls[0][0].react)
    expect(verifyLinks).toEqual(['https://portal.customer.example/verify?token=raw-verify-token-123&mode=email-change'])
  })

  it('preserves 200 and reports telemetry without leaking email addresses when post-commit email/event/audit fail', async () => {
    mockActionLog.mockRejectedValueOnce(new Error('audit down'))
    mockEmit.mockRejectedValueOnce(new Error('bus down'))
    mockSendEmail
      .mockRejectedValueOnce(new Error('smtp 1 down'))
      .mockRejectedValueOnce(new Error('smtp 2 down'))

    const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })
    expect(res.status).toBe(200)
    expect(mockReportError).toHaveBeenCalledTimes(4)
    expect(mockLoggerError).toHaveBeenCalledTimes(4)
    const serializedLogs = JSON.stringify(mockLoggerError.mock.calls) + JSON.stringify(mockReportError.mock.calls)
    expect(serializedLogs).not.toContain('old@example.com')
    expect(serializedLogs).not.toContain('new@example.com')
    expect(serializedLogs).not.toContain('raw-verify-token-123')
  })

  describe('target organization scope (#5577)', () => {
    const foreignUser = {
      id: userId,
      tenantId,
      organizationId: foreignOrgId,
      anonymizedAt: null,
      deletedAt: null,
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    }

    it('changes the email of a user from another organization selected in the switcher', async () => {
      mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))
      mockEmFindOne.mockResolvedValue(foreignUser)
      mockChangeEmail.mockResolvedValueOnce({
        user: { id: userId, tenantId, organizationId: foreignOrgId },
        previousEmail: 'old@example.com',
        newEmail: 'new@example.com',
        verificationToken: 'raw-verify-token-123',
        updatedAt: new Date('2026-06-02T12:00:00.000Z'),
      })

      const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })

      expect(res.status).toBe(200)
      const [, where] = mockEmFindOne.mock.calls[0]
      expect(where).toMatchObject({ id: userId, tenantId, organizationId: { $in: [foreignOrgId] } })
      expect(where).not.toHaveProperty('deletedAt')
      expect(mockUserHasAllFeatures).toHaveBeenLastCalledWith(
        adminId,
        ['customer_accounts.manage'],
        { tenantId, organizationId: foreignOrgId },
      )
      expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
        auth: { tenantId, organizationId: foreignOrgId, userId: adminId },
      }))
      expect(mockChangeEmail).toHaveBeenCalledWith(
        userId,
        { tenantId, organizationId: foreignOrgId },
        'new@example.com',
        expect.any(Object),
      )
    })

    it('returns 404 without changing anything when the user is outside the selected organizations', async () => {
      mockEmFindOne.mockResolvedValue(null)

      const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })

      expect(res.status).toBe(404)
      expect(mockEmFindOne.mock.calls[0][1]).toMatchObject({ organizationId: { $in: [orgId] } })
      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
      expect(mockChangeEmail).not.toHaveBeenCalled()
    })

    it('returns 403 when the caller lacks customer_accounts.manage in the target user organization', async () => {
      mockResolveOrganizationScope.mockResolvedValue(organizationScope(null))
      mockEmFindOne.mockResolvedValue(foreignUser)
      mockUserHasAllFeatures.mockImplementation(async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
        scope.organizationId === null || scope.organizationId === orgId,
      )

      const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })

      expect(res.status).toBe(403)
      expect(mockUserHasAllFeatures).toHaveBeenLastCalledWith(
        adminId,
        ['customer_accounts.manage'],
        { tenantId, organizationId: foreignOrgId },
      )
      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
      expect(mockChangeEmail).not.toHaveBeenCalled()
      expect(mockEmit).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('returns 422 without expiring cookie before looking up the user when the organization selection was rejected', async () => {
      mockResolveOrganizationScope.mockResolvedValue({ ...organizationScope([orgId]), selectionRejected: true })

      const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })

      expect(res.status).toBe(422)
      expect(await res.json()).toMatchObject({ ok: false, code: 'organization_selection_invalid' })
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mockEmFindOne).not.toHaveBeenCalled()
      expect(mockChangeEmail).not.toHaveBeenCalled()
    })

    it('returns 403 before looking up the user when the organization scope is explicitly empty', async () => {
      mockResolveOrganizationScope.mockResolvedValue(organizationScope([]))

      const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })

      expect(res.status).toBe(403)
      expect(mockEmFindOne).not.toHaveBeenCalled()
      expect(mockChangeEmail).not.toHaveBeenCalled()
    })

    it('succeeds when auth.orgId is null (e.g. superadmin under All organizations) and caller is authorized in target org', async () => {
      mockGetAuth.mockResolvedValue({ sub: adminId, tenantId, orgId: null, isSuperAdmin: true })
      mockResolveOrganizationScope.mockResolvedValue(organizationScope(null))
      mockEmFindOne.mockResolvedValue(foreignUser)
      mockChangeEmail.mockResolvedValueOnce({
        user: { id: userId, tenantId, organizationId: foreignOrgId },
        previousEmail: 'old@example.com',
        newEmail: 'new@example.com',
        verificationToken: 'raw-verify-token-123',
        updatedAt: new Date('2026-06-02T12:00:00.000Z'),
      })

      const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })

      expect(res.status).toBe(200)
      expect(mockChangeEmail).toHaveBeenCalledTimes(1)
    })

    it('allows changing email when manage is granted only in the selected non-home organization', async () => {
      mockResolveOrganizationScope.mockResolvedValue(organizationScope([foreignOrgId]))
      mockEmFindOne.mockResolvedValue(foreignUser)
      mockUserHasAllFeatures.mockImplementation(
        async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
          scope.organizationId === foreignOrgId,
      )
      mockChangeEmail.mockResolvedValueOnce({
        user: { id: userId, tenantId, organizationId: foreignOrgId },
        previousEmail: 'old@example.com',
        newEmail: 'new@example.com',
        verificationToken: 'raw-verify-token-123',
        updatedAt: new Date('2026-06-02T12:00:00.000Z'),
      })

      const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })

      expect(res.status).toBe(200)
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
      mockUserHasAllFeatures.mockImplementation(
        async (_sub: string, _features: string[], scope: { organizationId?: string | null }) =>
          scope.organizationId === null || scope.organizationId === foreignOrgId,
      )

      const res = await POST(makeRequest({ email: 'new@example.com' }), { params: { id: userId } })

      expect(res.status).toBe(403)
      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
      expect(mockChangeEmail).not.toHaveBeenCalled()
    })
  })
})
