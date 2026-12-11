/** @jest-environment node */
import {
  signAudienceJwt,
  signJwt,
} from '@open-mercato/shared/lib/auth/jwt'

const findActiveSessionForClaims = jest.fn()
const hasActiveSessionForUser = jest.fn()
const findOneWithDecryption = jest.fn()
const loadAcl = jest.fn()
const getEffectiveFeatures = jest.fn()
const mockEm = {}
const containerResolve = jest.fn()
const createRequestContainer = jest.fn(async () => ({
  resolve: (name: string) => containerResolve(name),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

// Import after mocks are set up.
const { getCustomerAuthFromRequest } = require('@open-mercato/core/modules/customer_accounts/lib/customerAuth') as typeof import('@open-mercato/core/modules/customer_accounts/lib/customerAuth')

beforeAll(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-unit-tests'
})

const CUSTOMER_AUDIENCE = 'customer'
const sessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const userId = 'uuuuuuuu-uuuu-4uuu-8uuu-uuuuuuuuuuuu'
const tenantId = 'tttttttt-tttt-4ttt-8ttt-tttttttttttt'
const orgId = 'oooooooo-oooo-4ooo-8ooo-oooooooooooo'

function buildCustomerCookieHeader(token: string): string {
  return `customer_auth_token=${token}`
}

function buildCustomerPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: userId,
    sid: sessionId,
    type: 'customer',
    tenantId,
    orgId,
    email: 'customer@example.test',
    displayName: 'Customer User',
    resolvedFeatures: ['customer_portal.view'],
    ...overrides,
  }
}

describe('getCustomerAuthFromRequest — session revocation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    containerResolve.mockImplementation((name: string) => {
      if (name === 'customerSessionService') {
        return { findActiveSessionForClaims, hasActiveSessionForUser }
      }
      if (name === 'customerRbacService') {
        return { loadAcl, getEffectiveFeatures }
      }
      if (name === 'em') return mockEm
      return null
    })
    findOneWithDecryption.mockResolvedValue({
      id: userId,
      tenantId,
      organizationId: orgId,
      customerEntityId: null,
      personEntityId: null,
      sessionsRevokedAt: null,
      deletedAt: null,
      isActive: true,
    })
    loadAcl.mockResolvedValue({ isPortalAdmin: false, features: ['customer_portal.view'] })
    getEffectiveFeatures.mockResolvedValue(['customer_portal.view'])
    findActiveSessionForClaims.mockResolvedValue({
      id: sessionId,
      deletedAt: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })
  })

  it('enters verified customer identity bootstrap before creating the session container', async () => {
    const { registerDatabaseRuntimeAdapter } = await import('@open-mercato/shared/lib/db/runtime')
    const runtimeKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
    const globals = globalThis as Record<symbol, unknown>
    let entered = false
    delete globals[runtimeKey]
    registerDatabaseRuntimeAdapter({
      id: 'portal-auth-test', version: '1', configurationKey: 'portal-auth-test',
      configurePool: () => { throw new Error('[internal] No pool in this fixture') },
      run: (context, callback) => {
        entered = true
        expect(context).toMatchObject({ kind: 'identity', tenantId, operation: 'customer-session-authentication' })
        return callback()
      },
    })
    createRequestContainer.mockImplementationOnce(async () => {
      expect(entered).toBe(true)
      return { resolve: (name: string) => containerResolve(name) }
    })
    try {
      const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
      const request = new Request('https://example.test/api/portal', { headers: { cookie: buildCustomerCookieHeader(token) } })
      expect(await getCustomerAuthFromRequest(request)).toMatchObject({ tenantId })
    } finally { delete globals[runtimeKey] }
  })

  it('distinguishes unavailable identity storage from an unauthenticated customer', async () => {
    const { resolveCustomerAuthFromRequestDetailed } = await import('../lib/customerAuth')
    findActiveSessionForClaims.mockRejectedValue(new Error('[internal] identity store unavailable'))
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
    const request = new Request('https://example.test/api/portal', { headers: { cookie: buildCustomerCookieHeader(token) } })
    expect(await resolveCustomerAuthFromRequestDetailed(request)).toEqual({ auth: null, status: 'error' })
    expect(await getCustomerAuthFromRequest(request)).toBeNull()
  })

  it.each(['cookie', 'bearer'])('accepts a post-reset session created within the same JWT second via %s', async (credential) => {
    const second = Math.floor(Date.now() / 1000)
    findOneWithDecryption.mockResolvedValueOnce({
      id: userId, tenantId, organizationId: orgId, customerEntityId: null, personEntityId: null,
      sessionsRevokedAt: new Date(second * 1000 + 100), deletedAt: null, isActive: true,
    })
    findActiveSessionForClaims.mockResolvedValueOnce({ id: sessionId, createdAt: new Date(second * 1000 + 200) })
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload({ iat: second }))
    const headers: Record<string, string> = credential === 'cookie' ? { cookie: buildCustomerCookieHeader(token) } : { authorization: `Bearer ${token}` }

    await expect(getCustomerAuthFromRequest(new Request('http://localhost/api/customer/me', { headers }))).resolves.toMatchObject({ sub: userId, sid: sessionId })
  })

  it('rejects a pre-reset session even when its refreshed JWT has a later issued-at', async () => {
    const second = Math.floor(Date.now() / 1000)
    findOneWithDecryption.mockResolvedValueOnce({
      id: userId, tenantId, organizationId: orgId, customerEntityId: null, personEntityId: null,
      sessionsRevokedAt: new Date(second * 1000 + 100), deletedAt: null, isActive: true,
    })
    findActiveSessionForClaims.mockResolvedValueOnce({ id: sessionId, createdAt: new Date(second * 1000 - 100) })
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload({ iat: second + 1 }))

    await expect(getCustomerAuthFromRequest(new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    }))).resolves.toBeNull()
    expect(loadAcl).not.toHaveBeenCalled()
  })

  it.each([[-100, false], [100, true]])('checks session creation at millisecond precision after bulk revocation (%s ms)', async (offset, authorized) => {
    const revokedAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 500)
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
    findOneWithDecryption.mockResolvedValueOnce({
      id: userId,
      tenantId,
      organizationId: orgId,
      sessionsRevokedAt: revokedAt,
      isActive: true,
    })
    findActiveSessionForClaims.mockResolvedValueOnce({
      id: sessionId,
      createdAt: new Date(revokedAt.getTime() + offset),
    })

    const auth = await getCustomerAuthFromRequest(new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    }))
    expect(Boolean(auth)).toBe(authorized)
  })

  it('accepts a valid customer token and looks up the referenced session', async () => {
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    const result = await getCustomerAuthFromRequest(req)

    expect(result).toMatchObject({ sub: userId, sid: sessionId, type: 'customer' })
    expect(findActiveSessionForClaims).toHaveBeenCalledWith({
      sessionId,
      userId,
      tenantId,
      organizationId: orgId,
    })
  })

  it('rejects a valid session id when it belongs to a different customer identity or scope', async () => {
    const otherUserId = 'vvvvvvvv-vvvv-4vvv-8vvv-vvvvvvvvvvvv'
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload({ sub: otherUserId }))
    findActiveSessionForClaims.mockResolvedValueOnce(null)
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
    expect(findActiveSessionForClaims).toHaveBeenCalledWith({
      sessionId,
      userId: otherUserId,
      tenantId,
      organizationId: orgId,
    })
  })

  it('rejects the token once the underlying session row has been revoked', async () => {
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
    findActiveSessionForClaims.mockResolvedValueOnce(null)

    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
  })

  it('rejects tokens that are missing the sid claim so legacy/stolen tokens cannot survive the fix', async () => {
    const payload = buildCustomerPayload()
    delete payload.sid
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, payload)

    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
    expect(findActiveSessionForClaims).not.toHaveBeenCalled()
  })

  it('rejects staff JWTs replayed on the customer portal cookie', async () => {
    // A staff JWT is signed with the staff audience secret and carries aud=staff. Even if an
    // attacker copies it into the `customer_auth_token` cookie, the verifier must refuse it.
    const staffToken = signJwt({
      sub: userId,
      sid: sessionId,
      tenantId,
      orgId,
      email: 'staff@example.test',
      roles: ['admin'],
    })
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(staffToken) },
    })

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
    expect(findActiveSessionForClaims).not.toHaveBeenCalled()
  })

  it('fails closed when session lookup throws (degraded backend)', async () => {
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
    findActiveSessionForClaims.mockRejectedValueOnce(new Error('db unavailable'))

    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
  })

  it('rejects tokens for soft-deleted users', async () => {
    findOneWithDecryption.mockResolvedValueOnce({
      id: userId,
      tenantId,
      organizationId: orgId,
      customerEntityId: null,
      personEntityId: null,
      sessionsRevokedAt: null,
      deletedAt: new Date(),
      isActive: true,
    })
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
  })

  it('rejects tokens for deactivated users', async () => {
    findOneWithDecryption.mockResolvedValueOnce({
      id: userId,
      tenantId,
      organizationId: orgId,
      customerEntityId: null,
      personEntityId: null,
      sessionsRevokedAt: null,
      deletedAt: null,
      isActive: false,
    })
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
  })

  it('resolves features from DB instead of trusting JWT claims', async () => {
    loadAcl.mockResolvedValueOnce({ isPortalAdmin: false, features: ['portal.orders.view'] })
    getEffectiveFeatures.mockResolvedValueOnce(['portal.orders.view'])
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload({
      resolvedFeatures: ['portal.admin.all', 'portal.users.manage'],
    }))
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    const result = await getCustomerAuthFromRequest(req)

    expect(result).not.toBeNull()
    expect(result!.resolvedFeatures).toEqual(['portal.orders.view'])
    expect(result!.resolvedFeatures).not.toContain('portal.admin.all')
    expect(result!.resolvedFeatures).not.toContain('portal.users.manage')
  })

  it('returns concrete effective features and admin status for portal admins', async () => {
    loadAcl.mockResolvedValueOnce({ isPortalAdmin: true, features: ['portal.orders.view'] })
    getEffectiveFeatures.mockResolvedValueOnce(['portal.orders.view'])
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    const result = await getCustomerAuthFromRequest(req)

    expect(result).not.toBeNull()
    expect(result!.resolvedFeatures).toEqual(['portal.orders.view'])
    expect(result!.isPortalAdmin).toBe(true)
  })

  it('re-derives tenantId/customerEntityId/personEntityId from the DB record, not the token (#2244)', async () => {
    const dbCustomerEntityId = 'dbdbdbdb-dbdb-4dbd-8dbd-dbdbdbdbdbdb'
    const dbPersonEntityId = 'ebebebeb-ebeb-4beb-8beb-ebebebebebeb'
    findOneWithDecryption.mockResolvedValueOnce({
      id: userId,
      tenantId,
      organizationId: orgId,
      customerEntityId: dbCustomerEntityId,
      personEntityId: dbPersonEntityId,
      sessionsRevokedAt: null,
      deletedAt: null,
      isActive: true,
    })
    // The token claims a different (stale/forged) company than the one on the DB record.
    const forgedCustomerEntityId = 'fafafafa-fafa-4afa-8afa-fafafafafafa'
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload({
      customerEntityId: forgedCustomerEntityId,
      personEntityId: 'fbfbfbfb-fbfb-4bfb-8bfb-fbfbfbfbfbfb',
    }))
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    const result = await getCustomerAuthFromRequest(req)

    expect(result).not.toBeNull()
    expect(result!.customerEntityId).toBe(dbCustomerEntityId)
    expect(result!.personEntityId).toBe(dbPersonEntityId)
    expect(result!.customerEntityId).not.toBe(forgedCustomerEntityId)
  })

  it.each(['tenantId', 'organizationId'] as const)('rejects a token whose %s no longer matches the persisted record (#2244)', async (field) => {
    findOneWithDecryption.mockResolvedValueOnce({
      id: userId,
      tenantId,
      organizationId: orgId,
      [field]: 'ssssssss-ssss-4sss-8sss-ssssssssssss',
      customerEntityId: null,
      personEntityId: null,
      sessionsRevokedAt: null,
      deletedAt: null,
      isActive: true,
    })
    const token = signAudienceJwt(CUSTOMER_AUDIENCE, buildCustomerPayload())
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
    expect(loadAcl).not.toHaveBeenCalled()
    expect(getEffectiveFeatures).not.toHaveBeenCalled()
  })
})

describe('getCustomerAuthFromRequest — legacy raw-secret tokens', () => {
  const originalGrace = process.env.JWT_LEGACY_GRACE_MINUTES
  const originalCutover = process.env.JWT_LEGACY_CUTOVER_AT
  const rawSecret = process.env.JWT_SECRET || 'test-jwt-secret-for-unit-tests'

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.JWT_LEGACY_GRACE_MINUTES
    process.env.JWT_LEGACY_CUTOVER_AT = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
    containerResolve.mockImplementation((name: string) => {
      if (name === 'customerSessionService') return { findActiveSessionForClaims, hasActiveSessionForUser }
      if (name === 'customerRbacService') return { loadAcl, getEffectiveFeatures }
      if (name === 'em') return mockEm
      return null
    })
    hasActiveSessionForUser.mockResolvedValue(true)
    findOneWithDecryption.mockResolvedValue({
      id: userId,
      tenantId,
      organizationId: orgId,
      customerEntityId: null,
      personEntityId: null,
      sessionsRevokedAt: null,
      deletedAt: null,
      isActive: true,
    })
    loadAcl.mockResolvedValue({ isPortalAdmin: false, features: ['customer_portal.view'] })
    getEffectiveFeatures.mockResolvedValue(['customer_portal.view'])
  })

  afterEach(() => {
    jest.restoreAllMocks()
    if (originalGrace === undefined) delete process.env.JWT_LEGACY_GRACE_MINUTES
    else process.env.JWT_LEGACY_GRACE_MINUTES = originalGrace
    if (originalCutover === undefined) delete process.env.JWT_LEGACY_CUTOVER_AT
    else process.env.JWT_LEGACY_CUTOVER_AT = originalCutover
  })

  function buildLegacyRequest(): Request {
    // Pre-migration shape: signed with the raw JWT_SECRET, no aud/iss, no sid. A long TTL keeps
    // `exp` valid so these tests exercise the grace window rather than ordinary expiry.
    const payload = buildCustomerPayload()
    delete payload.sid
    const token = signJwt(payload, rawSecret, 30 * 24 * 3600)
    return new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })
  }

  it('accepts a sessionless legacy token while it is inside the grace window', async () => {
    process.env.JWT_LEGACY_GRACE_MINUTES = '60'
    const req = buildLegacyRequest()

    const result = await getCustomerAuthFromRequest(req)

    expect(result).toMatchObject({ sub: userId, type: 'customer' })
    // No `sid` to bind to, so the sid-scoped lookup stays unused — but liveness is still proven.
    expect(findActiveSessionForClaims).not.toHaveBeenCalled()
    expect(hasActiveSessionForUser).toHaveBeenCalledWith({
      userId,
      tenantId,
      organizationId: orgId,
    })
  })

  it('rejects a sessionless legacy token once every session of that customer is revoked', async () => {
    // The revocation path the API used to skip entirely: staff/user revokes the customer's
    // sessions without stamping `sessionsRevokedAt` (per-device revoke, portal logout), so
    // `validateUserState` cannot catch it and only the liveness re-check can.
    process.env.JWT_LEGACY_GRACE_MINUTES = '60'
    hasActiveSessionForUser.mockResolvedValue(false)
    const req = buildLegacyRequest()

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
    expect(hasActiveSessionForUser).toHaveBeenCalledWith({
      userId,
      tenantId,
      organizationId: orgId,
    })
  })

  it('fails closed for a sessionless legacy token when the liveness lookup throws', async () => {
    process.env.JWT_LEGACY_GRACE_MINUTES = '60'
    hasActiveSessionForUser.mockRejectedValue(new Error('db unavailable'))
    const req = buildLegacyRequest()

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
  })

  it('scopes the liveness lookup to the token tenant and organization', async () => {
    // A legacy token names its own scope; the lookup must not fall back to a cross-tenant match.
    process.env.JWT_LEGACY_GRACE_MINUTES = '60'
    const otherTenantId = 'ssssssss-ssss-4sss-8sss-ssssssssssss'
    const payload = buildCustomerPayload({ tenantId: otherTenantId })
    delete payload.sid
    const token = signJwt(payload, rawSecret, 30 * 24 * 3600)
    const req = new Request('http://localhost/api/customer/me', {
      headers: { cookie: buildCustomerCookieHeader(token) },
    })

    await getCustomerAuthFromRequest(req)

    expect(hasActiveSessionForUser).toHaveBeenCalledWith({
      userId,
      tenantId: otherTenantId,
      organizationId: orgId,
    })
  })

  it('rejects the same sessionless legacy token once the grace window has passed', async () => {
    process.env.JWT_LEGACY_GRACE_MINUTES = '60'
    const req = buildLegacyRequest()
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60 * 1000)

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
  })

  it('rejects sessionless legacy tokens outright when the grace window is disabled', async () => {
    process.env.JWT_LEGACY_GRACE_MINUTES = '0'
    const req = buildLegacyRequest()

    await expect(getCustomerAuthFromRequest(req)).resolves.toBeNull()
  })
})
