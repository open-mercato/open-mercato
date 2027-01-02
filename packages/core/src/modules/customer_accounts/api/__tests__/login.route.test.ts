/**
 * @jest-environment node
 *
 * Regression coverage for issue #2694: the customer login handler must not leak
 * account existence through differential error responses or a bcrypt timing oracle.
 * Every failed-login branch (unknown email, missing hash, inactive, locked, wrong
 * password) must return the same generic 401 body and run a constant-time bcrypt
 * comparison so the response cannot be used to enumerate accounts per tenant.
 */
import * as nativeArgon2 from '@node-rs/argon2'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { DatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { POST } from '@open-mercato/core/modules/customer_accounts/api/login'
import { CustomerSessionRejectedError } from '@open-mercato/core/modules/customer_accounts/lib/sessionEligibility'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import {
  PasswordHasherBusyError,
  createPasswordHasher,
  setPasswordHasher,
} from '@open-mercato/shared/lib/auth/passwordHasher'

const mockScopes = new AsyncLocalStorage<DatabaseExecutionContext>()
const mockRunContext = jest.fn((context: DatabaseExecutionContext, callback: () => unknown) => mockScopes.run(context, callback))
jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  runWithDatabaseExecutionContext: (context: DatabaseExecutionContext, callback: () => unknown) => mockRunContext(context, callback),
}))

const mockIsCustomerTenantActive = jest.fn(async () => true)

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tenantEligibility', () => ({
  isCustomerTenantActive: (...args: unknown[]) => mockIsCustomerTenantActive(...(args as [])),
}))

const mockCheckAuthRateLimit = jest.fn()
const mockResetAuthRateLimit = jest.fn()
const mockResolveTenantContext = jest.fn()
const mockFindByEmail = jest.fn()
const mockVerifyPassword = jest.fn()
const mockCheckLockout = jest.fn()
const mockIncrementFailedAttempts = jest.fn()
const mockResetFailedAttemptsUnlessLocked = jest.fn()
const mockUpdateLastLoginAt = jest.fn(async () => undefined)
const mockCreateSession = jest.fn()
const mockRehashPasswordIfNeeded = jest.fn()
const mockBcryptCompare = jest.fn()
const mockEmitCustomerAccountsEvent = jest.fn()
const mockReportError = jest.fn()
const mockTranslate = jest.fn((_key: string, fallback: string) => fallback)

const mockCustomerUserService = {
  findByEmail: mockFindByEmail,
  verifyPassword: mockVerifyPassword,
  checkLockout: mockCheckLockout,
  incrementFailedAttempts: mockIncrementFailedAttempts,
  resetFailedAttemptsUnlessLocked: mockResetFailedAttemptsUnlessLocked,
  updateLastLoginAt: mockUpdateLastLoginAt,
  rehashPasswordIfNeeded: mockRehashPasswordIfNeeded,
}

const mockContainer = {
  dispose: jest.fn(async () => undefined),
  resolve: jest.fn((token: string) => {
    if (token === 'customerUserService') return mockCustomerUserService
    if (token === 'customerSessionService') return { createSession: mockCreateSession }
    if (token === 'customerRbacService') return { getEffectiveFeatures: jest.fn(async () => []) }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: mockTranslate }),
}))

jest.mock('bcryptjs', () => ({
  hash: jest.requireActual<typeof import('bcryptjs')>('bcryptjs').hash,
  compare: (...args: unknown[]) => mockBcryptCompare(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  rateLimitErrorSchema: {},
  getClientIp: jest.fn(() => '127.0.0.1'),
  getRawClientIp: jest.fn(() => '127.0.0.1'),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/rateLimiter', () => ({
  checkAuthRateLimit: jest.fn((args: unknown) => mockCheckAuthRateLimit(args)),
  resetAuthRateLimit: jest.fn((...args: unknown[]) => mockResetAuthRateLimit(...args)),
  customerLoginRateLimitConfig: {},
  customerLoginIpRateLimitConfig: {},
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext', () => ({
  resolveTenantContext: jest.fn((...args: unknown[]) => mockResolveTenantContext(...args)),
  TenantResolutionError: class TenantResolutionError extends Error {
    status: number
    constructor(message: string, status = 400) {
      super(message)
      this.status = status
    }
  },
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn((...args: unknown[]) => mockEmitCustomerAccountsEvent(...args)),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'

function makeRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/customer_accounts/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function baseBody(overrides: Record<string, unknown> = {}) {
  return { email: 'probe@example.com', password: 'Secret123!', tenantId, ...overrides }
}

describe('POST /api/customer_accounts/login — account-enumeration hardening (#2694)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsCustomerTenantActive.mockResolvedValue(true)
    mockCheckAuthRateLimit.mockResolvedValue({ error: null, compoundKey: null })
    mockResolveTenantContext.mockResolvedValue({ tenantId })
    mockBcryptCompare.mockResolvedValue(false)
    mockCheckLockout.mockReturnValue(false)
    mockVerifyPassword.mockResolvedValue(false)
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
    setPasswordHasher(createPasswordHasher(undefined, {
      bcrypt: {
        hash: jest.requireActual<typeof import('bcryptjs')>('bcryptjs').hash,
        compare: (...args: [string, string]) => mockBcryptCompare(...args),
      },
    }))
  })

  afterEach(() => {
    setPasswordHasher(null)
  })

  test('unknown email runs the bcrypt timing floor and returns generic 401', async () => {
    mockFindByEmail.mockResolvedValueOnce(null)

    const res = await POST(makeRequest(baseBody()))
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(mockBcryptCompare).toHaveBeenCalledWith('Secret123!', expect.stringMatching(/^\$2[aby]\$10\$/))
  })

  test('account with no password hash runs the bcrypt timing floor and returns generic 401', async () => {
    mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: null })

    const res = await POST(makeRequest(baseBody()))
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(mockBcryptCompare).toHaveBeenCalledTimes(1)
  })

  test('inactive account returns generic 401 (no "deactivated" disclosure) and pays the bcrypt floor', async () => {
    mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: false, passwordHash: 'hash' })

    const res = await POST(makeRequest(baseBody()))
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(body.error).not.toMatch(/deactivat/i)
    expect(mockBcryptCompare).toHaveBeenCalledTimes(1)
    expect(mockVerifyPassword).not.toHaveBeenCalled()
  })

  test('locked account returns generic 401 (not 423) and pays the bcrypt floor', async () => {
    mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash' })
    mockCheckLockout.mockReturnValueOnce(true)

    const res = await POST(makeRequest(baseBody()))
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(body.error).not.toMatch(/lock/i)
    expect(mockBcryptCompare).toHaveBeenCalledTimes(1)
    expect(mockVerifyPassword).not.toHaveBeenCalled()
  })

  test('wrong password for a real account returns the same generic 401 body', async () => {
    mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: new Date() })
    mockVerifyPassword.mockResolvedValueOnce(false)

    const res = await POST(makeRequest(baseBody()))
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(mockIncrementFailedAttempts).toHaveBeenCalledTimes(1)
  })

  test('every failed branch yields an identical status + body (no observable difference)', async () => {
    const scenarios = [
      () => mockFindByEmail.mockResolvedValueOnce(null),
      () => mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: null }),
      () => mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: false, passwordHash: 'hash' }),
      () => {
        mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash' })
        mockCheckLockout.mockReturnValueOnce(true)
      },
      () => {
        mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: new Date() })
        mockVerifyPassword.mockResolvedValueOnce(false)
      },
    ]

    const responses: { status: number; body: unknown }[] = []
    for (const setup of scenarios) {
      setup()
      const res = await POST(makeRequest(baseBody()))
      responses.push({ status: res.status, body: await res.json() })
    }

    const [first, ...rest] = responses
    for (const response of rest) {
      expect(response).toEqual(first)
    }
    expect(first).toEqual({ status: 401, body: { ok: false, error: 'Invalid email or password' } })
  })

  test('every failed branch executes the same tenant check and failed-attempt write count without mutating non-wrong-password users (#13969)', async () => {
    const sentinelUserId = '00000000-0000-0000-0000-000000000000'
    const cases: Array<{
      name: string
      setup: () => void
      expectedWriteUserId: string
    }> = [
      {
        name: 'unknown email',
        setup: () => {
          mockFindByEmail.mockResolvedValueOnce(null)
        },
        expectedWriteUserId: sentinelUserId,
      },
      {
        name: 'missing password hash',
        setup: () => {
          mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: null })
        },
        expectedWriteUserId: sentinelUserId,
      },
      {
        name: 'inactive tenant',
        setup: () => {
          mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: new Date() })
          mockIsCustomerTenantActive.mockResolvedValueOnce(false)
        },
        expectedWriteUserId: sentinelUserId,
      },
      {
        name: 'inactive account',
        setup: () => {
          mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: false, passwordHash: 'hash' })
        },
        expectedWriteUserId: sentinelUserId,
      },
      {
        name: 'locked account',
        setup: () => {
          mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash' })
          mockCheckLockout.mockReturnValueOnce(true)
        },
        expectedWriteUserId: sentinelUserId,
      },
      {
        name: 'wrong password for existing user',
        setup: () => {
          mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: new Date() })
          mockVerifyPassword.mockResolvedValueOnce(false)
        },
        expectedWriteUserId: 'u1',
      },
      {
        name: 'unverified email with correct password',
        setup: () => {
          mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: null })
          mockVerifyPassword.mockResolvedValueOnce(true)
        },
        expectedWriteUserId: sentinelUserId,
      },
    ]

    for (const testCase of cases) {
      mockFindByEmail.mockClear()
      mockIsCustomerTenantActive.mockClear()
      mockIncrementFailedAttempts.mockClear()
      mockBcryptCompare.mockClear()
      mockVerifyPassword.mockClear()
      testCase.setup()

      const res = await POST(makeRequest(baseBody()))
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ ok: false, error: 'Invalid email or password' })
      expect(mockFindByEmail).toHaveBeenCalledTimes(1)
      expect(mockIsCustomerTenantActive).toHaveBeenCalledTimes(1)
      expect(mockIsCustomerTenantActive).toHaveBeenCalledWith(null, tenantId)
      expect(mockIncrementFailedAttempts).toHaveBeenCalledTimes(1)
      expect(mockIncrementFailedAttempts).toHaveBeenCalledWith(expect.objectContaining({ id: testCase.expectedWriteUserId }))
      expect(mockCreateSession).not.toHaveBeenCalled()
    }
  })
})

describe('POST /api/customer_accounts/login — lockout under concurrent attempts (#7232)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsCustomerTenantActive.mockResolvedValue(true)
    mockCheckAuthRateLimit.mockResolvedValue({ error: null, compoundKey: null })
    mockResolveTenantContext.mockResolvedValue({ tenantId })
    mockCheckLockout.mockReturnValue(false)
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
  })

  test('refuses a correct password when a concurrent failure locked the account during its bcrypt check', async () => {
    mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: new Date() })
    mockVerifyPassword.mockResolvedValueOnce(true)
    mockResetFailedAttemptsUnlessLocked.mockResolvedValueOnce(false)

    const res = await POST(makeRequest(baseBody()))
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.login.failed',
      { email: 'probe@example.com', reason: 'locked', tenantId },
      { tenantId: null, organizationId: null },
    )
  })

  test('resets the counter through the lock-aware reset and signs in when no lock engaged', async () => {
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const email = 'probe@example.com'
    mockFindByEmail.mockResolvedValueOnce({
      id: 'u1',
      email,
      organizationId,
      isActive: true,
      passwordHash: 'hash',
      emailVerifiedAt: new Date(),
    })
    mockVerifyPassword.mockResolvedValueOnce(true)
    mockResetFailedAttemptsUnlessLocked.mockResolvedValueOnce(true)
    mockCreateSession.mockResolvedValueOnce({ rawToken: 'raw-session-token', jwt: 'customer-jwt', session: { id: 's1' } })

    const res = await POST(makeRequest(baseBody()))

    expect(res.status).toBe(200)
    expect(mockResetFailedAttemptsUnlessLocked).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }))
    expect(mockCreateSession).toHaveBeenCalledTimes(1)
    expect(mockIncrementFailedAttempts).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.login.success',
      { id: 'u1', email, tenantId, organizationId },
      { tenantId, organizationId },
    )
  })

  test('answers with the submitted e-mail and no name when the stored identity is still sealed (D50)', async () => {
    const sealed = 'AAAAAAAAAAAAAAAA:YWJj:AAAAAAAAAAAAAAAAAAAAAA==:v1'
    mockFindByEmail.mockResolvedValueOnce({ id: 'u1', organizationId: '22222222-2222-4222-8222-222222222222', email: sealed, displayName: sealed, isActive: true, passwordHash: 'hash', emailVerifiedAt: new Date() })
    mockVerifyPassword.mockResolvedValueOnce(true)
    mockResetFailedAttemptsUnlessLocked.mockResolvedValueOnce(true)
    mockCreateSession.mockResolvedValueOnce({ rawToken: 'raw-session-token', jwt: 'customer-jwt', session: { id: 's1' } })

    const res = await POST(makeRequest(baseBody()))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.user).toMatchObject({ email: 'probe@example.com', displayName: '' })
    expect(JSON.stringify(body)).not.toContain(sealed)
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.login.success',
      expect.objectContaining({ email: 'probe@example.com' }),
      { tenantId, organizationId: '22222222-2222-4222-8222-222222222222' },
    )
  })

  test('offers the password for an opportunistic rehash only after a successful login', async () => {
    const user = { id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: new Date() }
    mockFindByEmail.mockResolvedValueOnce(user)
    mockVerifyPassword.mockResolvedValueOnce(true)
    mockResetFailedAttemptsUnlessLocked.mockResolvedValueOnce(true)
    mockRehashPasswordIfNeeded.mockResolvedValueOnce(true)
    mockCreateSession.mockResolvedValueOnce({ rawToken: 'raw-session-token', jwt: 'customer-jwt', session: { id: 's1' } })

    const res = await POST(makeRequest(baseBody()))

    expect(res.status).toBe(200)
    expect(mockRehashPasswordIfNeeded).toHaveBeenCalledWith(user, 'Secret123!')
    expect(mockCreateSession.mock.invocationCallOrder[0]).toBeLessThan(
      mockRehashPasswordIfNeeded.mock.invocationCallOrder[0],
    )
  })

  test('passes the pre-verification password session proof to createSession and returns generic 401 without side effects when rejected (#14644)', async () => {
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const revokedAt = new Date('2026-04-01T10:00:00.000Z')
    const user = {
      id: 'u1',
      email: 'probe@example.com',
      emailHash: 'email-hash-1',
      tenantId,
      organizationId,
      isActive: true,
      passwordHash: '$2a$10$old-hash',
      sessionsRevokedAt: revokedAt,
      emailVerifiedAt: new Date(),
    }
    mockCheckAuthRateLimit.mockResolvedValueOnce({ error: null, compoundKey: 'compound-key' })
    mockFindByEmail.mockResolvedValueOnce(user)
    mockVerifyPassword.mockResolvedValueOnce(true)
    mockResetFailedAttemptsUnlessLocked.mockResolvedValueOnce(true)
    mockCreateSession.mockRejectedValueOnce(new CustomerSessionRejectedError())

    const res = await POST(makeRequest(baseBody()))
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(mockCreateSession).toHaveBeenCalledWith(
      user,
      [],
      '127.0.0.1',
      null,
      {
        kind: 'password',
        emailHash: 'email-hash-1',
        passwordHash: '$2a$10$old-hash',
        sessionsRevokedAt: revokedAt,
      },
    )
    expect(mockUpdateLastLoginAt).not.toHaveBeenCalled()
    expect(mockResetAuthRateLimit).not.toHaveBeenCalled()
    expect(mockRehashPasswordIfNeeded).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.login.failed',
      { email: 'probe@example.com', reason: 'invalid_credentials', tenantId },
      { tenantId, organizationId },
    )
    expect(mockEmitCustomerAccountsEvent.mock.calls.map(([eventId]) => eventId)).not.toContain('customer_accounts.login.success')
  })

  test('does not rehash when the password is wrong or the e-mail is unverified', async () => {
    mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: new Date() })
    mockVerifyPassword.mockResolvedValueOnce(false)
    expect((await POST(makeRequest(baseBody()))).status).toBe(401)

    mockFindByEmail.mockResolvedValueOnce({ id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: null })
    mockVerifyPassword.mockResolvedValueOnce(true)
    expect((await POST(makeRequest(baseBody()))).status).toBe(401)

    expect(mockRehashPasswordIfNeeded).not.toHaveBeenCalled()
  })
})

describe('POST /api/customer_accounts/login — login event failures are reported', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsCustomerTenantActive.mockResolvedValue(true)
    mockCheckAuthRateLimit.mockResolvedValue({ error: null, compoundKey: null })
    mockResolveTenantContext.mockResolvedValue({ tenantId })
    mockBcryptCompare.mockResolvedValue(false)
    mockCheckLockout.mockReturnValue(false)
  })

  test('a rejected login.failed emit is reported through telemetry and keeps the generic 401', async () => {
    const emitError = new Error('event bus down')
    mockEmitCustomerAccountsEvent.mockRejectedValueOnce(emitError)
    mockFindByEmail.mockResolvedValueOnce(null)

    const res = await POST(makeRequest(baseBody()))
    await new Promise((resolve) => setImmediate(resolve))

    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(mockReportError).toHaveBeenCalledWith(emitError, {
      module: 'customer_accounts',
      code: 'customer_accounts.login_event_failed',
    })
  })
})


describe('POST /api/customer_accounts/login — verified tenant continuation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsCustomerTenantActive.mockResolvedValue(true)
    mockCheckAuthRateLimit.mockResolvedValue({ error: null, compoundKey: null })
    mockResolveTenantContext.mockResolvedValue({ tenantId })
    mockFindByEmail.mockImplementation(async (_email: string, selectedTenant: string) => {
      expect(mockScopes.getStore()).toBeUndefined()
      expect(selectedTenant).toBe(tenantId)
      return { id: 'u1', isActive: true, passwordHash: 'hash', emailVerifiedAt: new Date() }
    })
    mockCheckLockout.mockReturnValue(false)
    mockVerifyPassword.mockImplementation(async () => {
      expect(mockScopes.getStore()).toBeUndefined()
      return true
    })
    mockResetFailedAttemptsUnlessLocked.mockImplementation(async () => {
      expect(mockScopes.getStore()).toMatchObject({ kind: 'tenant', tenantId })
      return true
    })
    mockCreateSession.mockImplementation(async () => {
      expect(mockScopes.getStore()).toMatchObject({ kind: 'tenant', tenantId })
      return { rawToken: 'test-session', jwt: 'test-jwt' }
    })
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
  })

  test('promotes only verified credentials and creates a fresh container in their tenant', async () => {
    const response = await POST(makeRequest(baseBody()))
    expect(response.status).toBe(200)
    expect(mockRunContext).toHaveBeenCalledWith({ kind: 'tenant', tenantId, source: 'public-token', operation: 'customer-login' }, expect.any(Function))
    const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container')
    expect(createRequestContainer).toHaveBeenCalledTimes(2)
    expect(mockScopes.getStore()).toBeUndefined()
  })

  test('does not authorize tenant execution from a login hint with an invalid password', async () => {
    mockVerifyPassword.mockResolvedValue(false)
    expect((await POST(makeRequest(baseBody()))).status).toBe(401)
    expect(mockRunContext).not.toHaveBeenCalled()
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  test('awaits success subscribers while tenant authority remains active', async () => {
    let finish: (() => void) | undefined
    let started: (() => void) | undefined
    const eventStarted = new Promise<void>((resolve) => { started = resolve })
    const eventFinished = new Promise<void>((resolve) => { finish = resolve })
    mockEmitCustomerAccountsEvent.mockImplementation(async () => {
      started?.()
      await eventFinished
      expect(mockScopes.getStore()).toMatchObject({ kind: 'tenant', tenantId })
    })
    let responded = false
    const response = POST(makeRequest(baseBody())).then((result) => { responded = true; return result })
    await eventStarted
    expect(responded).toBe(false)
    finish?.()
    expect((await response).status).toBe(200)
  })
})

describe.each(['padding', 'schedule-bcrypt', 'schedule-historical'])('POST /api/customer_accounts/login — password work profile across rejections (%s)', (scheduleMode) => {
  const bcrypt = jest.requireActual<typeof import('bcryptjs')>('bcryptjs')
  const realVerify = (user: unknown, password: string) =>
    new CustomerUserService({} as never).verifyPassword(user as never, password)
  let storedHash = ''

  beforeAll(async () => {
    storedHash = await bcrypt.hash('Secret123!', 4)
    if (scheduleMode === 'schedule-historical') storedHash = await nativeArgon2.hash('Secret123!', { memoryCost: 1024, timeCost: 1, parallelism: 2, version: 0, salt: Buffer.alloc(8, 7), outputLen: 64 })
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockIsCustomerTenantActive.mockResolvedValue(true)
    mockCheckAuthRateLimit.mockResolvedValue({ error: null, compoundKey: null })
    mockResolveTenantContext.mockResolvedValue({ tenantId })
    mockCheckLockout.mockReturnValue(false)
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
    mockBcryptCompare.mockImplementation((password: string, hashed: string) => bcrypt.compare(password, hashed))
    mockVerifyPassword.mockImplementation(realVerify)
    mockResetFailedAttemptsUnlessLocked.mockResolvedValue(true)
    mockTranslate.mockImplementation((_key: string, fallback: string) => fallback)
    if (scheduleMode !== 'padding') installCountingHasher()
  })

  afterEach(() => {
    mockVerifyPassword.mockReset()
    mockBcryptCompare.mockReset()
    setPasswordHasher(null)
  })

  function installCountingHasher() {
    const argon2 = {
      hash: jest.fn(async (...args: Parameters<typeof nativeArgon2.hash>) => scheduleMode === 'padding' ? '$argon2id$v=19$m=1024,t=1,p=1$AQEBAQEBAQEBAQEBAQEBAQ$AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI' : nativeArgon2.hash(...args)),
      verify: jest.fn(async (...args: Parameters<typeof nativeArgon2.verify>) => scheduleMode === 'padding' ? false : nativeArgon2.verify(...args)),
    }
    setPasswordHasher(createPasswordHasher(
      { algorithm: 'argon2id', bcryptCost: 4, argon2id: { memoryCost: 1024, timeCost: 1, parallelism: 1 },
        ...(scheduleMode !== 'padding' ? { verificationSchedule: {
          profiles: [
            { algorithm: 'bcrypt' as const, cost: 4 },
            { algorithm: 'argon2id' as const, version: 19 as const, memoryCost: 1024, timeCost: 1, parallelism: 1, saltLength: 16, outputLength: 32 },
            { algorithm: 'argon2id' as const, version: 16 as const, memoryCost: 1024, timeCost: 1, parallelism: 2, saltLength: 8, outputLength: 64 },
          ],
          budgets: { maxProfileCount: 3, maxMemoryKiB: 1024, maxWorkKiBPasses: 8192, maxBcryptWork: 48,
            maxSaltLength: 16, maxOutputLength: 64, maxConcurrency: 1, maxQueue: 1, maxConcurrentMemoryKiB: 1024 },
        } } : {}),
      },
      {
        loadArgon2: async () => argon2,
        bcrypt: {
          hash: bcrypt.hash,
          compare: (...args: [string, string]) => mockBcryptCompare(...args),
        },
      },
    ))
    return argon2
  }

  async function profileOf(setup: () => void, password: string) {
    const argon2 = installCountingHasher()
    mockBcryptCompare.mockClear()
    setup()
    const res = await POST(makeRequest(baseBody({ password })))
    return {
      status: res.status,
      work: {
        argon2Hash: argon2.hash.mock.calls.length,
        argon2Verify: argon2.verify.mock.calls.length,
        bcrypt: mockBcryptCompare.mock.calls.length,
      },
    }
  }

  const verifiedUser = () => ({ id: 'u1', isActive: true, passwordHash: storedHash, emailVerifiedAt: new Date() })

  test('a correct password on an unverified or concurrently locked account costs the same as a wrong password', async () => {
    const wrongPassword = await profileOf(() => {
      mockFindByEmail.mockResolvedValueOnce(verifiedUser())
    }, 'wrong-password')
    const unverified = await profileOf(() => {
      mockFindByEmail.mockResolvedValueOnce({ ...verifiedUser(), emailVerifiedAt: null })
    }, 'Secret123!')
    const concurrentLock = await profileOf(() => {
      mockFindByEmail.mockResolvedValueOnce(verifiedUser())
      mockResetFailedAttemptsUnlessLocked.mockResolvedValueOnce(false)
    }, 'Secret123!')
    const unknownAccount = await profileOf(() => {
      mockFindByEmail.mockResolvedValueOnce(null)
    }, 'Secret123!')
    const inactive = await profileOf(() => {
      mockFindByEmail.mockResolvedValueOnce({ ...verifiedUser(), isActive: false })
    }, 'Secret123!')
    const locked = await profileOf(() => {
      mockFindByEmail.mockResolvedValueOnce(verifiedUser())
      mockCheckLockout.mockReturnValueOnce(true)
    }, 'Secret123!')
    const sessionRejected = await profileOf(() => {
      mockFindByEmail.mockResolvedValueOnce(verifiedUser())
      mockCreateSession.mockRejectedValueOnce(new CustomerSessionRejectedError())
    }, 'Secret123!')

    expect(wrongPassword).toEqual({ status: 401, work: { argon2Hash: scheduleMode === 'padding' ? 1 : 2, argon2Verify: scheduleMode === 'padding' ? 1 : 2, bcrypt: 1 } })
    for (const rejected of [unverified, concurrentLock, unknownAccount, inactive, locked, sessionRejected]) {
      expect(rejected).toEqual(wrongPassword)
    }
    expect(mockCreateSession).toHaveBeenCalledTimes(1)
  })

  test('localizes the generic service-unavailable overload refusal without revealing account details', async () => {
    mockFindByEmail.mockResolvedValueOnce(verifiedUser())
    mockVerifyPassword.mockRejectedValueOnce(new PasswordHasherBusyError())
    mockTranslate.mockReturnValueOnce('Usługa chwilowo niedostępna. Spróbuj ponownie za chwilę.')
    const response = await POST(makeRequest(baseBody()))
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(await response.json()).toEqual({ ok: false, error: 'Usługa chwilowo niedostępna. Spróbuj ponownie za chwilę.' })
    expect(mockTranslate).toHaveBeenCalledWith('api.errors.serviceUnavailable', 'Service temporarily unavailable. Please try again in a moment.')
    expect(mockTranslate).not.toHaveBeenCalledWith('auth.login.errors.invalidCredentials', expect.anything())
    expect(mockIncrementFailedAttempts).not.toHaveBeenCalled()
  })

  test('answers a full password-hashing queue with a generic 503, Retry-After and the service-unavailable text', async () => {
    mockFindByEmail.mockResolvedValueOnce(verifiedUser())
    mockVerifyPassword.mockRejectedValueOnce(new PasswordHasherBusyError())
    const res = await POST(makeRequest(baseBody()))
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('1')
    expect(await res.json()).toEqual({ ok: false, error: 'Service temporarily unavailable. Please try again in a moment.' })
    expect(mockIncrementFailedAttempts).not.toHaveBeenCalled()
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  test('answers a saturated default bcrypt queue with 503 and Retry-After for both existing and unknown portal users', async () => {
    const releases: Array<() => void> = []
    setPasswordHasher(createPasswordHasher(
      {
        algorithm: 'bcrypt',
        bcryptCost: 4,
        argon2id: { memoryCost: 1024, timeCost: 1, parallelism: 1 },
        argon2Limits: { maxConcurrency: 1, maxQueue: 0 },
      },
      {
        bcrypt: {
          hash: async () => storedHash,
          compare: () => new Promise<boolean>((resolve) => {
            releases.push(() => resolve(false))
          }),
        },
      },
    ))
    mockFindByEmail.mockResolvedValueOnce(verifiedUser())
    const active = POST(makeRequest(baseBody()))
    for (let attempt = 0; attempt < 20 && releases.length === 0; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(releases).toHaveLength(1)

    mockFindByEmail.mockResolvedValueOnce(verifiedUser())
    const overflowExisting = await POST(makeRequest(baseBody()))
    expect(overflowExisting.status).toBe(503)
    expect(overflowExisting.headers.get('retry-after')).toBe('1')

    mockFindByEmail.mockResolvedValueOnce(null)
    const overflowUnknown = await POST(makeRequest(baseBody()))
    expect(overflowUnknown.status).toBe(503)
    expect(overflowUnknown.headers.get('retry-after')).toBe('1')
    expect(mockIncrementFailedAttempts).not.toHaveBeenCalled()
    expect(mockCreateSession).not.toHaveBeenCalled()

    releases.splice(0).forEach((release) => release())
    expect((await active).status).toBe(401)
  })

  test.each(['deadline', 'transient_db'] as const)(
    'returns 503 with Retry-After: 1 when session issuance fails with %s',
    async (reason) => {
      mockFindByEmail.mockResolvedValueOnce(verifiedUser())
      mockCreateSession.mockRejectedValueOnce(new AdvisoryLockUnavailableError(reason, 'synthetic-lock-key'))
      mockTranslate.mockImplementation((key: string) => `translated:${key}`)

      const res = await POST(makeRequest(baseBody()))

      expect(res.status).toBe(503)
      expect(res.headers.get('retry-after')).toBe('1')
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('set-cookie')).toBeNull()
      await expect(res.json()).resolves.toEqual({ ok: false, error: 'translated:customer_accounts.errors.secondFactorUnavailable' })
      expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
    },
  )

  test.each([
    new AdvisoryLockUnavailableError('commit_unknown', 'synthetic-lock-key'),
    new Error('Unrelated session failure'),
  ])('propagates %s from session issuance', async (error) => {
    mockFindByEmail.mockResolvedValueOnce(verifiedUser())
    mockCreateSession.mockRejectedValueOnce(error)

    await expect(POST(makeRequest(baseBody()))).rejects.toBe(error)
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })
})

describe('POST /api/customer_accounts/login — rate limit precedes tenant resolution', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
  })

  test('AC-1: a rate-limited caller is refused before any tenant/organization lookup', async () => {
    const { NextResponse } = await import('next/server')
    mockCheckAuthRateLimit.mockResolvedValue({
      error: NextResponse.json({ error: 'Too many requests' }, { status: 429 }),
      compoundKey: null,
    })
    mockResolveTenantContext.mockResolvedValue({ tenantId })

    const res = await POST(makeRequest(baseBody({ organizationId: '22222222-2222-4222-8222-222222222222' })))

    expect(res.status).toBe(429)
    expect(mockResolveTenantContext).not.toHaveBeenCalled()
  })

  test('AC-1: an unknown organization is only reported after the rate limit admitted the request', async () => {
    const { TenantResolutionError } = jest.requireMock('@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext') as {
      TenantResolutionError: new (message: string, status?: number) => Error
    }
    mockCheckAuthRateLimit.mockResolvedValue({ error: null, compoundKey: null })
    mockResolveTenantContext.mockRejectedValue(new TenantResolutionError('Organization not found', 400))

    const res = await POST(makeRequest(baseBody({ organizationId: '22222222-2222-4222-8222-222222222222' })))

    expect(res.status).toBe(400)
    expect(mockCheckAuthRateLimit).toHaveBeenCalledTimes(1)
    expect(mockCheckAuthRateLimit).toHaveBeenCalledWith(expect.objectContaining({
      isolateByIdentifierWithoutTrustedIp: true,
      directModeFallbackMode: 'slowdown',
    }))
    expect(mockCheckAuthRateLimit.mock.invocationCallOrder[0]).toBeLessThan(mockResolveTenantContext.mock.invocationCallOrder[0])
  })
})
