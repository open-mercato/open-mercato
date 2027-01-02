import { POST } from '@open-mercato/core/modules/auth/api/users/resend-invite/route'
import { UserAcl } from '@open-mercato/core/modules/auth/data/entities'

const mockGetAuthFromRequest = jest.fn()
const mockLoadAcl = jest.fn()
const mockSendEmail = jest.fn()
const mockFindOne = jest.fn()
const mockCreate = jest.fn()
const mockPersist = jest.fn()
const mockFlush = jest.fn()
const mockNativeUpdate = jest.fn()
const mockValidateMutation = jest.fn()
const mockAfterMutationSuccess = jest.fn()
const mockCheckAuthRateLimit = jest.fn()
const mockTranslate = jest.fn((key: string, fallback: string) => fallback)

const mockEm: any = {
  findOne: mockFindOne,
  create: mockCreate,
  persist: mockPersist,
  flush: mockFlush,
  nativeUpdate: mockNativeUpdate,
  transactional: (run: (em: typeof mockEm) => unknown): unknown => run(mockEm),
}
mockPersist.mockImplementation(function persist(this: any) { return mockEm })

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'crudMutationGuardService') return { validateMutation: mockValidateMutation, afterMutationSuccess: mockAfterMutationSuccess }
    if (token === 'em') return mockEm
    if (token === 'rbacService') return { loadAcl: mockLoadAcl }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn((args: unknown) => mockSendEmail(args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: mockTranslate,
  })),
}))

jest.mock('@open-mercato/core/modules/auth/emails/InviteUserEmail', () => ({
  __esModule: true,
  default: jest.fn(() => '<email />'),
}))

const __readJsonBody: { current: Record<string, unknown> } = { current: {} }
;(globalThis as any).__readJsonBody = __readJsonBody
jest.mock('@open-mercato/shared/lib/http/readJsonSafe', () => ({
  readJsonSafe: jest.fn(async () => (globalThis as any).__readJsonBody.current),
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn((args: unknown) => mockCheckAuthRateLimit(args)),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/config', () => ({
  readEndpointRateLimitConfig: jest.fn(() => ({})),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  rateLimitErrorSchema: {},
}))

const mockFindOneWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: unknown, entity: unknown, where: unknown, options?: { refresh?: boolean }, scope?: unknown) =>
    options?.refresh ? mockFindOne(entity, where, options) : mockFindOneWithDecryption(em, entity, where, options, scope)),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: 'e0e0e0e0-e0e0-4e0e-8e0e-e0e0e0e0e0e0',
    filterIds: ['e0e0e0e0-e0e0-4e0e-8e0e-e0e0e0e0e0e0'],
    allowedIds: ['e0e0e0e0-e0e0-4e0e-8e0e-e0e0e0e0e0e0'],
    tenantId: 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0',
  })),
}))

const tenantA = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0'
const tenantB = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0'
const userId = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0'
const actorId = 'd0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0'
const orgId = 'e0e0e0e0-e0e0-4e0e-8e0e-e0e0e0e0e0e0'
const originalEnv = process.env

function makeRequest(
  body: Record<string, unknown>,
  url = 'http://localhost/api/auth/users/resend-invite',
  headers: Record<string, string> = {},
) {
  __readJsonBody.current = body
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: userId,
    email: 'invited@example.com',
    tenantId: tenantA,
    organizationId: orgId,
    passwordHash: null,
    ...overrides,
  }
}

describe('POST /api/auth/users/resend-invite', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...originalEnv,
      APP_URL: undefined,
      NEXT_PUBLIC_APP_URL: undefined,
      APP_ALLOWED_ORIGINS: undefined,
    }
    mockGetAuthFromRequest.mockResolvedValue({
      sub: actorId,
      tenantId: tenantA,
      orgId,
    })
    mockLoadAcl.mockResolvedValue({ isSuperAdmin: false })
    mockCheckAuthRateLimit.mockResolvedValue({ error: null })
    mockValidateMutation.mockResolvedValue(null)
    mockFindOne.mockResolvedValue(makeUser())
    mockFindOneWithDecryption.mockResolvedValue(makeUser())
    mockCreate.mockReturnValue({ id: 'new-token-row' })
    mockPersist.mockImplementation(function persist(this: any) { return mockEm })
    mockFlush.mockResolvedValue(undefined)
    mockNativeUpdate.mockResolvedValue(undefined)
    mockSendEmail.mockResolvedValue(undefined)
  })

  afterAll(() => {
    process.env = originalEnv
  })

  test('returns 401 when unauthenticated', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    const res = await POST(makeRequest({ id: userId }))
    expect(res.status).toBe(401)
  })

  test('returns 422 for invalid UUID', async () => {
    const res = await POST(makeRequest({ id: 'not-a-uuid' }))
    expect(res.status).toBe(422)
  })

  test('returns 404 when non-superadmin targets a user in another tenant', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: actorId,
      tenantId: tenantA,
      orgId,
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: false })
    mockFindOneWithDecryption.mockResolvedValueOnce(makeUser({ tenantId: tenantB }))

    const res = await POST(makeRequest({ id: userId }))
    expect(res.status).toBe(404)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  test('still scopes the route load to the actor tenant for non-superadmins', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: actorId,
      tenantId: tenantA,
      orgId,
    })
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: false })
    mockFindOneWithDecryption.mockResolvedValueOnce(makeUser())
    mockFindOne.mockResolvedValueOnce(makeUser())

    const res = await POST(makeRequest({ id: userId }))
    expect(res.status).toBe(200)

    const whereArg = mockFindOne.mock.calls[0]?.[1] as Record<string, unknown>
    expect(whereArg.tenantId).toBe(tenantA)
  })

  test('superadmin can resend for any tenant user (no tenant filter)', async () => {
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockFindOne.mockResolvedValue(makeUser({ tenantId: tenantB }))

    const res = await POST(makeRequest({ id: userId }))
    expect(res.status).toBe(200)

    const whereArg = mockFindOne.mock.calls[0]?.[1] as Record<string, unknown>
    expect(whereArg).not.toHaveProperty('tenantId')
  })

  test('returns 409 when user already has a password', async () => {
    mockFindOne.mockResolvedValueOnce(makeUser({ passwordHash: '$2a$10$somehash' }))

    const res = await POST(makeRequest({ id: userId }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toMatch(/password/i)
  })

  test.each([
    { lockedUser: null, status: 404, key: 'auth.users.errors.notFound' },
    { lockedUser: makeUser({ passwordHash: '$2a$10$somehash' }), status: 409, key: 'auth.users.errors.alreadyHasPassword' },
  ])('translates a rejection after reloading the user in the transaction ($status)', async ({ lockedUser, status, key }) => {
    mockFindOne.mockResolvedValueOnce(makeUser()).mockResolvedValueOnce(lockedUser)
    mockTranslate.mockReturnValueOnce('Localized invitation error')

    const res = await POST(makeRequest({ id: userId }))

    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error: 'Localized invitation error' })
    expect(mockTranslate).toHaveBeenCalledWith(key, expect.any(String))
    expect(mockNativeUpdate).not.toHaveBeenCalled()
  })

  test('invalidates prior unused tokens before creating new one', async () => {
    const res = await POST(makeRequest({ id: userId }))
    expect(res.status).toBe(200)

    expect(mockNativeUpdate).toHaveBeenCalledTimes(1)
    const [, where] = mockNativeUpdate.mock.calls[0]
    expect(where).toMatchObject({ user: userId, usedAt: null })

    expect(mockFlush).toHaveBeenCalledTimes(1)
  })

  test('creates token and sends email on success', async () => {
    const res = await POST(makeRequest({ id: userId }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body).not.toHaveProperty('warning')
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ tenantId: tenantA, organizationId: orgId }))
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })

  test('uses instance delivery when the invite recipient has a superadmin grant', async () => {
    mockLoadAcl.mockResolvedValueOnce({ isSuperAdmin: true })
    mockFindOne.mockImplementation(async (entity: unknown) => entity === UserAcl
      ? { isSuperAdmin: true }
      : makeUser())

    const response = await POST(makeRequest({ id: userId }))

    expect(await response.json()).toEqual({ ok: true })
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'invited@example.com',
      tenantId: undefined,
      organizationId: undefined,
    }))
  })

  test('returns ok with warning when email fails', async () => {
    mockSendEmail.mockRejectedValueOnce(new Error('SMTP failure'))

    const res = await POST(makeRequest({ id: userId }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.warning).toBe('invite_email_failed')
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ delivery: 'sync' }))
  })

  test('rejects when mutation guard blocks', async () => {
    mockValidateMutation.mockResolvedValueOnce({
      ok: false,
      status: 423,
      body: { error: 'Record locked' },
    })

    const res = await POST(makeRequest({ id: userId }))
    expect(res.status).toBe(423)
    const body = await res.json()
    expect(body.error).toBe('Record locked')
    expect(mockFlush).not.toHaveBeenCalled()
  })

  test('rejects a poisoned host before rotating invite tokens', async () => {
    process.env = {
      ...process.env,
      APP_URL: 'https://app.example.com',
    }

    const res = await POST(makeRequest({ id: userId }, 'https://evil.example/api/auth/users/resend-invite'))
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.error).toBe('Invalid request origin')
    expect(mockNativeUpdate).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  test('allows loopback origin mismatches outside production', async () => {
    process.env = {
      ...process.env,
      APP_URL: 'http://localhost:3000',
      NODE_ENV: 'test',
    }

    const res = await POST(makeRequest({ id: userId }, 'http://127.0.0.1:5001/api/auth/users/resend-invite'))

    expect(res.status).toBe(200)
    expect(mockNativeUpdate).toHaveBeenCalledTimes(1)
    expect(mockFlush).toHaveBeenCalledTimes(1)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  test('allows equivalent loopback proxy origins in production', async () => {
    process.env = {
      ...process.env,
      APP_URL: 'http://127.0.0.1:3000',
      NODE_ENV: 'production',
      JWT_SECRET: 'test-production-jwt-secret-0123456789abcdef',
      AUTH_TOKEN_SECRET: 'test-production-token-secret-0123456789abcdef',
    }

    const res = await POST(makeRequest(
      { id: userId },
      'http://127.0.0.1:3000/api/auth/users/resend-invite',
      {
        host: '127.0.0.1:3000',
        'x-forwarded-host': 'localhost:3000',
        'x-forwarded-proto': 'https',
      },
    ))

    expect(res.status).toBe(200)
    expect(mockNativeUpdate).toHaveBeenCalledTimes(1)
    expect(mockFlush).toHaveBeenCalledTimes(1)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  test('sends the invite behind a reverse proxy whose forwarded host matches APP_URL', async () => {
    process.env = {
      ...process.env,
      APP_URL: 'https://app.example.com',
      NODE_ENV: 'production',
      JWT_SECRET: 'test-production-jwt-secret-0123456789abcdef',
      AUTH_TOKEN_SECRET: 'test-production-token-secret-0123456789abcdef',
    }

    const res = await POST(makeRequest(
      { id: userId },
      'https://localhost:6789/api/auth/users/resend-invite',
      {
        host: 'app.example.com',
        'x-forwarded-host': 'app.example.com',
        'x-forwarded-proto': 'https',
      },
    ))

    expect(res.status).toBe(200)
    expect(mockNativeUpdate).toHaveBeenCalledTimes(1)
    expect(mockFlush).toHaveBeenCalledTimes(1)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })
})
