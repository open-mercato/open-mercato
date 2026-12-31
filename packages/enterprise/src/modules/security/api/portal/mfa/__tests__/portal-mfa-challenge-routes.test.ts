import { resolveCustomerSecondFactorGate } from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { signAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import {
  PORTAL_MFA_PENDING_COOKIE,
  signPortalMfaPendingToken,
  verifyPortalMfaPendingToken,
  type PortalMfaPendingClaims,
} from '../../../../lib/portal-mfa-pending'
import { readSecurityModuleConfig } from '../../../../lib/security-config'
import { PortalMfaGate } from '../../../../services/PortalMfaGate'
import { GET as getChallenge, metadata as challengeMetadata } from '../challenge/route'
import { POST as prepareChallenge, metadata as prepareMetadata } from '../prepare/route'
import { POST as verifyChallenge, metadata as verifyMetadata } from '../verify/route'
import { POST as verifyRecovery, metadata as recoveryMetadata } from '../recovery/route'
import { GET as getProviders } from '../providers/route'
import { POST as setupProvider, PUT as confirmProvider } from '../provider/[providername]/route'
import { isPortalChallengeRevoked } from '../_pending'

const mockFailureLimiter = {
  recordFailure: jest.fn(async () => undefined),
  isExhausted: jest.fn(async () => false),
  reset: jest.fn(async () => undefined),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: jest.fn(),
  readCookieFromHeader: (header: string | null | undefined, name: string) => {
    if (!header) return undefined
    const match = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))
    return match ? match.slice(name.length + 1) : undefined
  },
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  runWithDatabaseExecutionContext: jest.fn((_context: unknown, callback: () => unknown) => callback()),
}))

jest.mock('../../../../lib/portal-mfa-failure-limiter', () => ({
  createPortalMfaFailureLimiter: () => mockFailureLimiter,
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG_ID = '99999999-9999-4999-8999-999999999999'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const CHALLENGE_ID = '55555555-5555-4555-8555-555555555555'
const ENROLL_CHALLENGE_ID = '66666666-6666-4666-8666-666666666667'
const MAX_ATTEMPTS = readSecurityModuleConfig().mfa.maxAttempts

type ChallengeRecord = {
  id: string
  userId: string
  tenantId: string
  organizationId: string | null
  step: 'challenge' | 'enroll'
  attempts: number
  createdAt: Date
  expiresAt: Date
  verifiedAt: Date | null
}

type HarnessOptions = {
  challenge?: Partial<ChallengeRecord> | null
  methods?: Array<{ id: string; type: string; tenantId: string; lastUsedAt: Date | null }>
  recoveryCodesRemaining?: number
  customerAccountsAvailable?: boolean
  userActive?: boolean
  userOrganizationId?: string
  sessionsRevokedAt?: Date | null
  verifyResult?: boolean | Error
  attemptsAfterFailure?: number
  recoveryOutcome?: 'verified' | 'invalid' | 'exhausted' | 'gone'
  markResult?: boolean
  lockAcquired?: boolean
  policy?: { isEnforced: boolean; allowedMethods: string[] | null; enforcementDeadline: Date | null }
  secondFactorGate?: unknown
}

class FakeMfaVerificationServiceError extends Error {
  constructor(message: string, public readonly statusCode: number) {
    super(message)
    this.name = 'MfaVerificationServiceError'
  }
}

function buildChallenge(overrides: Partial<ChallengeRecord> = {}): ChallengeRecord {
  return {
    id: CHALLENGE_ID,
    userId: CUSTOMER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    step: 'challenge',
    attempts: 0,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    verifiedAt: null,
    ...overrides,
  }
}

function createHarness(options: HarnessOptions = {}) {
  const challenge = options.challenge === null ? null : buildChallenge(options.challenge ?? {})
  const customerUser = {
    id: CUSTOMER_ID,
    email: 'customer@example.test',
    displayName: 'Customer',
    emailVerifiedAt: new Date('2026-11-01T00:00:00.000Z'),
    tenantId: TENANT_ID,
    organizationId: options.userOrganizationId ?? ORG_ID,
    isActive: true,
    sessionsRevokedAt: options.sessionsRevokedAt ?? null,
  }
  const sessionService = {
    createSession: jest.fn(async () => ({ rawToken: 'raw-session-token', jwt: 'customer-jwt', session: { id: 'session-1' } })),
    findByToken: jest.fn(async () => null),
    revokeOtherUserSessions: jest.fn(async () => undefined),
  }
  const rbacService = {
    userHasAllFeatures: jest.fn(async () => false),
    getEffectiveFeatures: jest.fn(async () => ['portal.account.manage']),
  }
  const available = options.customerAccountsAvailable ?? true
  const loadActiveUser = jest.fn(async (id: string, tenantId: string) => (
    (options.userActive ?? true) && id === CUSTOMER_ID && tenantId === TENANT_ID ? customerUser : null
  ))
  const resolver = {
    isAvailable: jest.fn(() => available),
    getRbacService: jest.fn(() => (available ? rbacService : null)),
    getUserService: jest.fn(() => ({ verifyPassword: jest.fn(async () => false) })),
    getSessionService: jest.fn(() => sessionService),
    resolve: jest.fn(async () => ({ id: CUSTOMER_ID, email: 'customer@example.test', tenantId: TENANT_ID, organizationId: ORG_ID })),
    loadActiveUser,
  }
  const methods = options.methods ?? [
    { id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: new Date('2026-11-01T00:00:00.000Z') },
    { id: 'method-passkey', type: 'passkey', tenantId: TENANT_ID, lastUsedAt: new Date('2026-11-20T00:00:00.000Z') },
  ]
  const mfaService = {
    getUserMethods: jest.fn(async () => methods),
    getAvailableProviders: jest.fn(async () => [
      { type: 'totp', label: 'Authenticator app', icon: 'smartphone', allowMultiple: false },
      { type: 'passkey', label: 'Passkey', icon: 'key', allowMultiple: true },
      { type: 'otp_email', label: 'Email code', icon: 'mail', allowMultiple: false },
    ]),
    getProviderDisplays: jest.fn((_audience: string, allowedMethods: string[] | null) => [
      { type: 'totp', label: 'Authenticator app', icon: 'smartphone', allowMultiple: false },
      { type: 'passkey', label: 'Passkey', icon: 'key', allowMultiple: true },
    ].filter(({ type }) => allowedMethods === null || allowedMethods.includes(type))),
    countRemainingRecoveryCodes: jest.fn(async () => options.recoveryCodesRemaining ?? 5),
    setupMethod: jest.fn(async () => ({ setupId: 'setup-1', clientData: { secret: 'synthetic' } })),
    confirmMethod: jest.fn(async () => ({})),
    generateRecoveryCodes: jest.fn(async () => ['AAAAA11111', 'BBBBB22222']),
  }
  let currentChallenge = challenge
  const mfaVerificationService = {
    getChallengeForPrincipal: jest.fn(async () => currentChallenge),
    prepareChallenge: jest.fn(async () => ({ clientData: { allowCredentials: [] } })),
    verifyChallenge: jest.fn(async () => {
      if (options.verifyResult instanceof Error) throw options.verifyResult
      const verified = options.verifyResult ?? true
      if (!verified && currentChallenge) {
        currentChallenge = { ...currentChallenge, attempts: options.attemptsAfterFailure ?? currentChallenge.attempts + 1 }
      }
      return verified
    }),
    verifyRecoveryCodeForChallenge: jest.fn(async () => {
      const outcome = options.recoveryOutcome ?? 'verified'
      if (outcome === 'invalid') return { status: 'invalid', attemptsRemaining: MAX_ATTEMPTS - 1 }
      if (outcome === 'exhausted') return { status: 'invalid', attemptsRemaining: 0 }
      return { status: outcome }
    }),
    markChallengeVerified: jest.fn(async () => options.markResult ?? true),
    releaseChallengeClaim: jest.fn(async () => undefined),
    expirePendingEnrollmentChallenges: jest.fn(async () => 0),
    runWithEnrollmentConfirmationLock: jest.fn(async (_principal: unknown, _tenantId: string, work: () => Promise<unknown>) => (
      options.lockAcquired === false
        ? { acquired: false as const }
        : { acquired: true as const, value: await work() }
    )),
    createChallenge: jest.fn(async () => ({
      challengeId: ENROLL_CHALLENGE_ID,
      availableMethods: [{ type: 'passkey', label: 'Passkey', icon: 'key' }],
    })),
  }
  const mfaEnforcementService = {
    resolveEffectivePolicy: jest.fn(async () => options.policy ?? { isEnforced: true, allowedMethods: ['totp', 'passkey'], enforcementDeadline: null }),
  }
  const mfaProviderRegistry = {
    listForAudience: jest.fn(() => [
      { type: 'totp', label: 'Authenticator app', icon: 'smartphone' },
      { type: 'passkey', label: 'Passkey', icon: 'key' },
    ]),
  }

  const services: Record<string, unknown> = {
    customerMfaPrincipalResolver: resolver,
    mfaService,
    mfaVerificationService,
    mfaEnforcementService,
    mfaProviderRegistry,
    customerAuthSecondFactorGate: options.secondFactorGate ?? new PortalMfaGate(
      mfaService as ConstructorParameters<typeof PortalMfaGate>[0],
      mfaVerificationService as ConstructorParameters<typeof PortalMfaGate>[1],
      mfaEnforcementService as ConstructorParameters<typeof PortalMfaGate>[2],
      resolver as ConstructorParameters<typeof PortalMfaGate>[3],
    ),
  }
  const container = {
    resolve: jest.fn((key: string, resolveOptions?: { allowUnregistered?: boolean }) => {
      if (key in services) return services[key]
      if (resolveOptions?.allowUnregistered) return undefined
      throw new Error(`Unexpected dependency: ${key}`)
    }),
  }
  jest.mocked(createRequestContainer).mockResolvedValue(container as never)
  jest.mocked(getCustomerAuthFromRequest).mockResolvedValue(null)

  return { resolver, sessionService, rbacService, mfaService, mfaVerificationService, mfaEnforcementService, mfaProviderRegistry, loadActiveUser }
}

function pendingClaims(overrides: Partial<PortalMfaPendingClaims> = {}): PortalMfaPendingClaims {
  return {
    sub: CUSTOMER_ID,
    tenantId: TENANT_ID,
    orgId: ORG_ID,
    challengeId: CHALLENGE_ID,
    step: 'challenge',
    flow: 'password',
    orgSlug: 'acme',
    ...overrides,
  }
}

function pendingCookie(overrides: Partial<PortalMfaPendingClaims> = {}): string {
  return `${PORTAL_MFA_PENDING_COOKIE}=${signPortalMfaPendingToken(pendingClaims(overrides), 60_000)}`
}

function buildRequest(
  path: string,
  method: string,
  options: { body?: unknown; cookie?: string | null; headers?: Record<string, string> } = {},
): Request {
  const cookie = options.cookie === undefined ? pendingCookie() : options.cookie
  return new Request(`https://portal.example.test/api/security/portal/mfa${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
}

function providerParams(providername = 'totp') {
  return { params: Promise.resolve({ providername }) }
}

async function readBody(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>
}

function setCookieHeader(response: Response): string {
  return response.headers.get('set-cookie') ?? ''
}

const verifyBody = { challengeId: CHALLENGE_ID, methodType: 'totp', payload: { code: '123456' } }
const originalSecret = process.env.JWT_SECRET

beforeAll(() => {
  process.env.JWT_SECRET = 'portal-mfa-challenge-routes-secret-0123456789abcdef'
})

afterAll(() => {
  process.env.JWT_SECRET = originalSecret
})

beforeEach(() => {
  jest.clearAllMocks()
  jest.useRealTimers()
  mockFailureLimiter.isExhausted.mockResolvedValue(false)
  jest.mocked(checkAuthRateLimit).mockResolvedValue({ error: null, compoundKey: null })
})

describe('portal MFA challenge route metadata', () => {
  test('skips staff auth because the pending cookie is enforced by the handlers', () => {
    expect(challengeMetadata.GET).toEqual({ requireAuth: false })
    expect(prepareMetadata.POST).toEqual({ requireAuth: false })
    expect(verifyMetadata.POST).toEqual({ requireAuth: false })
    expect(recoveryMetadata.POST).toEqual({ requireAuth: false })
  })
})

describe('pending token authentication', () => {
  test('returns 401 when the pending cookie is missing', async () => {
    const harness = createHarness()

    const response = await getChallenge(buildRequest('/challenge', 'GET', { cookie: null }))

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await readBody(response)).toEqual({ ok: false, error: 'Your sign-in has expired. Please sign in again.' })
    expect(harness.mfaVerificationService.getChallengeForPrincipal).not.toHaveBeenCalled()
  })

  test('returns 401 when the pending cookie is tampered', async () => {
    createHarness()
    const token = signPortalMfaPendingToken(pendingClaims(), 60_000)
    const [header, , signature] = token.split('.')
    const forgedPayload = Buffer.from(JSON.stringify({ ...pendingClaims({ sub: '77777777-7777-4777-8777-777777777777' }), aud: 'customer_mfa_pending' }))
      .toString('base64url')

    const response = await getChallenge(buildRequest('/challenge', 'GET', {
      cookie: `${PORTAL_MFA_PENDING_COOKIE}=${header}.${forgedPayload}.${signature}`,
    }))

    expect(response.status).toBe(401)
  })

  test('returns 401 when the pending cookie has expired', async () => {
    createHarness()
    const cookie = `${PORTAL_MFA_PENDING_COOKIE}=${signPortalMfaPendingToken(pendingClaims(), 1_000)}`
    jest.useFakeTimers()
    jest.setSystemTime(Date.now() + 5 * 60 * 1000)

    const response = await getChallenge(buildRequest('/challenge', 'GET', { cookie }))

    expect(response.status).toBe(401)
  })

  test('rejects a backoffice mfa_pending staff token placed in the pending cookie', async () => {
    const harness = createHarness()
    const staffToken = signAudienceJwt('staff', { ...pendingClaims(), mfa_pending: true, mfa_verified: false }, 600)

    const response = await verifyChallenge(buildRequest('/verify', 'POST', {
      body: verifyBody,
      cookie: `${PORTAL_MFA_PENDING_COOKIE}=${staffToken}`,
    }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('rejects a customer session JWT placed in the pending cookie', async () => {
    const harness = createHarness()
    const customerToken = signAudienceJwt('customer', { ...pendingClaims(), sid: 'session-1', type: 'customer' }, 600)

    const response = await getChallenge(buildRequest('/challenge', 'GET', {
      cookie: `${PORTAL_MFA_PENDING_COOKIE}=${customerToken}`,
    }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.getChallengeForPrincipal).not.toHaveBeenCalled()
  })

  test('returns 404 when customer_accounts services are unavailable', async () => {
    createHarness({ customerAccountsAvailable: false })

    const response = await getChallenge(buildRequest('/challenge', 'GET'))

    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })

  test('returns a generic 401 when the customer user is no longer active', async () => {
    const harness = createHarness({ userActive: false })

    const response = await getChallenge(buildRequest('/challenge', 'GET'))

    expect(response.status).toBe(401)
    expect(await readBody(response)).toEqual({ ok: false, error: 'Your sign-in has expired. Please sign in again.' })
    expect(harness.mfaVerificationService.getChallengeForPrincipal).not.toHaveBeenCalled()
  })
})

describe('GET /portal/mfa/challenge', () => {
  test('returns every enrolled portal method (last used first) and the recovery-code flag', async () => {
    const harness = createHarness({ recoveryCodesRemaining: 3 })

    const response = await getChallenge(buildRequest('/challenge', 'GET'))

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await readBody(response)).toEqual({
      challengeId: CHALLENGE_ID,
      step: 'challenge',
      flow: 'password',
      availableMethods: [
        { type: 'passkey', label: 'Passkey', icon: 'key' },
        { type: 'totp', label: 'Authenticator app', icon: 'smartphone' },
      ],
      allowRecoveryCode: true,
    })
    expect(harness.mfaVerificationService.getChallengeForPrincipal).toHaveBeenCalledWith(
      CHALLENGE_ID,
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(harness.mfaProviderRegistry.listForAudience).toHaveBeenCalledWith('portal')
    expect(harness.mfaService.getAvailableProviders).not.toHaveBeenCalled()
  })

  test('keeps an enrolled method the portal policy no longer allows in the challenge', async () => {
    createHarness({
      methods: [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }],
      policy: { isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline: null },
    })

    const response = await getChallenge(buildRequest('/challenge', 'GET'))

    expect((await readBody(response)).availableMethods).toEqual([
      { type: 'totp', label: 'Authenticator app', icon: 'smartphone' },
    ])
  })

  test('hides the recovery-code option when no codes remain', async () => {
    createHarness({ recoveryCodesRemaining: 0 })

    const response = await getChallenge(buildRequest('/challenge', 'GET'))

    expect((await readBody(response)).allowRecoveryCode).toBe(false)
  })

  test('lists policy-allowed providers in the enrolment step', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [] })

    const response = await getChallenge(buildRequest('/challenge', 'GET', { cookie: pendingCookie({ step: 'enroll', flow: 'invitation' }) }))

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const body = await readBody(response)
    expect(body.step).toBe('enroll')
    expect(body.flow).toBe('invitation')
    expect(body.allowRecoveryCode).toBe(false)
    expect(body.availableMethods).toHaveLength(2)
    expect(harness.mfaService.getAvailableProviders).not.toHaveBeenCalled()
    expect(harness.mfaService.countRemainingRecoveryCodes).not.toHaveBeenCalled()
  })

  test.each([
    ['already verified', { verifiedAt: new Date() }],
    ['expired', { expiresAt: new Date(Date.now() - 1000) }],
    ['exhausted', { attempts: MAX_ATTEMPTS }],
  ])('returns 410 when the challenge is %s', async (_label, overrides) => {
    createHarness({ challenge: overrides })

    const response = await getChallenge(buildRequest('/challenge', 'GET'))

    expect(response.status).toBe(410)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect((await readBody(response)).ok).toBe(false)
  })

  test('returns 410 when an admin reset removed the open challenge', async () => {
    createHarness({ challenge: null })

    const response = await getChallenge(buildRequest('/challenge', 'GET'))

    expect(response.status).toBe(410)
  })

  test('returns 401 when the challenge belongs to a different organization than the token', async () => {
    createHarness({ challenge: { organizationId: OTHER_ORG_ID } })

    const response = await getChallenge(buildRequest('/challenge', 'GET'))

    expect(response.status).toBe(401)
  })
})

describe('POST /portal/mfa/prepare', () => {
  test('prepares the challenge scoped to the pending customer principal', async () => {
    const harness = createHarness()

    const response = await prepareChallenge(buildRequest('/prepare', 'POST', {
      body: { challengeId: CHALLENGE_ID, methodType: 'passkey' },
    }))

    expect(response.status).toBe(200)
    expect(await readBody(response)).toEqual({ ok: true, clientData: { allowCredentials: [] } })
    expect(harness.mfaVerificationService.prepareChallenge).toHaveBeenCalledWith(
      CHALLENGE_ID,
      'passkey',
      expect.objectContaining({ request: expect.any(Request) }),
      { userId: CUSTOMER_ID, principalType: 'customer_user' },
    )
  })

  test('rejects an enrolment-step pending token', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' } })

    const response = await prepareChallenge(buildRequest('/prepare', 'POST', {
      body: { challengeId: CHALLENGE_ID, methodType: 'totp' },
      cookie: pendingCookie({ step: 'enroll' }),
    }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.prepareChallenge).not.toHaveBeenCalled()
  })

  test('rejects cross-site requests', async () => {
    const harness = createHarness()

    const response = await prepareChallenge(buildRequest('/prepare', 'POST', {
      body: { challengeId: CHALLENGE_ID, methodType: 'totp' },
      headers: { 'sec-fetch-site': 'cross-site' },
    }))

    expect(response.status).toBe(403)
    expect(harness.mfaVerificationService.prepareChallenge).not.toHaveBeenCalled()
  })

  test('returns 400 for an invalid payload', async () => {
    createHarness()

    const response = await prepareChallenge(buildRequest('/prepare', 'POST', { body: { challengeId: CHALLENGE_ID } }))

    expect(response.status).toBe(400)
  })
})

describe('POST /portal/mfa/verify', () => {
  test('issues the customer session, clears the pending cookie and resets the failure limiter', async () => {
    const harness = createHarness()

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(200)
    expect(await readBody(response)).toEqual({
      ok: true,
      user: { id: CUSTOMER_ID, email: 'customer@example.test', displayName: 'Customer', emailVerified: true },
      resolvedFeatures: ['portal.account.manage'],
      redirect: '/acme/portal/dashboard',
    })
    expect(harness.mfaVerificationService.verifyChallenge).toHaveBeenCalledWith(
      CHALLENGE_ID,
      'totp',
      { code: '123456' },
      expect.objectContaining({ request: expect.any(Request) }),
      { userId: CUSTOMER_ID, principalType: 'customer_user' },
    )
    expect(harness.sessionService.createSession).toHaveBeenCalledTimes(1)
    expect(mockFailureLimiter.reset).toHaveBeenCalledWith({ tenantId: TENANT_ID, customerUserId: CUSTOMER_ID })
    expect(emitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.login.success',
      expect.objectContaining({ id: CUSTOMER_ID }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    const cookies = setCookieHeader(response)
    expect(cookies).toContain('customer_auth_token=customer-jwt')
    expect(cookies).toContain('customer_session_token=raw-session-token')
    expect(cookies).toMatch(/customer_mfa_pending=;[^,]*Path=\/api\/security\/portal\/mfa/)
    expect(cookies).toMatch(/customer_mfa_pending=;[^,]*Max-Age=0/)
  })

  test('issues the session under the tenant database execution context', async () => {
    const harness = createHarness()
    let createdInsideContext = false
    jest.mocked(runWithDatabaseExecutionContext).mockImplementationOnce((_context, callback) => {
      expect(harness.sessionService.createSession).not.toHaveBeenCalled()
      return Promise.resolve(callback()).then((result) => {
        createdInsideContext = harness.sessionService.createSession.mock.calls.length === 1
        return result
      }) as never
    })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(200)
    expect(runWithDatabaseExecutionContext).toHaveBeenCalledWith(
      { kind: 'tenant', tenantId: TENANT_ID, source: 'public-token', operation: 'customer-portal-mfa-sign-in' },
      expect.any(Function),
    )
    expect(createdInsideContext).toBe(true)
  })

  test('does not enter the tenant database context when the challenge fails', async () => {
    createHarness({ verifyResult: false })

    await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(runWithDatabaseExecutionContext).not.toHaveBeenCalled()
  })

  test('falls back to the slug-less portal dashboard redirect', async () => {
    createHarness()

    const response = await verifyChallenge(buildRequest('/verify', 'POST', {
      body: verifyBody,
      cookie: pendingCookie({ orgSlug: null }),
    }))

    expect((await readBody(response)).redirect).toBe('/portal/dashboard')
  })

  test('returns 401 with attemptsRemaining and records the failure on a wrong code', async () => {
    const harness = createHarness({ verifyResult: false })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(401)
    expect(await readBody(response)).toEqual({
      ok: false,
      error: 'Invalid MFA verification code.',
      attemptsRemaining: MAX_ATTEMPTS - 1,
    })
    expect(mockFailureLimiter.recordFailure).toHaveBeenCalledWith({ tenantId: TENANT_ID, customerUserId: CUSTOMER_ID })
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
    expect(setCookieHeader(response)).not.toContain('customer_auth_token')
  })

  test('returns 410 when the failed attempt exhausts the challenge', async () => {
    createHarness({ verifyResult: false, challenge: { attempts: MAX_ATTEMPTS - 1 } })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(410)
    expect(await readBody(response)).toEqual(expect.objectContaining({ ok: false, attemptsRemaining: 0 }))
  })

  test('returns 429 before verifying when the per-principal limiter is exhausted', async () => {
    const harness = createHarness()
    mockFailureLimiter.isExhausted.mockResolvedValue(true)

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(429)
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('returns 410 when the challenge is replayed after success', async () => {
    const harness = createHarness({ challenge: { verifiedAt: new Date() } })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(410)
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('returns 410 when a concurrent request consumed the challenge first', async () => {
    const harness = createHarness({ verifyResult: new FakeMfaVerificationServiceError('MFA challenge already verified', 400) })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(410)
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('returns 410 when an admin reset invalidated the challenge mid-flow', async () => {
    const harness = createHarness({ challenge: null })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(410)
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()
  })

  test('returns a generic 401 without a session when the user is deactivated after primary auth', async () => {
    const harness = createHarness()
    harness.loadActiveUser
      .mockImplementationOnce(async () => ({
        id: CUSTOMER_ID,
        email: 'customer@example.test',
        displayName: 'Customer',
        emailVerifiedAt: null,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        isActive: true,
      }))
      .mockImplementationOnce(async () => null)

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(401)
    expect(await readBody(response)).toEqual({ ok: false, error: 'Your sign-in has expired. Please sign in again.' })
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
    expect(mockFailureLimiter.reset).not.toHaveBeenCalled()
  })

  test('returns a generic 401 when the user now belongs to another organization', async () => {
    const harness = createHarness({ userOrganizationId: OTHER_ORG_ID })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(401)
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('rejects an enrolment-step pending token', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' } })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', {
      body: verifyBody,
      cookie: pendingCookie({ step: 'enroll' }),
    }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()
  })

  test('rejects a challenge id that does not match the pending token', async () => {
    const harness = createHarness()

    const response = await verifyChallenge(buildRequest('/verify', 'POST', {
      body: { ...verifyBody, challengeId: '66666666-6666-4666-8666-666666666666' },
    }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()
  })

  test('rejects cross-site requests', async () => {
    const harness = createHarness()

    const response = await verifyChallenge(buildRequest('/verify', 'POST', {
      body: verifyBody,
      headers: { 'sec-fetch-site': 'cross-site' },
    }))

    expect(response.status).toBe(403)
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()
  })

  test('applies the per-IP and per-principal request rate limit', async () => {
    const harness = createHarness()
    const { NextResponse } = await import('next/server')
    jest.mocked(checkAuthRateLimit).mockResolvedValueOnce({
      error: NextResponse.json({ error: 'Too many requests' }, { status: 429 }),
      compoundKey: null,
    })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(429)
    expect(checkAuthRateLimit).toHaveBeenCalledWith(expect.objectContaining({
      compoundIdentifier: `${TENANT_ID}:${CUSTOMER_ID}`,
    }))
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()
  })
})

describe('POST /portal/mfa/recovery', () => {
  const recoveryBody = { challengeId: CHALLENGE_ID, code: 'AAAAA11111' }

  test('consumes the code and the challenge, then issues the session', async () => {
    const harness = createHarness()

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', { body: recoveryBody }))

    expect(response.status).toBe(200)
    expect((await readBody(response)).redirect).toBe('/acme/portal/dashboard')
    expect(harness.mfaVerificationService.verifyRecoveryCodeForChallenge).toHaveBeenCalledWith(
      CHALLENGE_ID,
      { type: 'customer_user', id: CUSTOMER_ID },
      'AAAAA11111',
    )
    expect(harness.mfaVerificationService.markChallengeVerified).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).toHaveBeenCalledTimes(1)
    expect(mockFailureLimiter.reset).toHaveBeenCalled()
    expect(setCookieHeader(response)).toContain('customer_auth_token=customer-jwt')
  })

  test('accepts the challenge-panel body without challengeId and binds the pending challenge', async () => {
    const harness = createHarness()

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', { body: { code: 'AAAAA11111' } }))

    expect(response.status).toBe(200)
    expect(harness.mfaVerificationService.verifyRecoveryCodeForChallenge).toHaveBeenCalledWith(
      CHALLENGE_ID,
      { type: 'customer_user', id: CUSTOMER_ID },
      'AAAAA11111',
    )
  })

  test('rejects a challengeId that does not match the pending sign-in', async () => {
    const harness = createHarness()

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', {
      body: { challengeId: 'another-challenge', code: 'AAAAA11111' },
    }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.verifyRecoveryCodeForChallenge).not.toHaveBeenCalled()
  })

  test('records the failure against the limiter and the challenge on an invalid code', async () => {
    const harness = createHarness({ recoveryOutcome: 'invalid' })

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', { body: recoveryBody }))

    expect(response.status).toBe(401)
    expect(await readBody(response)).toEqual({ ok: false, error: 'Invalid recovery code.', attemptsRemaining: MAX_ATTEMPTS - 1 })
    expect(mockFailureLimiter.recordFailure).toHaveBeenCalledWith({ tenantId: TENANT_ID, customerUserId: CUSTOMER_ID })
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('returns 410 when the invalid code exhausts the challenge attempts', async () => {
    const harness = createHarness({ recoveryOutcome: 'exhausted' })

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', { body: recoveryBody }))

    expect(response.status).toBe(410)
    expect(await readBody(response)).toEqual(expect.objectContaining({ ok: false, attemptsRemaining: 0 }))
    expect(mockFailureLimiter.recordFailure).toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('returns 429 when the per-principal limiter is exhausted', async () => {
    const harness = createHarness()
    mockFailureLimiter.isExhausted.mockResolvedValue(true)

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', { body: recoveryBody }))

    expect(response.status).toBe(429)
    expect(harness.mfaVerificationService.verifyRecoveryCodeForChallenge).not.toHaveBeenCalled()
  })

  test('returns 410 when the challenge was consumed concurrently', async () => {
    const harness = createHarness({ recoveryOutcome: 'gone' })

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', { body: recoveryBody }))

    expect(response.status).toBe(410)
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('returns 410 for a spent challenge without consuming a recovery code', async () => {
    const harness = createHarness({ challenge: { verifiedAt: new Date() } })

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', { body: recoveryBody }))

    expect(response.status).toBe(410)
    expect(harness.mfaVerificationService.verifyRecoveryCodeForChallenge).not.toHaveBeenCalled()
  })

  test('rejects an enrolment-step pending token', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' } })

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', {
      body: recoveryBody,
      cookie: pendingCookie({ step: 'enroll' }),
    }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.verifyRecoveryCodeForChallenge).not.toHaveBeenCalled()
  })
})

describe('challenge completion when the portal policy requires another method', () => {
  const totpOnly = [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }]
  const passkeyPolicy = (enforcementDeadline: Date | null) => ({ isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline })

  function pendingCookieValue(response: Response): string | null {
    const match = setCookieHeader(response).match(/customer_mfa_pending=([^;]+);/)
    return match ? match[1] : null
  }

  test('verify continues to the enrolment step instead of issuing a session after the deadline', async () => {
    const harness = createHarness({ methods: totpOnly, policy: passkeyPolicy(null) })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(200)
    expect(await readBody(response)).toEqual({
      ok: true,
      mfa_required: true,
      mfa_step: 'enroll',
      challenge_id: ENROLL_CHALLENGE_ID,
      available_methods: [{ type: 'passkey', label: 'Passkey', icon: 'key' }],
      redirect: '/acme/portal/mfa/setup',
    })
    expect(harness.mfaVerificationService.createChallenge).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      expect.objectContaining({ step: 'enroll', tenantId: TENANT_ID, organizationId: ORG_ID, audience: 'portal' }),
    )
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
    const token = pendingCookieValue(response)
    expect(token).not.toBeNull()
    expect(verifyPortalMfaPendingToken(token ?? '')).toMatchObject({
      sub: CUSTOMER_ID,
      challengeId: ENROLL_CHALLENGE_ID,
      step: 'enroll',
      flow: 'password',
      orgSlug: 'acme',
    })
    expect(setCookieHeader(response)).not.toContain('customer_auth_token=customer-jwt')
  })

  test('recovery continues to the enrolment step instead of issuing a session after the deadline', async () => {
    const harness = createHarness({ methods: totpOnly, policy: passkeyPolicy(new Date(Date.now() - 60_000)) })

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', { body: { code: 'AAAAA11111' } }))

    expect(response.status).toBe(200)
    expect(await readBody(response)).toMatchObject({ mfa_required: true, mfa_step: 'enroll' })
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('issues the session during the grace period even though only a disallowed method is enrolled', async () => {
    const harness = createHarness({ methods: totpOnly, policy: passkeyPolicy(new Date(Date.now() + 60_000)) })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(200)
    expect((await readBody(response)).redirect).toBe('/acme/portal/dashboard')
    expect(harness.mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).toHaveBeenCalledTimes(1)
  })

  test('issues the session when an enrolled method satisfies the policy', async () => {
    const harness = createHarness({ policy: passkeyPolicy(null) })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(200)
    expect(harness.mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).toHaveBeenCalledTimes(1)
  })
})

describe('forced enrolment under a step=enroll pending token', () => {
  const enrollCookie = () => pendingCookie({ step: 'enroll', flow: 'invitation' })

  test('GET providers works without a customer session or the manage feature', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [] })

    const response = await getProviders(buildRequest('/providers', 'GET', { cookie: enrollCookie() }))

    expect(response.status).toBe(200)
    expect(harness.rbacService.userHasAllFeatures).not.toHaveBeenCalled()
    expect(harness.mfaEnforcementService.resolveEffectivePolicy).toHaveBeenCalledWith(TENANT_ID, ORG_ID, 'portal')
    expect(harness.mfaService.getProviderDisplays).toHaveBeenCalledWith('portal', ['totp', 'passkey'])
  })

  test('GET providers rejects a challenge-step pending token', async () => {
    const harness = createHarness()

    const response = await getProviders(buildRequest('/providers', 'GET'))

    expect(response.status).toBe(401)
    expect(harness.mfaService.getProviderDisplays).not.toHaveBeenCalled()
  })

  test('GET providers returns 410 when the enrolment challenge is spent', async () => {
    createHarness({ challenge: { step: 'enroll', verifiedAt: new Date() }, methods: [] })

    const response = await getProviders(buildRequest('/providers', 'GET', { cookie: enrollCookie() }))

    expect(response.status).toBe(410)
  })

  test('GET providers returns 410 and expires stale enrolment challenges when an active policy-allowed method exists', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }],
      policy: { isEnforced: true, allowedMethods: ['totp', 'passkey'], enforcementDeadline: null },
    })

    const response = await getProviders(buildRequest('/providers', 'GET', { cookie: enrollCookie() }))

    expect(response.status).toBe(410)
    expect(harness.mfaVerificationService.expirePendingEnrollmentChallenges).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID },
    )
    expect(harness.mfaService.getProviderDisplays).not.toHaveBeenCalled()
  })

  test('GET challenge returns 410 when an active policy-allowed method already exists for a pending enrolment cookie', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }],
      policy: { isEnforced: true, allowedMethods: ['totp', 'passkey'], enforcementDeadline: null },
    })

    const response = await getChallenge(buildRequest('/challenge', 'GET', { cookie: enrollCookie() }))

    expect(response.status).toBe(410)
    expect(harness.mfaVerificationService.expirePendingEnrollmentChallenges).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID },
    )
    expect(harness.mfaService.getAvailableProviders).not.toHaveBeenCalled()
  })

  test('GET challenge and GET providers keep enrolment open when only a policy-disallowed method is active', async () => {
    const totpOnly = [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }]
    const passkeyPolicy = { isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline: null }
    createHarness({ challenge: { step: 'enroll' }, methods: totpOnly, policy: passkeyPolicy })

    const challengeRes = await getChallenge(buildRequest('/challenge', 'GET', { cookie: enrollCookie() }))
    expect(challengeRes.status).toBe(200)

    const providersRes = await getProviders(buildRequest('/providers', 'GET', { cookie: enrollCookie() }))
    expect(providersRes.status).toBe(200)
    expect(await readBody(providersRes)).toMatchObject({
      providers: [{ type: 'passkey' }],
    })
  })

  test('POST setup skips reauth and the manage feature', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [] })

    const response = await setupProvider(
      buildRequest('/provider/totp', 'POST', { body: { label: 'Phone' }, cookie: enrollCookie() }),
      providerParams(),
    )

    expect(response.status).toBe(200)
    expect(await readBody(response)).toEqual({ providerType: 'totp', setupId: 'setup-1', clientData: { secret: 'synthetic' } })
    expect(harness.rbacService.userHasAllFeatures).not.toHaveBeenCalled()
    expect(harness.mfaService.setupMethod).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      'totp',
      { label: 'Phone' },
      expect.objectContaining({ request: expect.any(Request) }),
    )
  })

  test('POST setup refuses a stale enrolment cookie with 410 once an active policy-allowed method exists', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }],
      policy: { isEnforced: true, allowedMethods: ['totp', 'passkey'], enforcementDeadline: null },
    })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { body: { label: 'Attacker key' }, cookie: enrollCookie() }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(410)
    expect(harness.mfaVerificationService.expirePendingEnrollmentChallenges).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID },
    )
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('POST setup allows enrolling an allowed method when the user only has a disallowed method', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }],
      policy: { isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline: null },
    })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { body: { label: 'Owner passkey' }, cookie: enrollCookie() }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(200)
    expect(harness.mfaService.setupMethod).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      'passkey',
      { label: 'Owner passkey' },
      expect.objectContaining({ request: expect.any(Request) }),
    )
  })

  test('POST setup rejects a provider outside the portal policy allowed methods', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: [],
      policy: { isEnforced: true, allowedMethods: ['totp'], enforcementDeadline: null },
    })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { body: {}, cookie: enrollCookie() }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(403)
    expect(await readBody(response)).toEqual({ error: 'This MFA method is not allowed by the portal policy.' })
    expect(harness.mfaEnforcementService.resolveEffectivePolicy).toHaveBeenCalledWith(TENANT_ID, ORG_ID, 'portal')
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('POST setup allows any portal provider when the policy has no allowed-method list', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: [],
      policy: { isEnforced: true, allowedMethods: null, enforcementDeadline: null },
    })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { body: {}, cookie: enrollCookie() }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(200)
    expect(harness.mfaService.setupMethod).toHaveBeenCalled()
  })

  test('PUT confirm rejects a provider outside the portal policy without consuming the challenge', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: [],
      policy: { isEnforced: true, allowedMethods: ['totp'], enforcementDeadline: null },
    })

    const response = await confirmProvider(
      buildRequest('/provider/passkey', 'PUT', { body: { setupId: 'setup-1', payload: { credential: {} } }, cookie: enrollCookie() }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(403)
    expect(harness.mfaService.confirmMethod).not.toHaveBeenCalled()
    expect(harness.mfaVerificationService.markChallengeVerified).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('POST setup rejects a challenge-step pending token', async () => {
    const harness = createHarness()

    const response = await setupProvider(buildRequest('/provider/totp', 'POST', { body: {} }), providerParams())

    expect(response.status).toBe(401)
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('POST setup rejects cross-site requests', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [] })

    const response = await setupProvider(
      buildRequest('/provider/totp', 'POST', { body: {}, cookie: enrollCookie(), headers: { 'sec-fetch-site': 'cross-site' } }),
      providerParams(),
    )

    expect(response.status).toBe(403)
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('PUT confirm completes sign-in with recovery codes and consumes the enrolment challenge', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [], recoveryCodesRemaining: 0 })

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', {
        body: { setupId: 'setup-1', payload: { code: '123456' } },
        cookie: enrollCookie(),
      }),
      providerParams(),
    )

    expect(response.status).toBe(200)
    expect(await readBody(response)).toEqual({
      ok: true,
      user: { id: CUSTOMER_ID, email: 'customer@example.test', displayName: 'Customer', emailVerified: true },
      resolvedFeatures: ['portal.account.manage'],
      recoveryCodes: ['AAAAA11111', 'BBBBB22222'],
      redirect: '/acme/portal/dashboard',
    })
    expect(harness.mfaService.confirmMethod).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      'setup-1',
      { code: '123456' },
      'totp',
      expect.objectContaining({ request: expect.any(Request) }),
    )
    expect(harness.mfaVerificationService.markChallengeVerified).toHaveBeenCalledWith(
      CHALLENGE_ID,
      { type: 'customer_user', id: CUSTOMER_ID },
      'totp',
    )
    expect(harness.mfaVerificationService.expirePendingEnrollmentChallenges).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID, excludeChallengeId: CHALLENGE_ID, invalidatePendingSetups: true },
    )
    expect(harness.sessionService.revokeOtherUserSessions).toHaveBeenCalledWith(CUSTOMER_ID, null)
    expect(harness.sessionService.createSession).toHaveBeenCalledTimes(1)
    const cookies = setCookieHeader(response)
    expect(cookies).toContain('customer_auth_token=customer-jwt')
    expect(cookies).toMatch(/customer_mfa_pending=;[^,]*Max-Age=0/)
  })

  test('PUT confirm returns 410 without confirming the method when the enrolment challenge was claimed concurrently', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [], markResult: false })

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', { body: { setupId: 'setup-1', payload: { code: '123456' } }, cookie: enrollCookie() }),
      providerParams(),
    )

    expect(response.status).toBe(410)
    expect(harness.mfaService.confirmMethod).not.toHaveBeenCalled()
    expect(harness.mfaService.generateRecoveryCodes).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('PUT confirm releases the enrolment claim when the confirmation fails', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [] })
    harness.mfaService.confirmMethod.mockRejectedValueOnce(
      Object.assign(new Error('Invalid TOTP code'), { name: 'MfaServiceError', statusCode: 400 }),
    )

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', { body: { setupId: 'setup-1', payload: { code: '000000' } }, cookie: enrollCookie() }),
      providerParams(),
    )

    expect(response.status).toBe(400)
    expect(harness.mfaVerificationService.markChallengeVerified.mock.invocationCallOrder[0])
      .toBeLessThan(harness.mfaService.confirmMethod.mock.invocationCallOrder[0])
    expect(harness.mfaVerificationService.releaseChallengeClaim).toHaveBeenCalledWith(
      CHALLENGE_ID,
      { type: 'customer_user', id: CUSTOMER_ID },
    )
    expect(harness.mfaService.generateRecoveryCodes).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('PUT confirm keeps the enrolment claim when recovery-code generation fails after a confirmed method', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [] })
    harness.mfaService.generateRecoveryCodes.mockRejectedValueOnce(new Error('[internal] recovery code storage failed'))

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', { body: { setupId: 'setup-1', payload: { code: '123456' } }, cookie: enrollCookie() }),
      providerParams(),
    )

    expect(response.status).toBe(500)
    expect(harness.mfaService.confirmMethod).toHaveBeenCalledTimes(1)
    expect(harness.mfaVerificationService.releaseChallengeClaim).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('PUT confirm issues recovery codes when an existing-method user has none left', async () => {
    const totpOnly = [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }]
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: totpOnly,
      recoveryCodesRemaining: 0,
      policy: { isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline: null },
    })

    const response = await confirmProvider(
      buildRequest('/provider/passkey', 'PUT', { body: { setupId: 'setup-1', payload: { credential: {} } }, cookie: enrollCookie() }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(200)
    expect((await readBody(response)).recoveryCodes).toEqual(['AAAAA11111', 'BBBBB22222'])
    expect(harness.mfaService.countRemainingRecoveryCodes).toHaveBeenCalledWith({ type: 'customer_user', id: CUSTOMER_ID }, TENANT_ID)
    expect(harness.sessionService.revokeOtherUserSessions).not.toHaveBeenCalled()
  })

  test('PUT confirm does not regenerate recovery codes for an existing-method user who still has some', async () => {
    const totpOnly = [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }]
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: totpOnly,
      recoveryCodesRemaining: 3,
      policy: { isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline: null },
    })

    const response = await confirmProvider(
      buildRequest('/provider/passkey', 'PUT', { body: { setupId: 'setup-1', payload: { credential: {} } }, cookie: enrollCookie() }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(200)
    expect((await readBody(response)).recoveryCodes).toBeUndefined()
    expect(harness.mfaService.generateRecoveryCodes).not.toHaveBeenCalled()
  })

  test('PUT confirm refuses a stale enrolment cookie with 410 without confirming or issuing a session when an active policy-allowed method exists', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll' },
      methods: [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }],
      policy: { isEnforced: true, allowedMethods: ['totp', 'passkey'], enforcementDeadline: null },
    })

    const response = await confirmProvider(
      buildRequest('/provider/passkey', 'PUT', {
        body: { setupId: 'setup-attacker', payload: { credential: {} } },
        cookie: enrollCookie(),
      }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(410)
    expect(harness.mfaVerificationService.expirePendingEnrollmentChallenges).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID },
    )
    expect(harness.mfaVerificationService.markChallengeVerified).not.toHaveBeenCalled()
    expect(harness.mfaService.confirmMethod).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
    expect(setCookieHeader(response)).not.toContain('customer_auth_token')
  })

  test('PUT confirm returns 410 without confirming when another enrolment confirmation holds the principal lock', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [], lockAcquired: false })

    const response = await confirmProvider(
      buildRequest('/provider/passkey', 'PUT', {
        body: { setupId: 'setup-attacker', payload: { credential: {} } },
        cookie: enrollCookie(),
      }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(410)
    expect(harness.mfaVerificationService.markChallengeVerified).not.toHaveBeenCalled()
    expect(harness.mfaService.confirmMethod).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('PUT confirm returns 410 for a spent enrolment challenge before confirming the method', async () => {
    const harness = createHarness({ challenge: { step: 'enroll', expiresAt: new Date(Date.now() - 1000) }, methods: [] })

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', { body: { setupId: 'setup-1', payload: { code: '123456' } }, cookie: enrollCookie() }),
      providerParams(),
    )

    expect(response.status).toBe(410)
    expect(harness.mfaService.confirmMethod).not.toHaveBeenCalled()
  })

  test('PUT confirm returns a generic 401 when the user is deactivated during enrolment', async () => {
    const harness = createHarness({ challenge: { step: 'enroll' }, methods: [], userActive: false })

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', { body: { setupId: 'setup-1', payload: { code: '123456' } }, cookie: enrollCookie() }),
      providerParams(),
    )

    expect(response.status).toBe(401)
    expect(harness.mfaService.confirmMethod).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })
})

describe('post-factor continuation gate resolution', () => {
  const totpOnly = [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }]
  const passkeyPolicy = { isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline: null }

  test('uses the registered structural gate for post-factor continuation', async () => {
    const registeredGate = {
      evaluate: jest.fn(async (_input: unknown) => ({ action: 'pass' as const })),
      evaluateContinuation: jest.fn(async (_input: unknown) => ({ action: 'pass' as const })),
    }
    const harness = createHarness({ methods: totpOnly, policy: passkeyPolicy, secondFactorGate: registeredGate })
    const container = await createRequestContainer()
    const gate = resolveCustomerSecondFactorGate(container)
    expect(gate).toBe(registeredGate)

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(200)
    expect(registeredGate.evaluate).not.toHaveBeenCalled()
    expect(registeredGate.evaluateContinuation).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID, flow: 'password', orgSlug: 'acme' }),
    )
    expect(harness.mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).toHaveBeenCalledTimes(1)
  })

  test('denies session issuance when the registered gate cannot evaluate continuation', async () => {
    const foreignGate = { evaluate: jest.fn(async () => ({ action: 'pass' as const })) }
    const harness = createHarness({ methods: totpOnly, policy: passkeyPolicy, secondFactorGate: foreignGate })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(401)
    expect(foreignGate.evaluate).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })
})

describe('session revocation invalidates pre-reset pending MFA challenges', () => {
  const now = () => new Date('2026-12-28T12:00:00.000Z')
  const oneMinuteAgo = () => new Date('2026-12-28T11:59:00.000Z')
  const twoMinutesAgo = () => new Date('2026-12-28T11:58:00.000Z')
  const enrollCookie = () => pendingCookie({ step: 'enroll', flow: 'password' })

  test('GET /challenge returns 401 when the challenge was created before sessionsRevokedAt', async () => {
    createHarness({
      challenge: { createdAt: oneMinuteAgo() },
      sessionsRevokedAt: now(),
    })

    const response = await getChallenge(buildRequest('/challenge', 'GET'))

    expect(response.status).toBe(401)
    expect(await readBody(response)).toEqual({ ok: false, error: 'Your sign-in has expired. Please sign in again.' })
  })

  test('POST /prepare returns 401 without preparing when the challenge was created before sessionsRevokedAt', async () => {
    const harness = createHarness({
      challenge: { createdAt: oneMinuteAgo() },
      sessionsRevokedAt: now(),
    })

    const response = await prepareChallenge(buildRequest('/prepare', 'POST', {
      body: { challengeId: CHALLENGE_ID, methodType: 'passkey' },
    }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.prepareChallenge).not.toHaveBeenCalled()
  })

  test('POST /verify returns 401 without verifying or creating a session when the challenge predates sessionsRevokedAt', async () => {
    const harness = createHarness({
      challenge: { createdAt: oneMinuteAgo() },
      sessionsRevokedAt: now(),
    })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(401)
    expect(await readBody(response)).toEqual({ ok: false, error: 'Your sign-in has expired. Please sign in again.' })
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
    expect(setCookieHeader(response)).not.toContain('customer_auth_token')
  })

  test('POST /recovery returns 401 without consuming a recovery code or creating a session when the challenge predates sessionsRevokedAt', async () => {
    const harness = createHarness({
      challenge: { createdAt: oneMinuteAgo() },
      sessionsRevokedAt: now(),
    })

    const response = await verifyRecovery(buildRequest('/recovery', 'POST', {
      body: { challengeId: CHALLENGE_ID, code: 'AAAAA11111' },
    }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.verifyRecoveryCodeForChallenge).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('GET /providers returns 401 for an enrolment challenge created before sessionsRevokedAt', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll', createdAt: oneMinuteAgo() },
      methods: [],
      sessionsRevokedAt: now(),
    })

    const response = await getProviders(buildRequest('/providers', 'GET', { cookie: enrollCookie() }))

    expect(response.status).toBe(401)
    expect(harness.mfaService.getProviderDisplays).not.toHaveBeenCalled()
  })

  test('POST /provider/totp returns 401 without starting setup when the enrolment challenge predates sessionsRevokedAt', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll', createdAt: oneMinuteAgo() },
      methods: [],
      sessionsRevokedAt: now(),
    })

    const response = await setupProvider(
      buildRequest('/provider/totp', 'POST', { body: { label: 'Attacker phone' }, cookie: enrollCookie() }),
      providerParams(),
    )

    expect(response.status).toBe(401)
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('PUT /provider/totp returns 401 without claiming, confirming, or creating a session when the enrolment challenge predates sessionsRevokedAt', async () => {
    const harness = createHarness({
      challenge: { step: 'enroll', createdAt: oneMinuteAgo() },
      methods: [],
      sessionsRevokedAt: now(),
    })

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', {
        body: { setupId: 'setup-1', payload: { code: '123456' } },
        cookie: enrollCookie(),
      }),
      providerParams(),
    )

    expect(response.status).toBe(401)
    expect(await readBody(response)).toEqual({ ok: false, error: 'Your sign-in has expired. Please sign in again.' })
    expect(harness.mfaVerificationService.markChallengeVerified).not.toHaveBeenCalled()
    expect(harness.mfaService.confirmMethod).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
    expect(setCookieHeader(response)).not.toContain('customer_auth_token')
  })

  test('POST /verify returns 401 without creating a session when sessionsRevokedAt advances mid-verification', async () => {
    const harness = createHarness({ challenge: { createdAt: oneMinuteAgo() } })
    const baseUser = {
      id: CUSTOMER_ID,
      email: 'customer@example.test',
      displayName: 'Customer',
      emailVerifiedAt: new Date('2026-11-01T00:00:00.000Z'),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      isActive: true,
    }
    harness.loadActiveUser
      .mockResolvedValueOnce({ ...baseUser, sessionsRevokedAt: null })
      .mockResolvedValueOnce({ ...baseUser, sessionsRevokedAt: now() })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(401)
    expect(await readBody(response)).toEqual({ ok: false, error: 'Your sign-in has expired. Please sign in again.' })
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
    expect(mockFailureLimiter.reset).not.toHaveBeenCalled()
    expect(setCookieHeader(response)).not.toContain('customer_auth_token')
  })

  test('POST /verify does not mint a continuation enrolment challenge when sessionsRevokedAt advances mid-verification', async () => {
    const harness = createHarness({
      challenge: { createdAt: oneMinuteAgo() },
      methods: [{ id: 'method-totp', type: 'totp', tenantId: TENANT_ID, lastUsedAt: null }],
      policy: { isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline: null },
    })
    const baseUser = {
      id: CUSTOMER_ID,
      email: 'customer@example.test',
      displayName: 'Customer',
      emailVerifiedAt: new Date('2026-11-01T00:00:00.000Z'),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      isActive: true,
    }
    harness.loadActiveUser
      .mockResolvedValueOnce({ ...baseUser, sessionsRevokedAt: null })
      .mockResolvedValueOnce({ ...baseUser, sessionsRevokedAt: now() })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(401)
    expect(harness.mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
  })

  test('PUT /provider/totp returns 401 without creating a session when sessionsRevokedAt advances mid-enrolment', async () => {
    const harness = createHarness({ challenge: { step: 'enroll', createdAt: oneMinuteAgo() }, methods: [] })
    const baseUser = {
      id: CUSTOMER_ID,
      email: 'customer@example.test',
      displayName: 'Customer',
      emailVerifiedAt: new Date('2026-11-01T00:00:00.000Z'),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      isActive: true,
    }
    harness.loadActiveUser
      .mockResolvedValueOnce({ ...baseUser, sessionsRevokedAt: null })
      .mockResolvedValueOnce({ ...baseUser, sessionsRevokedAt: now() })

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', {
        body: { setupId: 'setup-1', payload: { code: '123456' } },
        cookie: enrollCookie(),
      }),
      providerParams(),
    )

    expect(response.status).toBe(401)
    expect(harness.sessionService.createSession).not.toHaveBeenCalled()
    expect(mockFailureLimiter.reset).not.toHaveBeenCalled()
  })

  test('allows sign-in when sessionsRevokedAt equals challenge.createdAt (same-millisecond magic-link verification)', async () => {
    const timestamp = now()
    const harness = createHarness({
      challenge: { createdAt: timestamp },
      sessionsRevokedAt: timestamp,
    })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(200)
    expect(harness.sessionService.createSession).toHaveBeenCalledTimes(1)
  })

  test('allows sign-in when sessionsRevokedAt is older than challenge.createdAt', async () => {
    const harness = createHarness({
      challenge: { createdAt: oneMinuteAgo() },
      sessionsRevokedAt: twoMinutesAgo(),
    })

    const response = await verifyChallenge(buildRequest('/verify', 'POST', { body: verifyBody }))

    expect(response.status).toBe(200)
    expect(harness.sessionService.createSession).toHaveBeenCalledTimes(1)
  })

  test('allows forced enrolment when sessionsRevokedAt equals or predates challenge.createdAt', async () => {
    const timestamp = now()
    const harness = createHarness({
      challenge: { step: 'enroll', createdAt: timestamp },
      methods: [],
      sessionsRevokedAt: timestamp,
    })

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', {
        body: { setupId: 'setup-1', payload: { code: '123456' } },
        cookie: enrollCookie(),
      }),
      providerParams(),
    )

    expect(response.status).toBe(200)
    expect(harness.sessionService.createSession).toHaveBeenCalledTimes(1)
  })

  test('isPortalChallengeRevoked handles null, ISO strings, and fails closed on invalid dates', () => {
    const createdAt = oneMinuteAgo()
    expect(isPortalChallengeRevoked({ createdAt }, null)).toBe(false)
    expect(isPortalChallengeRevoked({ createdAt }, undefined)).toBe(false)
    expect(isPortalChallengeRevoked({ createdAt }, now().toISOString())).toBe(true)
    expect(isPortalChallengeRevoked({ createdAt }, oneMinuteAgo().toISOString())).toBe(false)
    expect(isPortalChallengeRevoked({ createdAt: new Date('invalid') }, now())).toBe(true)
    expect(isPortalChallengeRevoked({ createdAt }, new Date('invalid'))).toBe(true)
  })
})
