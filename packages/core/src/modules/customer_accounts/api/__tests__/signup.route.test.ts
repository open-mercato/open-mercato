import { LockMode } from '@mikro-orm/core'
import { POST } from '@open-mercato/core/modules/customer_accounts/api/signup'
import { customerSignupEmailBudgetConfig } from '@open-mercato/core/modules/customer_accounts/lib/authLinkEmailBudget'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'

const mockCheckAuthRateLimit = jest.fn()
const mockResolveTranslations = jest.fn()
const mockRunDatabaseContext = jest.fn((_context: unknown, callback: () => unknown) => callback())
const mockSendEmail = jest.fn()
const mockFindByEmail = jest.fn()
const mockCreateUser = jest.fn()
const mockCreateEmailVerification = jest.fn()
const mockEmitCustomerAccountsEvent = jest.fn()
const mockFindOneRole = jest.fn()
const mockProvisionDefaults = jest.fn()
const mockFindOneOrganization = jest.fn()
const mockFlush = jest.fn()
const mockPersist = jest.fn()
const mockCreate = jest.fn()
const mockExecute = jest.fn()
const mockPasswordHash = jest.fn()
const mockEqualizeTiming = jest.fn()
const mockPasswordHasher = {
  algorithm: 'bcrypt' as 'bcrypt' | 'argon2id',
  hash: mockPasswordHash,
  equalizeTiming: mockEqualizeTiming,
}
const mockNativeUpdate = jest.fn()

const mockCustomerUserService = {
  findByEmail: mockFindByEmail,
  createUser: mockCreateUser,
}

const mockCustomerTokenService = {
  createEmailVerification: mockCreateEmailVerification,
}

const mockEm = {
  getConnection: () => ({ execute: mockExecute }),
  findOne: jest.fn((entity: { name?: string }, ...rest: unknown[]) =>
    entity?.name === 'Organization'
      ? mockFindOneOrganization(entity, ...rest)
      : mockFindOneRole(entity, ...rest),
  ),
  create: mockCreate,
  persist: mockPersist,
  nativeUpdate: mockNativeUpdate,
}

let mockEncryptionService: TenantDataEncryptionService | null = null
let mockRateLimiterService: unknown = null
const mockReportError = jest.fn()
const mockReportTelemetryError = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()

jest.mock('../../lib/defaultCustomerRoles', () => ({
  provisionDefaultCustomerRoles: (...args: unknown[]) => mockProvisionDefaults(...args),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = {
    error: (...args: unknown[]) => mockLoggerError(...args),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    info: jest.fn(),
    debug: jest.fn(),
    child: () => logger,
  }
  return { createLogger: () => logger }
})

const mockContainer = {
  dispose: jest.fn(async () => undefined),
  resolve: jest.fn((token: string) => {
    if (token === 'tenantEncryptionService') return mockEncryptionService
    if (token === 'rateLimiterService') return mockRateLimiterService
    if (token === 'customerUserService') return mockCustomerUserService
    if (token === 'customerTokenService') return mockCustomerTokenService
    if (token === 'em') return { ...mockEm, transactional: (operation: (tx: typeof mockEm) => unknown) => operation(mockEm) }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  runWithDatabaseExecutionContext: (context: unknown, callback: () => unknown) => mockRunDatabaseContext(context, callback),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/passwordHasher', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/auth/passwordHasher'),
  getPasswordHasher: jest.fn(() => mockPasswordHasher),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers'),
  rateLimitErrorSchema: {},
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/rateLimiter', () => ({
  checkAuthRateLimit: jest.fn((args: unknown) => mockCheckAuthRateLimit(args)),
  customerSignupRateLimitConfig: {},
  customerSignupIpRateLimitConfig: {},
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => mockResolveTranslations()),
}))

jest.mock('@open-mercato/telemetry', () => ({
  reportError: (...args: unknown[]) => mockReportError(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn((args: unknown) => mockSendEmail(args)),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn((...args: unknown[]) => mockEmitCustomerAccountsEvent(...args)),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/emails/CustomerSignupVerificationEmail', () => ({
  __esModule: true,
  default: jest.fn(() => '<verification-email />'),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/emails/CustomerExistingAccountEmail', () => ({
  __esModule: true,
  default: jest.fn(() => '<existing-account-email />'),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const existingUserId = '33333333-3333-4333-8333-333333333333'
const newUserId = '44444444-4444-4444-8444-444444444444'
const defaultRoleId = '55555555-5555-4555-8555-555555555555'

function makeRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/customer_accounts/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/customer_accounts/signup', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRateLimiterService = null
    mockCheckAuthRateLimit.mockResolvedValue({ error: null })
    mockResolveTranslations.mockReturnValue({
      translate: (_key: string, fallback: string) => fallback,
    })
    mockSendEmail.mockResolvedValue(undefined)
    mockFindByEmail.mockResolvedValue(null)
    mockCreateEmailVerification.mockResolvedValue('verification-token')
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
    mockFindOneRole.mockReset().mockResolvedValue(null)
    mockProvisionDefaults.mockResolvedValue(undefined)
    mockFindOneOrganization.mockResolvedValue({ id: organizationId, tenant: { id: tenantId } })
    mockCreate.mockReturnValue({ id: 'user-role-link' })
    mockFlush.mockResolvedValue(undefined)
    mockPersist.mockImplementation(() => ({ flush: mockFlush }))
    mockExecute.mockResolvedValue([{ slug: 'acme' }])
    mockCreateUser.mockResolvedValue({
      id: newUserId,
      email: 'new@example.com',
      displayName: 'New User',
      passwordHash: null,
      createdAt: new Date(),
    })
    mockPasswordHash.mockResolvedValue('discarded-password-hash')
    mockEqualizeTiming.mockResolvedValue(undefined)
  })

  test.each(['bcrypt', 'argon2id'] as const)(
    'returns 202 for an existing email and equalizes timing with the configured %s hasher',
    async (algorithm) => {
      mockPasswordHasher.algorithm = algorithm
      mockFindByEmail.mockResolvedValueOnce({
        id: existingUserId,
        email: 'existing@example.com',
        displayName: 'Existing User',
      })

      const res = await POST(makeRequest({
        email: 'existing@example.com',
        password: 'Secret12345!',
        displayName: 'Probe User',
        tenantId,
        organizationId,
      }))
      const body = await res.json()

      expect(res.status).toBe(202)
      expect(body).toEqual({ ok: true })
      expect(mockCreateUser).not.toHaveBeenCalled()
      expect(mockCreateEmailVerification).not.toHaveBeenCalled()
      expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      expect(mockEqualizeTiming).toHaveBeenCalledTimes(1)
      expect(mockEqualizeTiming).toHaveBeenCalledWith('Secret12345!')
      expect(mockPasswordHash).not.toHaveBeenCalled()
    },
  )

  test('returns 202 for a new email and creates the account flow', async () => {
    mockFindOneRole.mockResolvedValueOnce({
      id: defaultRoleId,
      isDefault: true,
    })

    const res = await POST(makeRequest({
      email: 'new@example.com',
      displayName: 'New User',
      tenantId,
      organizationId,
    }))
    const body = await res.json()

    expect(res.status).toBe(202)
    expect(body).toEqual({ ok: true })
    expect(mockCreateUser).toHaveBeenCalledWith(
      'new@example.com',
      null,
      'New User',
      { tenantId, organizationId },
    )
    expect(mockFindOneRole).toHaveBeenCalledWith(expect.any(Function), {
      tenantId,
      organizationId,
      isDefault: true,
      deletedAt: null,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    expect(mockCreate).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({
      role: expect.objectContaining({ id: defaultRoleId }),
    }))
    expect(mockProvisionDefaults).not.toHaveBeenCalled()
    expect(mockCreateEmailVerification).toHaveBeenCalledWith(newUserId, tenantId, expect.any(Date), mockEm)
    expect(mockPersist).toHaveBeenCalledWith(expect.objectContaining({ id: newUserId, passwordHash: null }))
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith('customer_accounts.user.created', {
      id: newUserId,
      email: 'new@example.com',
      tenantId,
      organizationId,
      emailVerified: false,
    })
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockEqualizeTiming).toHaveBeenCalledTimes(1)
    expect(mockPasswordHash).not.toHaveBeenCalled()
  })
  test('provisions and assigns the organization default when signup arrives before setup', async () => {
    const role = { id: defaultRoleId, isDefault: true, organizationId }
    mockFindOneRole.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(role)

    const result = await POST(makeRequest({ email: 'new@example.com', displayName: 'New User', tenantId, organizationId }))

    expect(result.status).toBe(202)
    expect(mockProvisionDefaults).toHaveBeenCalledWith(mockEm, { tenantId, organizationId })
    expect(mockFindOneRole).toHaveBeenNthCalledWith(3, expect.any(Function), {
      tenantId,
      organizationId,
      isDefault: true,
      deletedAt: null,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    expect(mockCreate).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ role }))
  })

  test.each([
    ['unmarked', null],
    ['retired', new Date('2026-01-01')],
  ])('does not assign or provision a role when the local Buyer is %s', async (_state, deletedAt) => {
    mockFindOneRole.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: defaultRoleId, isDefault: false, deletedAt })

    const result = await POST(makeRequest({ email: 'new@example.com', displayName: 'New User', tenantId, organizationId }))

    expect(result.status).toBe(202)
    expect(mockFindOneRole).toHaveBeenNthCalledWith(2, expect.any(Function), {
      tenantId,
      organizationId,
      slug: { $in: ['buyer', `buyer:${organizationId}`] },
    })
    expect(mockProvisionDefaults).not.toHaveBeenCalled()
    expect(mockCreate).not.toHaveBeenCalled()
  })

  test('does not create a tenant continuation for a mismatched persisted organization binding', async () => {
    mockExecute.mockResolvedValue([])
    const response = await POST(makeRequest({ email: 'new@example.com', password: 'Secret12345!', displayName: 'New User', tenantId, organizationId }))
    expect(response.status).toBe(400)
    expect(mockRunDatabaseContext).not.toHaveBeenCalled()
    expect(mockCreateUser).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })

  test('keeps the verified tenant continuation alive until signup subscribers finish', async () => {
    let releaseEvent: () => void = () => undefined
    let eventStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => { eventStarted = resolve })
    mockEmitCustomerAccountsEvent.mockImplementation(() => {
      eventStarted()
      return new Promise<void>((resolve) => { releaseEvent = resolve })
    })
    let completed = false
    const response = POST(makeRequest({ email: 'new@example.com', password: 'Secret12345!', displayName: 'New User', tenantId, organizationId })).then((value) => { completed = true; return value })
    await started
    expect(completed).toBe(false)
    expect(mockRunDatabaseContext).toHaveBeenCalledWith({ kind: 'tenant', tenantId, source: 'public-token', operation: 'customer-signup' }, expect.any(Function))
    releaseEvent()
    expect((await response).status).toBe(202)
  })


  test('releases the email from an expired same-organization pending registration', async () => {
    mockFindByEmail.mockResolvedValueOnce({
      id: existingUserId,
      organizationId,
      isActive: true,
      emailVerifiedAt: null,
      lastLoginAt: null,
      createdAt: new Date(0),
    })
    mockNativeUpdate.mockResolvedValueOnce(1)

    const res = await POST(makeRequest({
      email: 'new@example.com', password: 'Secret12345!', displayName: 'New User', tenantId, organizationId,
    }))
    expect(res.status).toBe(202)
    expect(mockNativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: existingUserId, tenantId, organizationId, emailVerifiedAt: null, lastLoginAt: null }),
      expect.objectContaining({ isActive: false, passwordHash: null, deletedAt: expect.any(Date) }),
    )
    expect(mockCreateEmailVerification).toHaveBeenCalledWith(newUserId, tenantId, expect.any(Date), mockEm)
  })

  describe('during a tenant key outage (D34)', () => {
    const originalEnv = { ...process.env }
    const keyBytes = Buffer.alloc(32, 5).toString('base64')

    function useEncryption(keyAvailable: boolean) {
      const kms: KmsService = {
        isHealthy: () => keyAvailable,
        getTenantDek: async (keyId: string) => (keyAvailable ? { tenantId: keyId, key: keyBytes, fetchedAt: Date.now() } : null),
        createTenantDek: async (keyId: string) => (keyAvailable ? { tenantId: keyId, key: keyBytes, fetchedAt: Date.now() } : null),
        getCachedTenantDek: () => null,
      }
      mockEncryptionService = new TenantDataEncryptionService({ execute: async () => [] } as never, { kms, isolatedKeyCache: true })
    }

    async function signup(email: string) {
      const res = await POST(makeRequest({ email, displayName: 'Probe User', tenantId, organizationId }))
      return { status: res.status, body: await res.json() }
    }

    function existingEmail() {
      mockFindByEmail.mockImplementation(async (email: string) =>
        email === 'existing@example.com' ? { id: existingUserId, email, displayName: 'Existing User' } : null,
      )
    }

    beforeEach(() => {
      process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'yes' }
      delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
      delete process.env.OM_KMS_DRIVER
      existingEmail()
    })

    afterEach(() => {
      mockEncryptionService = null
      process.env = { ...originalEnv }
    })

    test('an existing and a new e-mail get the same generic error, without an account lookup', async () => {
      useEncryption(false)

      const existing = await signup('existing@example.com')
      const created = await signup('new@example.com')

      expect(existing).toEqual(created)
      expect(existing.status).toBe(500)
      expect(existing.body).toEqual({ ok: false, error: 'An error occurred. Please try again.' })
      expect(existing.body).not.toHaveProperty('code')
      expect(JSON.stringify(existing.body)).not.toContain('ENCRYPTION_UNAVAILABLE')
      expect(mockFindByEmail).not.toHaveBeenCalled()
      expect(mockCreateUser).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(mockReportError).toHaveBeenCalledTimes(2)
      expect(mockReportError).toHaveBeenCalledWith(
        expect.objectContaining({ status: 503 }),
        expect.objectContaining({ module: 'auth', code: 'auth.encryption_unavailable', attributes: { scope: 'customer_accounts.signup' } }),
      )
      expect(mockLoggerError).toHaveBeenCalledWith(
        'Unhandled auth route error',
        expect.objectContaining({ scope: 'customer_accounts.signup', err: expect.objectContaining({ status: 503 }) }),
      )
    })

    test('signup proceeds when the key is available', async () => {
      useEncryption(true)

      expect(await signup('existing@example.com')).toEqual({ status: 202, body: { ok: true } })
      expect(await signup('new@example.com')).toEqual({ status: 202, body: { ok: true } })
      expect(mockCreateUser).toHaveBeenCalledTimes(1)
    })

    test('signup proceeds under the plaintext policy', async () => {
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
      useEncryption(false)

      expect(await signup('new@example.com')).toEqual({ status: 202, body: { ok: true } })
      expect(mockCreateUser).toHaveBeenCalledTimes(1)
    })

    test('signup proceeds with encryption off', async () => {
      process.env.TENANT_DATA_ENCRYPTION = 'no'
      useEncryption(false)

      expect(await signup('new@example.com')).toEqual({ status: 202, body: { ok: true } })
      expect(mockReportError).not.toHaveBeenCalled()
    })
  })

  describe('hourly per-recipient signup email budget (#14634)', () => {
    const originalEnv = { ...process.env }

    beforeEach(() => {
      process.env = {
        ...originalEnv,
        OM_INTEGRATION_TEST: 'false',
        RATE_LIMIT_ENABLED: 'true',
        RATE_LIMIT_STRATEGY: 'memory',
      }
      delete process.env.OM_RATE_LIMIT_PROVIDER
    })

    afterEach(() => {
      mockRateLimiterService = null
      process.env = { ...originalEnv }
    })

    test('returns 202 without lookup, account creation, or sendEmail once exhausted for both existing and new addresses', async () => {
      const service = new RateLimiterService({
        enabled: true,
        strategy: 'memory',
        keyPrefix: 'signup-route-budget-test',
        trustProxyDepth: 1,
      })
      mockRateLimiterService = service
      try {
        const existingAddress = 'existing-capped@example.com'
        const newAddress = 'new-capped@example.com'

        // Exhaust the hourly signup budget for both addresses.
        mockFindByEmail.mockImplementation(async (email: string) =>
          email === existingAddress
            ? { id: existingUserId, email, organizationId, displayName: 'Existing User' }
            : null,
        )
        for (let i = 0; i < customerSignupEmailBudgetConfig.points; i += 1) {
          const existingRes = await POST(makeRequest({
            email: existingAddress,
            displayName: 'Probe Existing',
            tenantId,
            organizationId,
          }))
          expect(existingRes.status).toBe(202)
          expect(await existingRes.json()).toEqual({ ok: true })
        }
        // Exhaust budget for newAddress via existing-like or repeat calls, then verify a fresh lookup-less call creates nothing.
        for (let i = 0; i < customerSignupEmailBudgetConfig.points; i += 1) {
          const newRes = await POST(makeRequest({
            email: newAddress,
            displayName: 'Probe New',
            tenantId,
            organizationId,
          }))
          expect(newRes.status).toBe(202)
          expect(await newRes.json()).toEqual({ ok: true })
        }

        jest.clearAllMocks()
        mockFindByEmail.mockImplementation(async (email: string) =>
          email === existingAddress
            ? { id: existingUserId, email, organizationId, displayName: 'Existing User' }
            : null,
        )

        const blockedExisting = await POST(makeRequest({
          email: existingAddress,
          displayName: 'Blocked Existing',
          tenantId,
          organizationId,
        }))
        const blockedNew = await POST(makeRequest({
          email: newAddress,
          displayName: 'Blocked New',
          tenantId,
          organizationId,
        }))

        expect(blockedExisting.status).toBe(202)
        expect(await blockedExisting.json()).toEqual({ ok: true })
        expect(blockedNew.status).toBe(202)
        expect(await blockedNew.json()).toEqual({ ok: true })
        expect(mockFindByEmail).not.toHaveBeenCalled()
        expect(mockCreateUser).not.toHaveBeenCalled()
        expect(mockCreateEmailVerification).not.toHaveBeenCalled()
        expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
        expect(mockSendEmail).not.toHaveBeenCalled()
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          'Customer signup email budget exhausted',
          expect.objectContaining({
            code: 'customer_accounts.signup_email_budget_exhausted',
            tenantId,
          }),
        )

        // A different recipient in the same tenant is unaffected and still sends an email.
        const freshRes = await POST(makeRequest({
          email: 'other-recipient@example.com',
          displayName: 'Fresh Recipient',
          tenantId,
          organizationId,
        }))
        expect(freshRes.status).toBe(202)
        expect(mockCreateUser).toHaveBeenCalledTimes(1)
        expect(mockSendEmail).toHaveBeenCalledTimes(1)
      } finally {
        await service.destroy()
      }
    })

    test('fails closed with identical 503 for existing and new addresses when required shared counter is degraded', async () => {
      const degradedConsume = jest.fn().mockResolvedValue({
        allowed: true,
        remainingPoints: 5,
        msBeforeNext: 0,
        consumedPoints: 0,
        degraded: true,
      })
      mockRateLimiterService = { consume: degradedConsume, sharedEnabled: true }
      mockFindByEmail.mockImplementation(async (email: string) =>
        email === 'existing@example.com'
          ? { id: existingUserId, email, organizationId, displayName: 'Existing User' }
          : null,
      )

      const existingRes = await POST(makeRequest({
        email: 'existing@example.com',
        displayName: 'Existing Probe',
        tenantId,
        organizationId,
      }))
      const newRes = await POST(makeRequest({
        email: 'new@example.com',
        displayName: 'New Probe',
        tenantId,
        organizationId,
      }))

      const existingBody = await existingRes.json()
      const newBody = await newRes.json()
      expect(existingRes.status).toBe(503)
      expect(newRes.status).toBe(503)
      expect(existingBody).toEqual({ ok: false, error: 'Service temporarily unavailable. Please try again later.' })
      expect(newBody).toEqual(existingBody)
      expect(mockFindByEmail).not.toHaveBeenCalled()
      expect(mockCreateUser).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(mockLoggerError).toHaveBeenCalledWith(
        'Customer signup email budget unavailable',
        expect.objectContaining({
          code: 'customer_accounts.signup_email_budget_unavailable',
          tenantId,
        }),
      )
      expect(mockReportTelemetryError).toHaveBeenCalledTimes(2)
      expect(mockReportTelemetryError).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'CustomerAuthLinkEmailBudgetUnavailableError' }),
        expect.objectContaining({
          module: 'customer_accounts',
          code: 'customer_accounts.signup_email_budget_unavailable',
          attributes: { scope: 'customer_accounts.signup', tenantId },
        }),
      )
    })
  })
})
