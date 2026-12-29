/** @jest-environment node */
import { randomUUID } from 'crypto'
import { GET } from '@open-mercato/core/modules/auth/api/autologin'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { AuthSessionRejectedError } from '@open-mercato/core/modules/auth/lib/sessionEligibility'
import { PasswordHasherBusyError } from '@open-mercato/shared/lib/auth/passwordHasher'

const tenantId = randomUUID()
const orgId = randomUUID()
const mockTenantLookup = jest.fn(async () => ({ id: tenantId }))
const mockTenantBulkLookup = jest.fn(
  async (_em: unknown, _entity: unknown, where?: { id?: { $in?: string[] } }) => (
    (where?.id?.$in ?? []).map((id) => ({ id }))
  ),
)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockTenantLookup(...args as []),
  findWithDecryption: (...args: unknown[]) => mockTenantBulkLookup(...args as [unknown, unknown, { id?: { $in?: string[] } }?]),
}))

const authServiceMock = {
  findUsersByEmail: jest.fn(async (email: string) => ([{ id: 1, email, passwordHash: 'hash', tenantId, organizationId: orgId }])),
  findUserByEmailAndTenant: jest.fn(async (email: string) => ({ id: 1, email, passwordHash: 'hash', tenantId, organizationId: orgId })),
  verifyPassword: jest.fn(async () => true),
  getUserRoles: jest.fn(async () => ['admin']),
  updateLastLoginAt: jest.fn(async () => undefined),
  createSession: jest.fn(async () => ({ session: { id: 'session-1' }, token: 'session-token' })),
}

const containerMock = {
  resolve: jest.fn((name: string) => {
    if (name === 'authService') return authServiceMock
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => containerMock,
}))

jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({ signJwt: () => 'jwt-token' }))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => null),
}))

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))

const getAuthFromRequestMock = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>

function autologinRequest(path = '/api/auth/autologin') {
  return new Request(`http://localhost${path}`, { method: 'GET' })
}

const ORIGINAL_ENV = { ...process.env }

function setAutoLoginEnv(env: Record<string, string | undefined>) {
  delete process.env.OM_AUTOLOGIN_EMAIL
  delete process.env.OM_AUTOLOGIN_PASSWORD
  delete process.env.OM_AUTOLOGIN_TENANT
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    process.env[key] = value
  }
}

describe('GET /api/auth/autologin', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockTenantLookup.mockResolvedValue({ id: tenantId })
    mockTenantBulkLookup.mockImplementation(
      async (_em: unknown, _entity: unknown, where?: { id?: { $in?: string[] } }) => (
        (where?.id?.$in ?? []).map((id) => ({ id }))
      ),
    )
    getAuthFromRequestMock.mockResolvedValue(null)
    setAutoLoginEnv({})
  })

  afterAll(() => {
    process.env = { ...ORIGINAL_ENV }
  })

  test('falls back to login without credentials when session eligibility is revoked after verification', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })
    authServiceMock.createSession.mockRejectedValueOnce(new AuthSessionRejectedError())

    const response = await GET(autologinRequest())

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toContain('/login')
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  test('falls back to manual login when the tenant is unavailable', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })
    mockTenantLookup.mockResolvedValueOnce(null as never)
    const response = await GET(autologinRequest())
    expect(response.headers.get('location')).toContain('/login')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.updateLastLoginAt).not.toHaveBeenCalled()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('is a no-op that redirects to /login when the env credentials are unset', async () => {
    const res = await GET(autologinRequest())
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/login')
    // Never touches auth machinery when disabled.
    expect(containerMock.resolve).not.toHaveBeenCalled()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('signs the visitor in and sets the auth cookie when credentials resolve to one user', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })

    const res = await GET(autologinRequest())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/backend')
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=jwt-token')
    expect(authServiceMock.findUsersByEmail).toHaveBeenCalledWith('superadmin@acme.com')
    expect(authServiceMock.findUserByEmailAndTenant).not.toHaveBeenCalled()
    expect(authServiceMock.createSession).toHaveBeenCalledTimes(1)
    const { emitAuthEvent } = await import('@open-mercato/core/modules/auth/events')
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.success',
      { id: '1', email: 'superadmin@acme.com', tenantId, organizationId: orgId },
      { tenantId, organizationId: orgId },
    )
  })

  test('scopes the lookup by tenant when OM_AUTOLOGIN_TENANT is set', async () => {
    setAutoLoginEnv({
      OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com',
      OM_AUTOLOGIN_PASSWORD: 'secret',
      OM_AUTOLOGIN_TENANT: tenantId,
    })

    const res = await GET(autologinRequest())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/backend')
    expect(authServiceMock.findUserByEmailAndTenant).toHaveBeenCalledWith('superadmin@acme.com', tenantId)
    expect(authServiceMock.findUsersByEmail).not.toHaveBeenCalled()
  })

  test('redirects to /backend without re-issuing a session when already authenticated', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })
    getAuthFromRequestMock.mockResolvedValueOnce({ sub: '1', tenantId, orgId } as never)

    const res = await GET(autologinRequest())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/backend')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('falls back to /login without a cookie when the email resolves to no single user and still runs the tenant lookup (#13969)', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'ghost@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([])

    const res = await GET(autologinRequest())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/login')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
    expect(mockTenantLookup).toHaveBeenCalledTimes(1)
    expect(mockTenantLookup).toHaveBeenCalledWith(
      null,
      expect.anything(),
      { id: '00000000-0000-0000-0000-000000000000', isActive: true, deletedAt: null },
      { fields: ['id'], refresh: true },
    )
  })

  test('runs the same tenant lookup count for unknown, ambiguous, and wrong-password autologin failures (#13969)', async () => {
    const countTenantLookups = () => mockTenantLookup.mock.calls.length + mockTenantBulkLookup.mock.calls.length

    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'wrong' })
    authServiceMock.verifyPassword.mockResolvedValueOnce(false)
    const wrongPasswordRes = await GET(autologinRequest())
    const wrongPasswordLookups = countTenantLookups()

    mockTenantLookup.mockClear()
    mockTenantBulkLookup.mockClear()
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'ghost@acme.com', OM_AUTOLOGIN_PASSWORD: 'wrong', OM_AUTOLOGIN_TENANT: tenantId })
    authServiceMock.findUserByEmailAndTenant.mockResolvedValueOnce(null as never)
    const unknownScopedRes = await GET(autologinRequest())
    const unknownScopedLookups = countTenantLookups()

    mockTenantLookup.mockClear()
    mockTenantBulkLookup.mockClear()
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'multi@acme.com', OM_AUTOLOGIN_PASSWORD: 'wrong' })
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 1, email: 'multi@acme.com', passwordHash: 'hash', tenantId, organizationId: orgId },
      { id: 2, email: 'multi@acme.com', passwordHash: 'hash', tenantId: randomUUID(), organizationId: orgId },
    ])
    const ambiguousRes = await GET(autologinRequest())
    const ambiguousLookups = countTenantLookups()

    expect(wrongPasswordRes.headers.get('location')).toContain('/login')
    expect(unknownScopedRes.headers.get('location')).toContain('/login')
    expect(ambiguousRes.headers.get('location')).toContain('/login')
    expect(wrongPasswordLookups).toBe(1)
    expect(unknownScopedLookups).toBe(wrongPasswordLookups)
    expect(ambiguousLookups).toBe(wrongPasswordLookups)
  })

  test('preserves tenantless autologin when the sentinel tenant lookup returns null (#13969)', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'root@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 1, email: 'root@acme.com', passwordHash: 'hash', tenantId: null as never, organizationId: null as never },
    ])
    mockTenantLookup.mockResolvedValueOnce(null as never)

    const res = await GET(autologinRequest())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/backend')
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=jwt-token')
    expect(mockTenantLookup).toHaveBeenCalledTimes(1)
  })

  test('falls back to /login when the password does not verify', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'wrong' })
    authServiceMock.verifyPassword.mockResolvedValueOnce(false)

    const res = await GET(autologinRequest())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/login')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('sanitizes an open-redirect bypass in the redirect param down to /backend', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })

    const res = await GET(autologinRequest('/api/auth/autologin?redirect=/backend//evil.com'))

    expect(res.status).toBe(307)
    const location = res.headers.get('location') ?? ''
    expect(location).toContain('/backend')
    expect(location).not.toContain('evil.com')
  })

  test('resolves the unique matching account without dummy padding when another tenant holds the same email (#14643)', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })
    const victim = { id: 1, email: 'superadmin@acme.com', passwordHash: 'h1', tenantId, organizationId: orgId, isConfirmed: true }
    const other = { id: 2, email: 'superadmin@acme.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: randomUUID(), isConfirmed: true }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([victim, other])
    authServiceMock.verifyPassword.mockImplementationOnce(async () => true).mockImplementationOnce(async () => false)

    const res = await GET(autologinRequest())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/backend')
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=jwt-token')
    expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(2)
    expect(authServiceMock.createSession).toHaveBeenCalledWith(victim, expect.any(Date), expect.anything())
  })

  test('falls back cleanly to /login when password hashing capacity is exhausted', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })
    authServiceMock.verifyPassword.mockRejectedValueOnce(new PasswordHasherBusyError())

    const res = await GET(autologinRequest())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/login')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('falls back to /login when two active accounts match the same autologin password (#14643)', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })
    const userA = { id: 1, email: 'superadmin@acme.com', passwordHash: 'h1', tenantId, organizationId: orgId, isConfirmed: true }
    const userB = { id: 2, email: 'superadmin@acme.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: randomUUID(), isConfirmed: true }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([userA, userB])

    const res = await GET(autologinRequest())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/login')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('bulk-resolves tenant activity in one query when many inactive-tenant collisions precede an active autologin user (#14643)', async () => {
    setAutoLoginEnv({ OM_AUTOLOGIN_EMAIL: 'superadmin@acme.com', OM_AUTOLOGIN_PASSWORD: 'secret' })
    const inactiveUsers = Array.from({ length: 50 }, (_, idx) => ({
      id: `u-inactive-${idx}`,
      email: 'superadmin@acme.com',
      passwordHash: `h-inactive-${idx}`,
      tenantId: randomUUID(),
      organizationId: randomUUID(),
      isConfirmed: true,
      createdAt: new Date(Date.UTC(2024, 0, idx + 1)),
    }))
    const victim = {
      id: 'u-active-victim',
      email: 'superadmin@acme.com',
      passwordHash: 'h-victim',
      tenantId,
      organizationId: orgId,
      isConfirmed: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([...inactiveUsers, victim])
    authServiceMock.verifyPassword.mockImplementation(async (candidate: { id?: string } | null) => candidate?.id === victim.id)
    mockTenantBulkLookup.mockImplementationOnce(async (_em: unknown, _entity: unknown, where?: { id?: { $in?: string[] } }) => (
      (where?.id?.$in ?? []).includes(tenantId) ? [{ id: tenantId }] : []
    ))

    try {
      const res = await GET(autologinRequest())

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toContain('/backend')
      expect(mockTenantBulkLookup).toHaveBeenCalledTimes(1)
      expect(mockTenantLookup).not.toHaveBeenCalled()
      expect(authServiceMock.createSession).toHaveBeenCalledWith(victim, expect.any(Date), expect.anything())
    } finally {
      authServiceMock.verifyPassword.mockImplementation(async () => true)
    }
  })
})
