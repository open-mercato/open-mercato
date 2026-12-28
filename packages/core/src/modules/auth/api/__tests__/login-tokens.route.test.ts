/** @jest-environment node */
import { POST as issue } from '@open-mercato/core/modules/auth/api/login-tokens/route'
import { GET as exchangeGet, POST as exchangePost } from '@open-mercato/core/modules/auth/api/login-tokens/exchange/route'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { consumeLoginToken, issueLoginToken, peekLoginToken } from '@open-mercato/core/modules/auth/lib/loginTokens'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const RAW_TOKEN = 'b'.repeat(64)

const mockFindOne = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

const rbacMock = { loadAcl: jest.fn() }
const authServiceMock = {
  createSession: jest.fn(),
  getUserRoles: jest.fn(async () => ['employee']),
  updateLastLoginAt: jest.fn(async () => undefined),
}
const containerMock = {
  resolve: jest.fn((name: string) => {
    if (name === 'rbacService') return rbacMock
    if (name === 'authService') return authServiceMock
    if (name === 'em') return {}
    return null
  }),
}
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => containerMock,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
  isSuperAdminAuth: (auth: Record<string, unknown> | null) => auth?.isSuperAdmin === true,
}))
jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({ signJwt: jest.fn(() => 'jwt-token') }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
}))
jest.mock('@open-mercato/core/modules/auth/lib/tenantEligibility', () => ({
  isStaffTenantActive: jest.fn(async () => true),
}))
jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  assertActorCanAccessUserTarget: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ allowedIds: null })),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, runAfterSuccess: async () => undefined })),
}))
jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/core/modules/auth/lib/loginTokens', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/auth/lib/loginTokens')
  return { ...actual, issueLoginToken: jest.fn(), consumeLoginToken: jest.fn(), peekLoginToken: jest.fn() }
})

const getAuthMock = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const tenantActiveMock = isStaffTenantActive as jest.MockedFunction<typeof isStaffTenantActive>
const issueMock = issueLoginToken as jest.MockedFunction<typeof issueLoginToken>
const consumeMock = consumeLoginToken as jest.MockedFunction<typeof consumeLoginToken>
const peekMock = peekLoginToken as jest.MockedFunction<typeof peekLoginToken>

const ORIGINAL_ENV = { ...process.env }

function issueRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/auth/login-tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const targetUser = { id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, email: 'demo@example.com', isConfirmed: true }

describe('POST /api/auth/login-tokens', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...ORIGINAL_ENV, OM_LOGIN_TOKENS_ENABLED: 'true' }
    mockFindOne.mockResolvedValue(targetUser)
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['auth.login_tokens.issue'] })
    getAuthMock.mockResolvedValue({ sub: 'api_key:1', keyId: 'key-1', isApiKey: true, tenantId: TENANT_ID, orgId: null })
    issueMock.mockImplementation(async (_em, input) => ({
      token: RAW_TOKEN,
      record: {
        id: 'login-token-1',
        expiresAt: new Date('2026-12-21T10:01:00.000Z'),
        sessionExpiresAt: input.sessionExpiresAt,
      },
    }) as never)
  })

  afterAll(() => {
    process.env = { ...ORIGINAL_ENV }
  })

  test('returns 404 while the feature flag is off', async () => {
    process.env.OM_LOGIN_TOKENS_ENABLED = 'false'
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(404)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test('issues a token for an API key in the same tenant', async () => {
    const res = await issue(issueRequest({ userId: USER_ID, embedded: true, redirect: '/backend/customers', sessionTtlSeconds: 900 }))
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body.token).toBe(RAW_TOKEN)
    expect(body.exchangePath).toBe(`/api/auth/login-tokens/exchange?token=${RAW_TOKEN}`)
    expect(issueMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      embedded: true,
      redirectPath: '/backend/customers',
      issuedBy: 'api_key:key-1',
      ttlSeconds: 60,
    }))
  })

  test('returns an exchange path that carries the configured base path', async () => {
    process.env.OM_BASE_PATH = '/app'
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.exchangePath).toBe(`/app/api/auth/login-tokens/exchange?token=${RAW_TOKEN}`)
  })

  test('refuses interactive sessions of non-super-admin users', async () => {
    getAuthMock.mockResolvedValue({ sub: 'admin-user', tenantId: TENANT_ID, orgId: ORG_ID })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test.each([
    [['auth.*']],
    [['*']],
    [[]],
  ])('refuses API keys whose grant is not explicit (%j)', async (features) => {
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: false, features })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test('refuses cross-tenant issuance for non-super-admin API keys', async () => {
    mockFindOne.mockResolvedValue({ ...targetUser, tenantId: OTHER_TENANT_ID })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(404)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test('refuses a tenant hint that does not match the target user', async () => {
    const res = await issue(issueRequest({ userId: USER_ID, tenantId: OTHER_TENANT_ID }))
    expect(res.status).toBe(404)
  })

  test('allows super-admin API keys to issue across tenants', async () => {
    getAuthMock.mockResolvedValue({ sub: 'api_key:2', keyId: 'key-2', isApiKey: true, isSuperAdmin: true, tenantId: TENANT_ID, orgId: null })
    mockFindOne.mockResolvedValue({ ...targetUser, tenantId: OTHER_TENANT_ID })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(201)
  })

  test('refuses super-admin targets', async () => {
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: true })
    const res = await issue(issueRequest({ userId: USER_ID }))
    expect(res.status).toBe(403)
    expect(issueMock).not.toHaveBeenCalled()
  })

  test.each([
    'https://evil.example/backend',
    '//evil.example/backend',
    'backend',
    '/backend//evil.example',
  ])('rejects unsafe redirect %s', async (redirect) => {
    const res = await issue(issueRequest({ userId: USER_ID, redirect }))
    expect(res.status).toBe(422)
  })

  test('rejects unknown fields', async () => {
    const res = await issue(issueRequest({ userId: USER_ID, roles: ['superadmin'] }))
    expect(res.status).toBe(422)
  })
})

describe('login token exchange', () => {
  const sessionRecord = {
    id: 'login-token-1',
    user: { id: USER_ID },
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    embedded: false,
    redirectPath: '/backend/customers',
    sessionExpiresAt: null as Date | null,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...ORIGINAL_ENV, OM_LOGIN_TOKENS_ENABLED: 'true' }
    mockFindOne.mockResolvedValue(targetUser)
    tenantActiveMock.mockResolvedValue(true)
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: false })
    consumeMock.mockResolvedValue({ ...sessionRecord } as never)
    peekMock.mockResolvedValue({ ...sessionRecord } as never)
    getAuthMock.mockResolvedValue(null)
    authServiceMock.createSession.mockResolvedValue({ session: { id: 'session-1' }, token: 'refresh-token' })
  })

  function exchangeUrl(query: string) {
    return new Request(`http://localhost/api/auth/login-tokens/exchange${query}`, { method: 'GET' })
  }

  test('returns 404 while the feature flag is off', async () => {
    process.env.OM_LOGIN_TOKENS_ENABLED = '0'
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(404)
  })

  test('redirects malformed tokens to login without consuming anything', async () => {
    const res = await exchangeGet(exchangeUrl('?token=abc'))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(consumeMock).not.toHaveBeenCalled()
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('redirects used or expired tokens to login', async () => {
    consumeMock.mockResolvedValue(null)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('creates a session and redirects to the stored path', async () => {
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    expect(new URL(res.headers.get('location') ?? '', 'http://localhost').pathname).toBe('/backend/customers')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    const cookies = res.headers.get('set-cookie') ?? ''
    expect(cookies).toContain('auth_token=jwt-token')
    expect(cookies).toContain('session_token=refresh-token')
    expect(cookies).not.toContain('om_embedded=1')
  })

  test('ignores an off-origin redirect override', async () => {
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}&redirect=${encodeURIComponent('https://evil.example/x')}`))
    const location = new URL(res.headers.get('location') ?? '', 'http://localhost')
    expect(location.host).not.toBe('evil.example')
    expect(location.pathname).toBe('/backend/customers')
  })

  test('bounds the session lifetime and sets the embedded cookie when requested', async () => {
    const bound = new Date(Date.now() + 10 * 60 * 1000)
    consumeMock.mockResolvedValue({ ...sessionRecord, embedded: true, sessionExpiresAt: bound } as never)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(authServiceMock.createSession).toHaveBeenCalledWith(targetUser, bound)
    const cookies = res.headers.get('set-cookie') ?? ''
    expect(cookies).toContain('om_embedded=1')
    expect(cookies).toMatch(/auth_token=jwt-token;[^;]*;[^;]*;\s*Max-Age=(59\d|600);/)
  })

  test('refuses super-admin users at exchange time', async () => {
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: true })
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('refuses deactivated users', async () => {
    mockFindOne.mockResolvedValue({ ...targetUser, isConfirmed: false })
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('refuses inactive tenants at exchange time', async () => {
    tenantActiveMock.mockResolvedValue(false)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('honors OM_SESSION_COOKIE_PREFIX when setting session cookies', async () => {
    process.env.OM_SESSION_COOKIE_PREFIX = '__Host-'
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    const setCookies = res.headers.getSetCookie()
    const authCookie = setCookies.find((entry) => entry.startsWith('__Host-auth_token=jwt-token;'))
    const sessionCookie = setCookies.find((entry) => entry.startsWith('__Host-session_token=refresh-token;'))
    expect(authCookie).toBeDefined()
    expect(sessionCookie).toBeDefined()
    expect(authCookie).toMatch(/;\s*Path=\//i)
    expect(authCookie).toMatch(/;\s*Secure/i)
    expect(sessionCookie).toMatch(/;\s*Secure/i)
  })

  test('rejects oversized POST bodies without consuming the token', async () => {
    const res = await exchangePost(new Request('http://localhost/api/auth/login-tokens/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${RAW_TOKEN}&pad=${'x'.repeat(20_000)}`,
    }))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toContain('/login')
    expect(consumeMock).not.toHaveBeenCalled()
  })

  test('accepts a form post so the token stays out of the URL', async () => {
    const res = await exchangePost(new Request('http://localhost/api/auth/login-tokens/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: RAW_TOKEN }).toString(),
    }))
    expect(res.status).toBe(303)
    expect(consumeMock).toHaveBeenCalledWith(expect.anything(), RAW_TOKEN, expect.any(Date))
  })

  function formPost(fields: Record<string, string>, headers: Record<string, string> = {}) {
    return new Request('http://localhost/api/auth/login-tokens/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(fields).toString(),
    })
  }

  function switchFragment(res: Response): URLSearchParams {
    const location = new URL(res.headers.get('location') ?? '', 'http://localhost')
    expect(location.pathname).toBe('/login/switch-account')
    expect(location.search).toBe('')
    return new URLSearchParams(location.hash.slice(1))
  }

  test('asks for confirmation instead of replacing a different user session', async () => {
    getAuthMock.mockResolvedValue({ sub: 'someone-else', tenantId: TENANT_ID, orgId: ORG_ID } as never)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(res.status).toBe(303)
    const fragment = switchFragment(res)
    expect(fragment.get('token')).toBe(RAW_TOKEN)
    expect(fragment.get('confirm')).toBe('1')
    expect(consumeMock).not.toHaveBeenCalled()
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('signs in directly when the current session already belongs to the token user', async () => {
    getAuthMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID } as never)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(consumeMock).toHaveBeenCalled()
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=jwt-token')
  })

  test('rejects an unusable token before asking to switch', async () => {
    getAuthMock.mockResolvedValue({ sub: 'someone-else', tenantId: TENANT_ID, orgId: ORG_ID } as never)
    peekMock.mockResolvedValue(null)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}`))
    expect(new URL(res.headers.get('location') ?? '', 'http://localhost').pathname).toBe('/login')
    expect(consumeMock).not.toHaveBeenCalled()
  })

  test('switches accounts after a same-origin confirmation post', async () => {
    getAuthMock.mockResolvedValue({ sub: 'someone-else', tenantId: TENANT_ID, orgId: ORG_ID } as never)
    const res = await exchangePost(formPost(
      { token: RAW_TOKEN, confirmSwitch: '1' },
      { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' },
    ))
    expect(consumeMock).toHaveBeenCalled()
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=jwt-token')
  })

  test('ignores confirmSwitch on a GET', async () => {
    getAuthMock.mockResolvedValue({ sub: 'someone-else', tenantId: TENANT_ID, orgId: ORG_ID } as never)
    const res = await exchangeGet(exchangeUrl(`?token=${RAW_TOKEN}&confirmSwitch=1`))
    expect(switchFragment(res).get('confirm')).toBe('1')
    expect(consumeMock).not.toHaveBeenCalled()
  })

  test('relays a cross-site post through the switch page without consuming the token', async () => {
    const res = await exchangePost(formPost(
      { token: RAW_TOKEN, confirmSwitch: '1', redirect: '/backend/calendar' },
      { origin: 'https://shell.example', 'sec-fetch-site': 'cross-site' },
    ))
    expect(res.status).toBe(303)
    const fragment = switchFragment(res)
    expect(fragment.get('token')).toBe(RAW_TOKEN)
    expect(fragment.get('redirect')).toBe('/backend/calendar')
    expect(fragment.get('confirm')).toBeNull()
    expect(consumeMock).not.toHaveBeenCalled()
    expect(getAuthMock).not.toHaveBeenCalled()
    expect(res.headers.get('set-cookie')).toBeNull()
  })
})
