/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'

let mockRateLimiterService: RateLimiterService | null = null
const mockResolveTenantContext = jest.fn()
const mockFindByEmail = jest.fn()
const mockVerifyPassword = jest.fn()
const mockCheckLockout = jest.fn()
const mockIncrementFailedAttempts = jest.fn()
const mockResetFailedAttemptsUnlessLocked = jest.fn()
const mockUpdateLastLoginAt = jest.fn()
const mockIsCustomerTenantActive = jest.fn()
const mockIssueCustomerSessionResponse = jest.fn()
const mockEmitCustomerAccountsEvent = jest.fn()

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: () => mockRateLimiterService,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  })),
}))

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  runWithDatabaseExecutionContext: jest.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
}))

jest.mock('@open-mercato/shared/lib/auth/passwordHasher', () => ({
  getPasswordHasher: jest.fn(() => ({ equalizeTiming: jest.fn(async () => undefined) })),
  isPasswordHasherBusyError: jest.fn(() => false),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext', () => ({
  resolveTenantContext: (...args: unknown[]) => mockResolveTenantContext(...args),
  TenantResolutionError: class TenantResolutionError extends Error {
    status: number
    constructor(message: string, status = 400) {
      super(message)
      this.status = status
    }
  },
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/portalAccess', () => ({
  requireCustomerPortalEnabled: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tenantEligibility', () => ({
  isCustomerTenantActive: (...args: unknown[]) => mockIsCustomerTenantActive(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/secondFactorGateConsult', () => ({
  consultCustomerSecondFactorGate: jest.fn(async () => null),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/sessionIssuance', () => ({
  issueCustomerSessionResponse: (...args: unknown[]) => mockIssueCustomerSessionResponse(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/sessionEligibility', () => ({
  captureCustomerPasswordSessionProof: jest.fn(() => ({ proof: true })),
  isCustomerSessionRejectedError: jest.fn(() => false),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmitCustomerAccountsEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: jest.fn((name: string) => {
      if (name === 'customerUserService') {
        return {
          findByEmail: (...args: unknown[]) => mockFindByEmail(...args),
          verifyPassword: (...args: unknown[]) => mockVerifyPassword(...args),
          checkLockout: (...args: unknown[]) => mockCheckLockout(...args),
          incrementFailedAttempts: (...args: unknown[]) => mockIncrementFailedAttempts(...args),
          resetFailedAttemptsUnlessLocked: (...args: unknown[]) => mockResetFailedAttemptsUnlessLocked(...args),
          updateLastLoginAt: (...args: unknown[]) => mockUpdateLastLoginAt(...args),
        }
      }
      if (name === 'em') return {}
      return null
    }),
    dispose: jest.fn(async () => undefined),
  })),
}))

import { NextResponse } from 'next/server'
import { POST } from '@open-mercato/core/modules/customer_accounts/api/login'

describe('POST /api/customer_accounts/login — direct-mode lockout protection (#14949)', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  let originalEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    originalEnv = process.env
    process.env = {
      ...originalEnv,
      OM_INTEGRATION_TEST: 'false',
      OM_TEST_AUTH_RATE_LIMIT_MODE: '',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_DIRECT_MODE_SLOWDOWN_MS: '0',
    }
    jest.clearAllMocks()
    mockRateLimiterService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: `portal-login-depth0-${randomUUID()}`,
      trustProxyDepth: 0,
    })
    mockResolveTenantContext.mockResolvedValue({ tenantId })
    mockIsCustomerTenantActive.mockResolvedValue(true)
    mockCheckLockout.mockReturnValue(false)
    mockIncrementFailedAttempts.mockResolvedValue(undefined)
    mockResetFailedAttemptsUnlessLocked.mockResolvedValue(true)
    mockUpdateLastLoginAt.mockResolvedValue(undefined)
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
    mockIssueCustomerSessionResponse.mockImplementation(async ({ onSessionCreated }: { onSessionCreated?: () => Promise<void> }) => {
      if (onSessionCreated) await onSessionCreated()
      return NextResponse.json({ ok: true })
    })
  })

  afterEach(async () => {
    await mockRateLimiterService?.destroy()
    mockRateLimiterService = null
    process.env = originalEnv
  })

  function submitPortalLogin(email: string, password: string) {
    return POST(new Request('http://localhost/api/customer_accounts/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, tenantId }),
    }))
  }

  test('26 invented-email attempts do not lock out a legitimate portal user, while 5 wrong attempts on one email still return 429 pre-auth', async () => {
    const legitEmail = `portal-legit-${randomUUID()}@example.test`
    const legitUser = {
      id: '22222222-2222-4222-8222-222222222222',
      email: legitEmail,
      isActive: true,
      passwordHash: '$2a$10$hash',
      emailVerifiedAt: new Date(),
      tenantId,
      organizationId: null,
    }
    mockFindByEmail.mockImplementation(async (email: string) => (email === legitEmail ? legitUser : null))
    mockVerifyPassword.mockImplementation(async (_user: unknown, password: string) => password === 'correct-password')

    // Stranger floods portal login with 26 distinct invented emails (exceeding CUSTOMER_LOGIN_IP=20)
    for (let i = 0; i < 26; i += 1) {
      const res = await submitPortalLogin(`invented-portal-${i}-${randomUUID()}@example.invalid`, 'wrong-password')
      expect(res.status).toBe(401)
    }

    // Legitimate portal user on a fresh browser is NOT locked out and signs in with 200
    const legitRes = await submitPortalLogin(legitEmail, 'correct-password')
    expect(legitRes.status).toBe(200)

    // Brute force against a single portal email still blocks attempt #6 pre-auth with 429
    const targetEmail = `portal-target-${randomUUID()}@example.test`
    for (let i = 0; i < 5; i += 1) {
      expect((await submitPortalLogin(targetEmail, `wrong-${i}`)).status).toBe(401)
    }
    mockFindByEmail.mockClear()
    const sixth = await submitPortalLogin(targetEmail, 'correct-password')
    expect(sixth.status).toBe(429)
    expect(sixth.headers.get('X-RateLimit-Limit')).toBe('5')
    expect(mockFindByEmail).not.toHaveBeenCalled()
  })
})
