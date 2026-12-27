/** @jest-environment node */
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const mockFindByEmail = jest.fn()
const mockIncrementFailedAttempts = jest.fn(async () => undefined)
const mockLoggerError = jest.fn()
const mockReportError = jest.fn()
const mockEqualizeTiming = jest.fn(async () => undefined)
const tenantId = '11111111-1111-4111-8111-111111111111'

jest.mock('@open-mercato/telemetry', () => ({
  reportError: (...args: unknown[]) => mockReportError(...args),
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

jest.mock('@open-mercato/shared/lib/auth/passwordHasher', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/auth/passwordHasher'),
  getPasswordHasher: () => ({ equalizeTiming: mockEqualizeTiming }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    dispose: async () => undefined,
    resolve: (name: string) => (
      name === 'customerUserService'
        ? { findByEmail: mockFindByEmail, incrementFailedAttempts: mockIncrementFailedAttempts }
        : null
    ),
  })),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tenantEligibility', () => ({
  isCustomerTenantActive: jest.fn(async () => true),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/rateLimiter', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  resetAuthRateLimit: jest.fn(),
  customerLoginRateLimitConfig: {},
  customerLoginIpRateLimitConfig: {},
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext', () => ({
  resolveTenantContext: jest.fn(async () => ({ tenantId })),
  TenantResolutionError: class TenantResolutionError extends Error {},
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))

const { POST } = require('@open-mercato/core/modules/customer_accounts/api/login')

function loginRequest(email: string) {
  return new Request('http://localhost/api/customer_accounts/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'Secret123!', tenantId }),
  })
}

describe('POST /api/customer_accounts/login — no tenant encryption key (D45)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('answers the generic 500 with no code when the account lookup has no key', async () => {
    mockFindByEmail.mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 30 }))

    const response = await POST(loginRequest('existing@example.com'))

    expect(response.status).toBe(500)
    expect(response.headers.get('Retry-After')).toBeNull()
    const body = await response.json()
    expect(body).toEqual({ ok: false, error: 'An error occurred. Please try again.' })
    expect(body).not.toHaveProperty('code')
    expect(JSON.stringify(body)).not.toMatch(/ENCRYPTION_UNAVAILABLE/)
  })

  test('logs the cause and reports it with the encryption code', async () => {
    const cause = new EncryptionUnavailableError({ retryAfterSeconds: 30 })
    mockFindByEmail.mockRejectedValue(cause)

    await POST(loginRequest('existing@example.com'))

    expect(mockLoggerError).toHaveBeenCalledWith(
      'Unhandled auth route error',
      expect.objectContaining({ scope: 'customer_accounts.login', err: cause }),
    )
    expect(mockReportError).toHaveBeenCalledWith(cause, expect.objectContaining({ module: 'auth', code: 'auth.encryption_unavailable' }))
  })

  test('an unknown account still gets the generic 401 (D43)', async () => {
    mockFindByEmail.mockResolvedValue(null)

    const response = await POST(loginRequest('unknown@example.com'))

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('any other failure keeps propagating', async () => {
    const cause = new Error('connect ECONNREFUSED')
    mockFindByEmail.mockRejectedValue(cause)

    await expect(POST(loginRequest('existing@example.com'))).rejects.toBe(cause)
    expect(mockReportError).not.toHaveBeenCalled()
  })
})
