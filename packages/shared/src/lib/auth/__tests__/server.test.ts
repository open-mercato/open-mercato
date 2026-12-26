import { AsyncLocalStorage } from 'node:async_hooks'
import { registerDatabaseRuntimeAdapter, type DatabaseExecutionContext } from '../../db/runtime'

const cookieStore = { get: jest.fn() }
const cookiesMock = jest.fn(async () => cookieStore)
const headersMock = jest.fn(async () => new Headers())
const verifyJwt = jest.fn()
const createRequestContainer = jest.fn()
const resolveCanonicalStaffAuthContext = jest.fn()
const findApiKeyBySecret = jest.fn()

jest.mock('next/headers', () => ({
  cookies: () => cookiesMock(),
  headers: () => headersMock(),
}))

jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/auth/jwt'),
  verifyJwt: (...args: unknown[]) => verifyJwt(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/sessionIntegrity', () => ({
  resolveCanonicalStaffAuthContext: (...args: unknown[]) => resolveCanonicalStaffAuthContext(...args),
}))

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  findApiKeyBySecret: (...args: unknown[]) => findApiKeyBySecret(...args),
}))

const em = { id: 'em' }
const authService = { isSessionEligible: jest.fn() }

describe('database identity before canonical authentication', () => {
  const storage = new AsyncLocalStorage<DatabaseExecutionContext>()
  const runtimeKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
  const globals = globalThis as Record<symbol, unknown>
  const actorTenant = '22222222-2222-4222-8222-222222222222'
  const selectedTenant = '44444444-4444-4444-8444-444444444444'

  beforeEach(() => {
    jest.clearAllMocks()
    delete globals[runtimeKey]
    registerDatabaseRuntimeAdapter({
      id: 'auth-test', version: '1', configurationKey: 'auth-test',
      configurePool: () => { throw new Error('[internal] No database pool in this test') },
      run: (context, callback) => storage.run(context, callback),
    })
  })

  afterEach(() => { delete globals[runtimeKey] })

  it('creates the canonical-auth container under the signed actor identity before selected-tenant cookies apply', async () => {
    const { getAuthFromRequest } = await import('../server')
    const auth = { sub: '11111111-1111-4111-8111-111111111111', tenantId: actorTenant, orgId: null, isSuperAdmin: true }
    verifyJwt.mockReturnValue(auth)
    createRequestContainer.mockImplementation(async () => {
      expect(storage.getStore()).toMatchObject({ kind: 'identity', tenantId: actorTenant, source: 'identity' })
      return { resolve: () => em }
    })
    resolveCanonicalStaffAuthContext.mockImplementation(async () => {
      expect(storage.getStore()?.tenantId).toBe(actorTenant)
      return auth
    })
    const request = new Request('https://example.test/api/test', {
      headers: { cookie: `auth_token=verified; om_selected_tenant=${selectedTenant}`, 'x-tenant-id': selectedTenant },
    })
    expect(await getAuthFromRequest(request)).toMatchObject({ tenantId: selectedTenant, actorTenantId: actorTenant })
    expect(storage.getStore()).toBeUndefined()
  })

  it('uses an unscoped identity bootstrap for API-key discovery and never trusts a tenant header', async () => {
    const { getAuthFromRequest } = await import('../server')
    createRequestContainer.mockImplementation(async () => {
      expect(storage.getStore()).toMatchObject({ kind: 'identity', tenantId: null, operation: 'api-key-authentication' })
      return { resolve: () => em }
    })
    findApiKeyBySecret.mockImplementation(async () => {
      expect(storage.getStore()?.tenantId).toBeNull()
      return null
    })
    const request = new Request('https://example.test/api/test', { headers: { 'x-api-key': 'unknown-scoped-fixture', 'x-tenant-id': selectedTenant } })
    expect(await getAuthFromRequest(request)).toBeNull()
    expect(findApiKeyBySecret).toHaveBeenCalled()
  })
})

describe('auth server integrity checks', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    cookieStore.get.mockReset()
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'authService') return authService
        return null
      },
    })
  })

  it('returns cookie auth only when the persisted auth context is still valid', async () => {
    const { getAuthFromCookies } = await import('@open-mercato/shared/lib/auth/server')
    const auth = {
      sub: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
      roles: [],
    }

    cookieStore.get.mockImplementation((name: string) => {
      if (name === 'auth_token') return { value: 'jwt-token' }
      return undefined
    })
    verifyJwt.mockReturnValue(auth)
    resolveCanonicalStaffAuthContext.mockResolvedValue(auth)

    await expect(getAuthFromCookies()).resolves.toEqual(auth)
    expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledWith(em, auth, expect.any(Function), 'jwt-token')
    const resolveAuthService = resolveCanonicalStaffAuthContext.mock.calls[0][2]
    expect(resolveAuthService()).toBe(authService)
    expect(createRequestContainer).toHaveBeenCalledTimes(1)
  })

  it('rejects stale request auth contexts before API handlers see them', async () => {
    const { getAuthFromRequest, resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    const auth = {
      sub: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
      roles: [],
    }

    verifyJwt.mockReturnValue(auth)
    resolveCanonicalStaffAuthContext.mockResolvedValue(null)

    const request = new Request('https://example.test/api/test', {
      headers: {
        cookie: 'auth_token=jwt-token',
      },
    })

    await expect(getAuthFromRequest(request)).resolves.toBeNull()
    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: null, status: 'invalid' })
    expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledWith(em, auth, expect.any(Function), 'jwt-token')
  })

  it('reports a transient DB failure as "error", never "invalid" (issue #4176 — no mass logout)', async () => {
    const { resolveAuthFromRequestDetailed, resolveAuthFromCookiesDetailed } = await import('@open-mercato/shared/lib/auth/server')
    const auth = {
      sub: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
      roles: [],
    }

    verifyJwt.mockReturnValue(auth)
    // A DB blip / pool exhaustion / timeout throws from the canonical lookup.
    resolveCanonicalStaffAuthContext.mockRejectedValue(new Error('connection pool exhausted'))

    const request = new Request('https://example.test/api/test', {
      headers: { cookie: 'auth_token=jwt-token' },
    })

    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: null, status: 'error' })

    cookieStore.get.mockImplementation((name: string) => {
      if (name === 'auth_token') return { value: 'jwt-token' }
      return undefined
    })
    await expect(resolveAuthFromCookiesDetailed()).resolves.toEqual({ auth: null, status: 'error' })
  })

  it('still reports a genuinely bad token as "invalid" when it throws during verify', async () => {
    const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    verifyJwt.mockImplementation(() => {
      throw new Error('malformed token')
    })

    const request = new Request('https://example.test/api/test', {
      headers: { cookie: 'auth_token=jwt-token' },
    })

    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: null, status: 'invalid' })
  })

  it('treats a malformed %-escape auth_token as an invalid token instead of 500ing (issue #7382)', async () => {
    const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    verifyJwt.mockImplementation(() => {
      throw new Error('malformed token')
    })

    const request = new Request('https://example.test/api/test', {
      headers: { cookie: 'auth_token=%zz' },
    })

    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: null, status: 'invalid' })
    expect(verifyJwt).toHaveBeenCalledWith('%zz')
  })

  it('replaces stale JWT roles with canonical roles from the database', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const jwtAuth = {
      sub: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
      roles: ['employee'],
    }
    const canonicalAuth = {
      ...jwtAuth,
      roles: ['admin'],
    }

    verifyJwt.mockReturnValue(jwtAuth)
    resolveCanonicalStaffAuthContext.mockResolvedValue(canonicalAuth)

    const request = new Request('https://example.test/api/test', {
      headers: {
        cookie: 'auth_token=jwt-token',
      },
    })

    await expect(getAuthFromRequest(request)).resolves.toEqual(canonicalAuth)
  })

  it('validates api key context before accepting api token auth', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    verifyJwt.mockImplementation(() => {
      throw new Error('no jwt')
    })
    findApiKeyBySecret.mockResolvedValue(null)

    const request = new Request('https://example.test/api/test', {
      headers: {
        'x-api-key': 'secret-key',
      },
    })

    await expect(getAuthFromRequest(request)).resolves.toBeNull()
  })

  describe('mfa-pending staff tokens', () => {
    const pendingAuth = {
      sub: '11111111-1111-4111-8111-111111111111',
      sid: '44444444-4444-4444-8444-444444444444',
      tenantId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
      roles: ['admin'],
      mfa_pending: true,
      mfa_verified: false,
    }

    function mfaPendingRequest(path: string, method: string): Request {
      return new Request(`https://example.test${path}`, {
        method,
        headers: { authorization: `Bearer pending-token` },
      })
    }

    beforeEach(async () => {
      // The registry ships empty; completion routes are registered by their owning module
      // (enterprise security). Register equivalent fixtures to exercise resolver mechanics.
      const { registerMfaPendingAccessRoutes } = await import('../mfaPendingAccess')
      registerMfaPendingAccessRoutes([
        { path: '/api/security/mfa/prepare', methods: ['POST'] },
        { path: '/api/security/mfa/verify', methods: ['POST'] },
        { path: '/api/security/mfa/recovery', methods: ['POST'] },
      ])
      verifyJwt.mockReturnValue(pendingAuth)
      resolveCanonicalStaffAuthContext.mockResolvedValue({ ...pendingAuth })
    })

    it('rejects a pending token on a general staff API before roles are restored', async () => {
      const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')

      await expect(resolveAuthFromRequestDetailed(mfaPendingRequest('/api/customers/people', 'GET')))
        .resolves.toEqual({ auth: null, status: 'invalid' })
      expect(resolveCanonicalStaffAuthContext).not.toHaveBeenCalled()
    })

    it('still resolves a pending token on the registered MFA completion routes (POST)', async () => {
      const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')

      for (const path of ['/api/security/mfa/prepare', '/api/security/mfa/verify', '/api/security/mfa/recovery']) {
        resolveCanonicalStaffAuthContext.mockClear()
        const resolution = await resolveAuthFromRequestDetailed(mfaPendingRequest(path, 'POST'))
        expect(resolution.status).toBe('authenticated')
        expect(resolution.auth).toEqual({ ...pendingAuth })
        expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledWith(em, pendingAuth, expect.any(Function), 'pending-token')
      }
    })

    it('rejects a pending token with a non-completion method on a completion route', async () => {
      const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')

      await expect(resolveAuthFromRequestDetailed(mfaPendingRequest('/api/security/mfa/verify', 'GET')))
        .resolves.toEqual({ auth: null, status: 'invalid' })
      expect(resolveCanonicalStaffAuthContext).not.toHaveBeenCalled()
    })

    it('resolves the verified replacement token like a normal login', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const verifiedAuth = { ...pendingAuth, mfa_pending: false, mfa_verified: true }
      verifyJwt.mockReturnValue(verifiedAuth)
      resolveCanonicalStaffAuthContext.mockResolvedValue({ ...verifiedAuth, roles: ['employee'] })

      const request = new Request('https://example.test/api/customers/people', {
        headers: { authorization: 'Bearer verified-token' },
      })

      await expect(getAuthFromRequest(request)).resolves.toEqual({ ...verifiedAuth, roles: ['employee'] })
      expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledWith(em, verifiedAuth, expect.any(Function), 'verified-token')
    })

    it('leaves tokens without MFA claims untouched', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const plainAuth = {
        sub: '11111111-1111-4111-8111-111111111111',
        tenantId: '22222222-2222-4222-8222-222222222222',
        orgId: '33333333-3333-4333-8333-333333333333',
        roles: [],
      }
      verifyJwt.mockReturnValue(plainAuth)
      resolveCanonicalStaffAuthContext.mockResolvedValue(plainAuth)

      const request = new Request('https://example.test/api/test', {
        headers: { cookie: 'auth_token=jwt-token' },
      })

      await expect(getAuthFromRequest(request)).resolves.toEqual(plainAuth)
    })

    it('rejects a pending token from cookie-based page resolution unconditionally', async () => {
      const { getAuthFromCookies, resolveAuthFromCookiesDetailed } = await import('@open-mercato/shared/lib/auth/server')
      cookieStore.get.mockImplementation((name: string) => {
        if (name === 'auth_token') return { value: 'pending-jwt-token' }
        return undefined
      })

      await expect(getAuthFromCookies()).resolves.toBeNull()
      await expect(resolveAuthFromCookiesDetailed()).resolves.toEqual({ auth: null, status: 'invalid' })
      expect(resolveCanonicalStaffAuthContext).not.toHaveBeenCalled()
    })
  })
  it('reports a transient DB failure on the api-key path as "error" (retryable 503)', async () => {
    const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    // Distinct secret so the shared api-key auth cache does not serve a prior miss.
    findApiKeyBySecret.mockRejectedValue(Object.assign(new Error('sorry, too many clients already'), { code: '53300' }))

    const request = new Request('https://example.test/api/test', {
      headers: { 'x-api-key': 'transient-key' },
    })

    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: null, status: 'error' })
  })

  it('reports an unavailable encryption key on the api-key path as "error", never an auth miss', async () => {
    const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    const { EncryptionUnavailableError } = await import('@open-mercato/shared/lib/encryption/encryptionUnavailableError')
    findApiKeyBySecret.mockRejectedValue(new EncryptionUnavailableError())

    const request = new Request('https://example.test/api/test', {
      headers: { 'x-api-key': 'encryption-unavailable-key' },
    })

    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: null, status: 'error' })
  })

  it('reports a KMS driver that cannot be reached on the api-key path as "error"', async () => {
    const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    const { KmsDriverError } = await import('@open-mercato/shared/lib/encryption/kms-driver')
    createRequestContainer.mockRejectedValueOnce(new KmsDriverError('unavailable', '[internal] readiness check failed'))

    const request = new Request('https://example.test/api/test', {
      headers: { 'x-api-key': 'driver-unavailable-key' },
    })

    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: null, status: 'error' })
  })

  it('keeps a non-transient api-key failure as "missing" (unchanged 401 behavior)', async () => {
    const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    findApiKeyBySecret.mockRejectedValue(new Error('unexpected non-db failure'))

    const request = new Request('https://example.test/api/test', {
      headers: { 'x-api-key': 'non-transient-key' },
    })

    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: null, status: 'missing' })
  })
})

describe('super-admin tenant cookie override', () => {
  const ACTOR_TENANT = '22222222-2222-4222-8222-222222222222'
  const OTHER_TENANT = '44444444-4444-4444-8444-444444444444'

  const superAdminAuth = {
    sub: '11111111-1111-4111-8111-111111111111',
    tenantId: ACTOR_TENANT,
    orgId: '33333333-3333-4333-8333-333333333333',
    roles: ['superadmin'],
    isSuperAdmin: true,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    cookieStore.get.mockReset()
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => (name === 'em' ? em : null),
    })
    verifyJwt.mockReturnValue(superAdminAuth)
    resolveCanonicalStaffAuthContext.mockResolvedValue(superAdminAuth)
  })

  async function authFor(cookie: string) {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    return getAuthFromRequest(new Request('https://example.test/api/test', { headers: { cookie } }))
  }

  it.each([
    ['blank', 'om_selected_tenant='],
    ['whitespace-only', 'om_selected_tenant=%20%20'],
  ])('treats a %s tenant cookie as no selection and keeps the tenant from the token', async (_label, tenantCookie) => {
    const auth = await authFor(`auth_token=jwt-token; ${tenantCookie}`)

    expect(auth?.tenantId).toBe(ACTOR_TENANT)
    expect(auth).not.toHaveProperty('actorTenantId')
  })

  it('still applies a concrete tenant selection and preserves the actor tenant', async () => {
    const auth = await authFor(`auth_token=jwt-token; om_selected_tenant=${OTHER_TENANT}`)

    expect(auth?.tenantId).toBe(OTHER_TENANT)
    expect((auth as { actorTenantId?: string | null }).actorTenantId).toBe(ACTOR_TENANT)
  })

  it('leaves the organization override working when the tenant cookie is blank', async () => {
    const auth = await authFor('auth_token=jwt-token; om_selected_tenant=; om_selected_org=__all__')

    expect(auth?.tenantId).toBe(ACTOR_TENANT)
    expect(auth?.orgId).toBeNull()
    expect((auth as { actorOrgId?: string | null }).actorOrgId).toBe(superAdminAuth.orgId)
  })

  // The ORGANIZATION cookie reads the opposite way round from the tenant one above, and
  // deliberately so: a blank value is an APPLIED override meaning "all organizations",
  // where a missing cookie is no override at all. Nothing writes a blank organization
  // cookie today — the switcher writes the `__all__` sentinel — so this pins a
  // difference that is currently only reachable by hand, and it is the difference
  // `readScopeCookieRaw` exists to preserve. Collapsing absent and blank inside the
  // reader silently turns the first case into the second.
  it('treats a blank organization cookie as an applied all-organizations override', async () => {
    const auth = await authFor('auth_token=jwt-token; om_selected_org=')

    expect(auth?.orgId).toBeNull()
    expect((auth as { actorOrgId?: string | null }).actorOrgId).toBe(superAdminAuth.orgId)
  })

  it('treats a missing organization cookie as no override at all', async () => {
    const auth = await authFor('auth_token=jwt-token')

    expect(auth?.orgId).toBe(superAdminAuth.orgId)
    expect(auth).not.toHaveProperty('actorOrgId')
  })

  it('leaves a non-super-admin session untouched by a blank tenant cookie', async () => {
    const staffAuth = { ...superAdminAuth, roles: ['employee'], isSuperAdmin: false }
    verifyJwt.mockReturnValue(staffAuth)
    resolveCanonicalStaffAuthContext.mockResolvedValue(staffAuth)

    await expect(authFor('auth_token=jwt-token; om_selected_tenant=')).resolves.toEqual(staffAuth)
  })
})

describe('dispatcher auth reuse (#2958)', () => {
  const staffAuth = {
    sub: '11111111-1111-4111-8111-111111111111',
    tenantId: '22222222-2222-4222-8222-222222222222',
    orgId: '33333333-3333-4333-8333-333333333333',
    roles: ['admin'],
  }
  const originalFlag = process.env.OM_DISPATCHER_TRUSTED_AUTH

  function staffRequest(): Request {
    return new Request('https://example.test/api/customers/companies', {
      headers: { authorization: 'Bearer jwt-token' },
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_DISPATCHER_TRUSTED_AUTH
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => (name === 'em' ? em : null),
    })
    verifyJwt.mockReturnValue(staffAuth)
    resolveCanonicalStaffAuthContext.mockResolvedValue(staffAuth)
  })

  afterAll(() => {
    if (originalFlag === undefined) delete process.env.OM_DISPATCHER_TRUSTED_AUTH
    else process.env.OM_DISPATCHER_TRUSTED_AUTH = originalFlag
  })

  it('lets a handler reuse the dispatcher resolution without another container or session lookup', async () => {
    const { resolveAuthFromRequestDetailed, shareDispatcherAuthResolution, getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const request = staffRequest()

    const resolution = await resolveAuthFromRequestDetailed(request)
    expect(resolution.status).toBe('authenticated')
    expect(createRequestContainer).toHaveBeenCalledTimes(1)
    expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledTimes(1)

    expect(shareDispatcherAuthResolution(request, resolution)).toBe(true)
    await expect(getAuthFromRequest(request)).resolves.toBe(resolution.auth)
    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual(resolution)

    expect(createRequestContainer).toHaveBeenCalledTimes(1)
    expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledTimes(1)
    expect(verifyJwt).toHaveBeenCalledTimes(1)
  })

  it.each(['missing', 'invalid', 'error'] as const)('does not share a %s resolution, so the handler re-resolves', async (status) => {
    const { resolveAuthFromRequestDetailed, shareDispatcherAuthResolution } = await import('@open-mercato/shared/lib/auth/server')
    const request = staffRequest()

    expect(shareDispatcherAuthResolution(request, { auth: null, status })).toBe(false)
    await expect(resolveAuthFromRequestDetailed(request)).resolves.toEqual({ auth: staffAuth, status: 'authenticated' })
    expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledTimes(1)
  })

  it.each(['off', 'false', '0'])('re-resolves per call when OM_DISPATCHER_TRUSTED_AUTH=%s', async (flag) => {
    process.env.OM_DISPATCHER_TRUSTED_AUTH = flag
    const { resolveAuthFromRequestDetailed, shareDispatcherAuthResolution, getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const request = staffRequest()

    const resolution = await resolveAuthFromRequestDetailed(request)
    expect(shareDispatcherAuthResolution(request, resolution)).toBe(false)
    await getAuthFromRequest(request)

    expect(createRequestContainer).toHaveBeenCalledTimes(2)
    expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledTimes(2)
  })

  it('keeps an envelope another trusted producer already attached', async () => {
    const { attachTrustedAuthContext, shareDispatcherAuthResolution, getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const request = staffRequest()
    const producerAuth = { ...staffAuth, orgId: '55555555-5555-4555-8555-555555555555' }
    attachTrustedAuthContext(request, { auth: producerAuth, status: 'authenticated' })

    expect(shareDispatcherAuthResolution(request, { auth: staffAuth, status: 'authenticated' })).toBe(false)
    await expect(getAuthFromRequest(request)).resolves.toBe(producerAuth)
  })

  it('does not leak the shared resolution to a different request object', async () => {
    const { shareDispatcherAuthResolution, resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    const dispatched = staffRequest()
    const otherAuth = { ...staffAuth, sub: '66666666-6666-4666-8666-666666666666' }

    shareDispatcherAuthResolution(dispatched, { auth: otherAuth, status: 'authenticated' })
    await expect(resolveAuthFromRequestDetailed(staffRequest())).resolves.toEqual({ auth: staffAuth, status: 'authenticated' })
    expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledTimes(1)
  })
})

describe('cookie auth container injection', () => {
  const injectedEm = { id: 'injected-em' }
  const injectedAuthService = { isSessionEligible: jest.fn() }
  const injectedContainer = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return injectedEm
      if (name === 'authService') return injectedAuthService
      return null
    }),
  } as any

  beforeEach(() => {
    jest.clearAllMocks()
    cookieStore.get.mockReset()
  })

  it('reuses an injected container without calling createRequestContainer and applies superadmin scope overrides', async () => {
    const { getAuthFromCookies } = await import('@open-mercato/shared/lib/auth/server')
    const baseAuth = {
      sub: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
      isSuperAdmin: true,
      roles: ['superadmin'],
    }
    const overrideTenant = '44444444-4444-4444-8444-444444444444'
    const overrideOrg = '55555555-5555-4555-8555-555555555555'

    cookieStore.get.mockImplementation((name: string) => {
      if (name === 'auth_token') return { value: 'jwt-token' }
      if (name === 'om_selected_tenant') return { value: overrideTenant }
      if (name === 'om_selected_org') return { value: overrideOrg }
      return undefined
    })
    verifyJwt.mockReturnValue(baseAuth)
    resolveCanonicalStaffAuthContext.mockResolvedValue(baseAuth)

    const resolved = await getAuthFromCookies(injectedContainer)
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(resolveCanonicalStaffAuthContext).toHaveBeenCalledWith(injectedEm, baseAuth, expect.any(Function), 'jwt-token')
    expect(resolved).toMatchObject({
      tenantId: overrideTenant,
      orgId: overrideOrg,
      actorTenantId: baseAuth.tenantId,
      actorOrgId: baseAuth.orgId,
    })
  })

  it('preserves MFA-pending rejection, canonical invalidation, and transient error mapping with an injected container', async () => {
    const { resolveAuthFromCookiesDetailed } = await import('@open-mercato/shared/lib/auth/server')
    cookieStore.get.mockImplementation((name: string) => (name === 'auth_token' ? { value: 'jwt-token' } : undefined))

    // MFA-pending token rejected before canonical lookup
    verifyJwt.mockReturnValue({ sub: 'u1', tenantId: 't1', orgId: 'o1', mfa_pending: true })
    await expect(resolveAuthFromCookiesDetailed(injectedContainer)).resolves.toEqual({ auth: null, status: 'invalid' })
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(resolveCanonicalStaffAuthContext).not.toHaveBeenCalled()

    // Canonical invalidation
    verifyJwt.mockReturnValue({ sub: 'u1', tenantId: 't1', orgId: 'o1' })
    resolveCanonicalStaffAuthContext.mockResolvedValueOnce(null)
    await expect(resolveAuthFromCookiesDetailed(injectedContainer)).resolves.toEqual({ auth: null, status: 'invalid' })
    expect(createRequestContainer).not.toHaveBeenCalled()

    // Transient failure → error (never invalid)
    resolveCanonicalStaffAuthContext.mockRejectedValueOnce(new Error('db pool exhausted'))
    await expect(resolveAuthFromCookiesDetailed(injectedContainer)).resolves.toEqual({ auth: null, status: 'error' })
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it('rejects duplicate auth_token cookies in Cookie headers and cookie stores', async () => {
    const { resolveAuthFromRequestDetailed, resolveAuthFromCookiesDetailed } = await import('@open-mercato/shared/lib/auth/server')

    const dupRequest = new Request('https://app.example.test/api/test', {
      headers: { cookie: 'auth_token=attacker-jwt; auth_token=victim-jwt' },
    })
    await expect(resolveAuthFromRequestDetailed(dupRequest)).resolves.toEqual({ auth: null, status: 'invalid' })
    expect(verifyJwt).not.toHaveBeenCalled()

    const originalGetAll = (cookieStore as { getAll?: jest.Mock }).getAll
    ;(cookieStore as { getAll?: jest.Mock }).getAll = jest.fn((name?: string) =>
      name === 'auth_token'
        ? [
            { name: 'auth_token', value: 'attacker-jwt' },
            { name: 'auth_token', value: 'victim-jwt' },
          ]
        : [],
    )
    try {
      await expect(resolveAuthFromCookiesDetailed(injectedContainer)).resolves.toEqual({ auth: null, status: 'invalid' })
      expect(verifyJwt).not.toHaveBeenCalled()
    } finally {
      if (originalGetAll) {
        ;(cookieStore as { getAll?: jest.Mock }).getAll = originalGetAll
      } else {
        delete (cookieStore as { getAll?: jest.Mock }).getAll
      }
    }
  })

  it('reads __Host-auth_token and ignores unprefixed auth_token when OM_SESSION_COOKIE_PREFIX=__Host-', async () => {
    const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
    const prev = process.env.OM_SESSION_COOKIE_PREFIX
    process.env.OM_SESSION_COOKIE_PREFIX = '__Host-'
    const baseAuth = {
      sub: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
      roles: ['admin'],
    }
    try {
      const plainOnlyReq = new Request('https://app.example.test/api/test', {
        headers: { cookie: 'auth_token=tossed-jwt' },
      })
      await expect(resolveAuthFromRequestDetailed(plainOnlyReq)).resolves.toEqual({ auth: null, status: 'missing' })

      verifyJwt.mockReturnValueOnce(baseAuth)
      resolveCanonicalStaffAuthContext.mockResolvedValueOnce(baseAuth)
      const prefixedReq = new Request('https://app.example.test/api/test', {
        headers: { cookie: 'auth_token=tossed-jwt; __Host-auth_token=legit-jwt' },
      })
      await expect(resolveAuthFromRequestDetailed(prefixedReq)).resolves.toEqual({
        auth: baseAuth,
        status: 'authenticated',
      })
      expect(verifyJwt).toHaveBeenCalledWith('legit-jwt')
    } finally {
      if (prev === undefined) delete process.env.OM_SESSION_COOKIE_PREFIX
      else process.env.OM_SESSION_COOKIE_PREFIX = prev
    }
  })
})


describe('raw duplicate cookies before Next cookie parsing', () => {
  it('rejects duplicate staff cookies even when the real Next parser deduplicates them', async () => {
    const { RequestCookies } = await import('next/dist/compiled/@edge-runtime/cookies')
    const { resolveAuthFromCookiesDetailed } = await import('../server')
    const rawHeaders = new Headers({ cookie: 'auth_token=first; auth_token=last' })
    const parsedCookies = new RequestCookies(rawHeaders)
    expect(parsedCookies.getAll('auth_token')).toHaveLength(1)
    cookiesMock.mockResolvedValueOnce(parsedCookies as unknown as typeof cookieStore)
    headersMock.mockResolvedValueOnce(rawHeaders)
    verifyJwt.mockClear()
    await expect(resolveAuthFromCookiesDetailed()).resolves.toEqual({ auth: null, status: 'invalid' })
    expect(verifyJwt).not.toHaveBeenCalled()
  })
})
