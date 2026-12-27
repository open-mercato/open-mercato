import { NextResponse } from 'next/server'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { MfaServiceError } from '../../../../services/MfaService'
import { GET as getProviders, metadata as providersMetadata } from '../providers/route'
import { GET as getMethods } from '../methods/route'
import { GET as getStatus } from '../status/route'
import { POST as setupProvider, PUT as confirmProvider, metadata as providerMetadata } from '../provider/[providername]/route'
import { DELETE as removeMethod } from '../methods/[id]/route'
import { POST as preparePasskeyReauth } from '../reauth/prepare/route'
import { POST as regenerateRecoveryCodes } from '../recovery-codes/regenerate/route'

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

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('../../../../lib/portal-mfa-failure-limiter', () => ({
  createPortalMfaFailureLimiter: () => mockFailureLimiter,
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const SESSION_ID = '55555555-5555-4555-8555-555555555555'
const METHOD_ID = '66666666-6666-4666-8666-666666666666'
const SECOND_METHOD_ID = '77777777-7777-4777-8777-777777777777'
const FOREIGN_METHOD_ID = '88888888-8888-4888-8888-888888888888'

type MethodRecord = {
  id: string
  type: string
  label: string | null
  tenantId: string
  createdAt: Date
  lastUsedAt: Date | null
}

type PolicyRecord = {
  isEnforced: boolean
  allowedMethods: string[] | null
  enforcementDeadline: Date | null
}

type HarnessOptions = {
  customerAccountsAvailable?: boolean
  hasManageFeature?: boolean
  methods?: MethodRecord[]
  policy?: PolicyRecord | null
  authenticated?: boolean
  passwordless?: boolean
}

function buildMethod(id: string, overrides: Partial<MethodRecord> = {}): MethodRecord {
  return {
    id,
    type: 'totp',
    label: 'Phone',
    tenantId: TENANT_ID,
    createdAt: new Date('2026-11-01T10:00:00.000Z'),
    lastUsedAt: null,
    ...overrides,
  }
}

function createHarness(options: HarnessOptions = {}) {
  const methods = options.methods ?? []
  const policy = options.policy ?? null
  const customerUser = {
    id: CUSTOMER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    isActive: true,
    passwordHash: options.passwordless ? null : 'synthetic-hash',
  }

  const rbacService = { userHasAllFeatures: jest.fn(async () => options.hasManageFeature ?? true) }
  const userService = { verifyPassword: jest.fn(async (_user: unknown, password: string) => password === 'correct-password') }
  const sessionService = {
    findByToken: jest.fn(async () => null),
    revokeOtherUserSessions: jest.fn(async () => undefined),
  }
  const available = options.customerAccountsAvailable ?? true
  const resolver = {
    isAvailable: jest.fn(() => available),
    getRbacService: jest.fn(() => (available ? rbacService : null)),
    getUserService: jest.fn(() => userService),
    getSessionService: jest.fn(() => sessionService),
    resolve: jest.fn(async (id: string, scope?: { tenantId?: string }) => (
      id === CUSTOMER_ID && scope?.tenantId === TENANT_ID
        ? { id, email: 'customer@example.test', tenantId: TENANT_ID, organizationId: ORG_ID }
        : null
    )),
    loadActiveUser: jest.fn(async (id: string, tenantId: string) => (
      id === CUSTOMER_ID && tenantId === TENANT_ID ? customerUser : null
    )),
  }
  const mfaService = {
    getUserMethods: jest.fn(async () => methods),
    getProviderDisplays: jest.fn((_audience: string, allowedMethods: string[] | null) => [
      { type: 'totp', label: 'Authenticator app', icon: 'smartphone', allowMultiple: false },
      { type: 'passkey', label: 'Passkey', icon: 'key', allowMultiple: true },
    ].filter(({ type }) => allowedMethods === null || allowedMethods.includes(type))),
    countRemainingRecoveryCodes: jest.fn(async () => 8),
    setupMethod: jest.fn(async () => ({ setupId: 'setup-1', clientData: { secret: 'synthetic' } })),
    confirmMethod: jest.fn(async () => ({})),
    generateRecoveryCodes: jest.fn(async () => ['AAAAA11111', 'BBBBB22222']),
  }
  const mfaVerificationService = {
    createChallenge: jest.fn(async () => ({ challengeId: 'challenge-1', availableMethods: [] })),
    prepareChallenge: jest.fn(async () => ({ clientData: { challenge: 'test-challenge' } })),
    verifyChallenge: jest.fn(async (_id: string, _type: string, payload: Record<string, unknown>) => payload.code === '123456'),
    expirePendingEnrollmentChallenges: jest.fn(async () => 0),
    runWithEnrollmentConfirmationLock: jest.fn(async (_principal: unknown, _tenantId: string, work: () => Promise<unknown>) => ({
      acquired: true as const,
      value: await work(),
    })),
  }
  const mfaEnforcementService = {
    resolveEffectivePolicy: jest.fn(async () => policy),
    checkPrincipalCompliance: jest.fn(async () => (
      policy?.isEnforced
        ? { enforced: true, compliant: methods.length > 0, ...(policy.enforcementDeadline ? { deadline: policy.enforcementDeadline } : {}) }
        : { enforced: false, compliant: true }
    )),
  }
  const commandBus = {
    execute: jest.fn(async (commandId: string) => ({
      result: commandId === 'security.mfa.recovery_codes.regenerate'
        ? { ok: true, recoveryCodes: ['CCCCC33333'] }
        : { ok: true },
    })),
  }
  const em = { nativeUpdate: jest.fn(async () => 1) }

  const services: Record<string, unknown> = {
    customerMfaPrincipalResolver: resolver,
    mfaService,
    mfaVerificationService,
    mfaEnforcementService,
    commandBus,
    em,
  }
  const container = {
    resolve: jest.fn((key: string) => {
      if (key in services) return services[key]
      throw new Error(`Unexpected dependency: ${key}`)
    }),
  }
  jest.mocked(createRequestContainer).mockResolvedValue(container as never)
  jest.mocked(getCustomerAuthFromRequest).mockResolvedValue(
    options.authenticated === false
      ? null
      : {
        sub: CUSTOMER_ID,
        sid: SESSION_ID,
        type: 'customer',
        tenantId: TENANT_ID,
        orgId: ORG_ID,
        email: 'customer@example.test',
        displayName: 'Customer',
        resolvedFeatures: [],
      },
  )

  return { resolver, rbacService, userService, sessionService, mfaService, mfaVerificationService, mfaEnforcementService, commandBus, em, container }
}

function buildRequest(path: string, method: string, body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://portal.example.test/api/security/portal/mfa${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

function providerParams(providername = 'totp') {
  return { params: Promise.resolve({ providername }) }
}

function methodParams(id: string) {
  return { params: Promise.resolve({ id }) }
}

async function readBody(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>
}

beforeEach(() => {
  jest.clearAllMocks()
  mockFailureLimiter.isExhausted.mockResolvedValue(false)
  jest.mocked(checkAuthRateLimit).mockResolvedValue({ error: null, compoundKey: null })
})

describe('portal MFA route metadata', () => {
  test('skips staff auth because customer auth is enforced by the handlers', () => {
    expect(providersMetadata.GET).toEqual({ requireAuth: false })
    expect(providerMetadata.POST).toEqual({ requireAuth: false })
    expect(providerMetadata.PUT).toEqual({ requireAuth: false })
  })
})

describe('GET /portal/mfa/providers', () => {
  test('returns portal-audience providers and the effective portal policy', async () => {
    const deadline = new Date('2026-12-31T00:00:00.000Z')
    const harness = createHarness({ policy: { isEnforced: true, allowedMethods: ['totp'], enforcementDeadline: deadline } })

    const response = await getProviders(buildRequest('/providers', 'GET'))

    expect(response.status).toBe(200)
    expect(harness.mfaService.getProviderDisplays).toHaveBeenCalledWith('portal', ['totp'])
    expect(harness.mfaEnforcementService.resolveEffectivePolicy).toHaveBeenCalledWith(TENANT_ID, ORG_ID, 'portal')
    expect(await readBody(response)).toEqual({
      providers: [{ type: 'totp', label: 'Authenticator app', icon: 'smartphone', allowMultiple: false }],
      policy: { enforced: true, allowedMethods: ['totp'], deadline: deadline.toISOString() },
    })
  })

  test('returns all portal providers when the effective organization policy disables enforcement', async () => {
    const harness = createHarness({ policy: { isEnforced: false, allowedMethods: ['totp'], enforcementDeadline: null } })

    const response = await getProviders(buildRequest('/providers', 'GET'))

    expect(response.status).toBe(200)
    expect(harness.mfaEnforcementService.resolveEffectivePolicy).toHaveBeenCalledTimes(1)
    expect(harness.mfaService.getProviderDisplays).toHaveBeenCalledWith('portal', null)
    expect(await readBody(response)).toMatchObject({
      providers: [{ type: 'totp' }, { type: 'passkey' }],
      policy: { enforced: false, allowedMethods: null, deadline: null },
    })
  })

  test('returns 403 when the customer user lacks portal.security.mfa.manage', async () => {
    const harness = createHarness({ hasManageFeature: false })

    const response = await getProviders(buildRequest('/providers', 'GET'))

    expect(response.status).toBe(403)
    expect(harness.rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      CUSTOMER_ID,
      ['portal.security.mfa.manage'],
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(harness.mfaService.getProviderDisplays).not.toHaveBeenCalled()
  })

  test('returns 404 when customer_accounts services are not resolvable', async () => {
    const harness = createHarness({ customerAccountsAvailable: false })

    const response = await getProviders(buildRequest('/providers', 'GET'))

    expect(response.status).toBe(404)
    expect(getCustomerAuthFromRequest).not.toHaveBeenCalled()
    expect(harness.mfaService.getProviderDisplays).not.toHaveBeenCalled()
  })

  test('returns 404 when the principal resolver itself is not registered', async () => {
    createHarness()
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: () => { throw new Error('not registered') },
    } as never)

    const response = await getProviders(buildRequest('/providers', 'GET'))

    expect(response.status).toBe(404)
  })

  test('returns 401 without a customer session', async () => {
    createHarness({ authenticated: false })

    const response = await getProviders(buildRequest('/providers', 'GET'))

    expect(response.status).toBe(401)
  })
})

describe('GET /portal/mfa/methods', () => {
  test('lists only methods of the JWT tenant and the remaining recovery codes', async () => {
    const lastUsedAt = new Date('2026-11-20T10:00:00.000Z')
    const harness = createHarness({
      methods: [
        buildMethod(METHOD_ID, { lastUsedAt }),
        buildMethod(FOREIGN_METHOD_ID, { tenantId: OTHER_TENANT_ID }),
      ],
    })

    const response = await getMethods(buildRequest('/methods', 'GET'))

    expect(response.status).toBe(200)
    expect(harness.mfaService.getUserMethods).toHaveBeenCalledWith({ type: 'customer_user', id: CUSTOMER_ID })
    expect(harness.mfaService.countRemainingRecoveryCodes).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      TENANT_ID,
    )
    expect(await readBody(response)).toEqual({
      methods: [{
        id: METHOD_ID,
        type: 'totp',
        label: 'Phone',
        createdAt: '2026-11-01T10:00:00.000Z',
        lastUsedAt: lastUsedAt.toISOString(),
      }],
      recoveryCodesRemaining: 8,
    })
  })

  test('resolves the principal inside the JWT tenant only', async () => {
    const harness = createHarness()
    jest.mocked(getCustomerAuthFromRequest).mockResolvedValue({
      sub: CUSTOMER_ID,
      sid: SESSION_ID,
      type: 'customer',
      tenantId: OTHER_TENANT_ID,
      orgId: ORG_ID,
      email: 'customer@example.test',
      displayName: 'Customer',
      resolvedFeatures: [],
    })

    const response = await getMethods(buildRequest('/methods', 'GET'))

    expect(response.status).toBe(401)
    expect(harness.resolver.resolve).toHaveBeenCalledWith(CUSTOMER_ID, { tenantId: OTHER_TENANT_ID })
    expect(harness.mfaService.getUserMethods).not.toHaveBeenCalled()
  })

  test('returns 403 without the manage feature', async () => {
    createHarness({ hasManageFeature: false })

    const response = await getMethods(buildRequest('/methods', 'GET'))

    expect(response.status).toBe(403)
  })
})

describe('GET /portal/mfa/status', () => {
  test('requires only customer auth and reports enforcement with the deadline', async () => {
    const deadline = new Date('2026-12-31T00:00:00.000Z')
    const harness = createHarness({
      hasManageFeature: false,
      policy: { isEnforced: true, allowedMethods: null, enforcementDeadline: deadline },
    })

    const response = await getStatus(buildRequest('/status', 'GET'))

    expect(response.status).toBe(200)
    expect(harness.mfaEnforcementService.checkPrincipalCompliance).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(await readBody(response)).toEqual({
      enrolled: false,
      enforced: true,
      deadline: deadline.toISOString(),
      compliant: false,
      canManage: false,
    })
  })
})

describe('POST /portal/mfa/provider/[providername]', () => {
  test('rejects cross-site browser requests before touching services', async () => {
    createHarness()

    const response = await setupProvider(
      buildRequest('/provider/totp', 'POST', {}, { 'sec-fetch-site': 'cross-site' }),
      providerParams(),
    )

    expect(response.status).toBe(403)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  test('returns 403 without the manage feature when no portal policy requires enrolment', async () => {
    const harness = createHarness({ hasManageFeature: false })

    const response = await setupProvider(buildRequest('/provider/totp', 'POST', {}), providerParams())

    expect(response.status).toBe(403)
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('allows authenticated grace-period enrolment without the manage feature when policy is enforced and customer is non-compliant', async () => {
    const harness = createHarness({
      hasManageFeature: false,
      policy: {
        isEnforced: true,
        allowedMethods: ['totp'],
        enforcementDeadline: new Date('2999-12-31T00:00:00.000Z'),
      },
    })

    const providersRes = await getProviders(buildRequest('/providers', 'GET'))
    expect(providersRes.status).toBe(200)

    const setupRes = await setupProvider(
      buildRequest('/provider/totp', 'POST', { reauth: { currentPassword: 'correct-password' } }),
      providerParams(),
    )
    expect(setupRes.status).toBe(200)
    expect(harness.mfaService.setupMethod).toHaveBeenCalled()
  })

  test('returns the rate-limit response when the limiter trips', async () => {
    const harness = createHarness()
    jest.mocked(checkAuthRateLimit).mockResolvedValue({
      error: NextResponse.json({ error: 'Too many requests' }, { status: 429 }),
      compoundKey: null,
    })

    const response = await setupProvider(buildRequest('/provider/totp', 'POST', {}), providerParams())

    expect(response.status).toBe(429)
    expect(checkAuthRateLimit).toHaveBeenCalledWith(expect.objectContaining({
      compoundIdentifier: `${TENANT_ID}:${CUSTOMER_ID}`,
    }))
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('requires the current password for the first enrolment', async () => {
    const harness = createHarness()

    const response = await setupProvider(buildRequest('/provider/totp', 'POST', { label: 'Phone' }), providerParams())

    expect(response.status).toBe(403)
    expect(await readBody(response)).toEqual({ error: 'Re-authentication is required.' })
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('rejects a factor re-authentication for the first enrolment', async () => {
    const harness = createHarness()
    harness.mfaVerificationService.createChallenge.mockRejectedValue(
      Object.assign(new Error('No MFA methods configured'), { name: 'MfaVerificationServiceError', statusCode: 400 }),
    )

    const response = await setupProvider(
      buildRequest('/provider/totp', 'POST', { reauth: { methodType: 'totp', payload: { code: '123456' } } }),
      providerParams(),
    )

    expect(response.status).toBe(403)
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('allows the first enrolment after password re-authentication', async () => {
    const harness = createHarness()

    const response = await setupProvider(
      buildRequest('/provider/totp', 'POST', { label: 'Phone', reauth: { currentPassword: 'correct-password' } }),
      providerParams(),
    )

    expect(response.status).toBe(200)
    expect(harness.userService.verifyPassword).toHaveBeenCalled()
    expect(harness.mfaService.setupMethod).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      'totp',
      { label: 'Phone' },
      expect.objectContaining({ request: expect.any(Request) }),
    )
    expect(await readBody(response)).toEqual({
      providerType: 'totp',
      setupId: 'setup-1',
      clientData: { secret: 'synthetic' },
    })
  })

  test('passes the portal audience and an active tenant domain as the passkey relying party', async () => {
    const harness = createHarness()
    const baseResolve = harness.container.resolve.getMockImplementation()
    harness.container.resolve.mockImplementation((key: string) => key === 'domainMappingService'
      ? {
        resolveByHostname: async (hostname: string) => (hostname === 'portal.example.test' ? { tenantId: TENANT_ID } : null),
      }
      : baseResolve?.(key))

    const response = await setupProvider(buildRequest('/provider/passkey', 'POST', { label: 'Laptop', reauth: { currentPassword: 'correct-password' } }), providerParams('passkey'))

    expect(response.status).toBe(200)
    expect(harness.mfaService.setupMethod).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      'passkey',
      { label: 'Laptop' },
      expect.objectContaining({
        audience: 'portal',
        webauthn: { rpId: 'portal.example.test', expectedOrigins: ['https://portal.example.test'] },
      }),
    )
  })

  test('does not treat another tenant domain mapping as the passkey relying party', async () => {
    const harness = createHarness()
    const baseResolve = harness.container.resolve.getMockImplementation()
    harness.container.resolve.mockImplementation((key: string) => key === 'domainMappingService'
      ? { resolveByHostname: async () => ({ tenantId: 'other-tenant' }) }
      : baseResolve?.(key))

    await setupProvider(buildRequest('/provider/passkey', 'POST', { reauth: { currentPassword: 'correct-password' } }), providerParams('passkey'))

    const runtimeContext = harness.mfaService.setupMethod.mock.calls[0]?.[3] as Record<string, unknown> | undefined
    expect(runtimeContext).toMatchObject({ audience: 'portal' })
    expect(runtimeContext?.webauthn).toBeUndefined()
  })

  test('rejects setup of a provider outside the portal audience', async () => {
    const harness = createHarness()
    harness.mfaService.setupMethod.mockRejectedValueOnce(
      new MfaServiceError("MFA provider 'otp_email' is not available for this account", 400),
    )

    const response = await setupProvider(
      buildRequest('/provider/otp_email', 'POST', { reauth: { currentPassword: 'correct-password' } }),
      providerParams('otp_email'),
    )

    expect(response.status).toBe(400)
  })

  test('requires re-authentication for a second method', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })

    const response = await setupProvider(buildRequest('/provider/passkey', 'POST', {}), providerParams('passkey'))

    expect(response.status).toBe(403)
    expect(await readBody(response)).toEqual({ error: 'Re-authentication is required.' })
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('accepts a valid password re-authentication and strips it from the provider payload', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { label: 'Laptop', reauth: { currentPassword: 'correct-password' } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(200)
    expect(harness.resolver.loadActiveUser).toHaveBeenCalledWith(CUSTOMER_ID, TENANT_ID)
    expect(harness.mfaService.setupMethod).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      'passkey',
      { label: 'Laptop' },
      expect.anything(),
    )
    expect(mockFailureLimiter.recordFailure).not.toHaveBeenCalled()
  })

  test('rejects a wrong password and records a principal failure', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { reauth: { currentPassword: 'wrong-password' } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(403)
    expect(await readBody(response)).toEqual({ error: 'Re-authentication failed.' })
    expect(mockFailureLimiter.recordFailure).toHaveBeenCalledWith({ tenantId: TENANT_ID, customerUserId: CUSTOMER_ID })
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('accepts a fresh TOTP code verified through a portal challenge', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { reauth: { methodType: 'totp', payload: { code: '123456' } } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(200)
    expect(harness.mfaVerificationService.createChallenge).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      expect.objectContaining({ step: 'challenge', tenantId: TENANT_ID, organizationId: ORG_ID, audience: 'portal' }),
    )
    expect(harness.mfaVerificationService.verifyChallenge).toHaveBeenCalledWith(
      'challenge-1',
      'totp',
      { code: '123456' },
      expect.anything(),
      { userId: CUSTOMER_ID, principalType: 'customer_user' },
    )
  })

  test('treats a factor verification error as a failed re-authentication', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })
    harness.mfaVerificationService.createChallenge.mockRejectedValue(
      Object.assign(new Error('No MFA methods configured'), { name: 'MfaVerificationServiceError', statusCode: 400 }),
    )

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { reauth: { methodType: 'totp', payload: { code: '123456' } } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(403)
    expect(mockFailureLimiter.recordFailure).toHaveBeenCalled()
  })

  test('returns 429 when the per-principal failure budget is exhausted', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })
    mockFailureLimiter.isExhausted.mockResolvedValue(true)

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { reauth: { currentPassword: 'correct-password' } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(429)
    expect(harness.userService.verifyPassword).not.toHaveBeenCalled()
  })

  test('tells a passwordless customer without methods to set a password instead of failing re-authentication', async () => {
    const harness = createHarness({ passwordless: true })

    const response = await setupProvider(
      buildRequest('/provider/totp', 'POST', { reauth: { currentPassword: 'anything' } }),
      providerParams(),
    )

    expect(response.status).toBe(403)
    expect(await readBody(response)).toEqual({
      error: 'Set a password for your account before adding a sign-in method.',
      code: 'password_required',
    })
    expect(harness.userService.verifyPassword).not.toHaveBeenCalled()
    expect(mockFailureLimiter.recordFailure).not.toHaveBeenCalled()
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('treats a password re-authentication of a passwordless customer with methods as a failure', async () => {
    const harness = createHarness({ passwordless: true, methods: [buildMethod(METHOD_ID)] })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { reauth: { currentPassword: 'anything' } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(403)
    expect(await readBody(response)).toEqual({ error: 'Re-authentication failed.' })
    expect(mockFailureLimiter.recordFailure).toHaveBeenCalled()
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('rejects a provider outside an enforced portal policy before re-authentication', async () => {
    const harness = createHarness({
      methods: [buildMethod(METHOD_ID)],
      policy: { isEnforced: true, allowedMethods: ['totp'], enforcementDeadline: null },
    })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { reauth: { currentPassword: 'correct-password' } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(403)
    expect(await readBody(response)).toEqual({ error: 'This MFA method is not allowed by the portal policy.' })
    expect(harness.mfaEnforcementService.resolveEffectivePolicy).toHaveBeenCalledWith(TENANT_ID, ORG_ID, 'portal')
    expect(harness.userService.verifyPassword).not.toHaveBeenCalled()
    expect(harness.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('allows any provider when the portal policy is not enforced', async () => {
    const harness = createHarness({
      methods: [buildMethod(METHOD_ID)],
      policy: { isEnforced: false, allowedMethods: ['totp'], enforcementDeadline: null },
    })

    const response = await setupProvider(
      buildRequest('/provider/passkey', 'POST', { reauth: { currentPassword: 'correct-password' } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(200)
    expect(harness.mfaService.setupMethod).toHaveBeenCalled()
  })

  test('returns 404 when customer_accounts is unavailable', async () => {
    createHarness({ customerAccountsAvailable: false })

    const response = await setupProvider(buildRequest('/provider/totp', 'POST', {}), providerParams())

    expect(response.status).toBe(404)
  })
})

describe('PUT /portal/mfa/provider/[providername]', () => {
  test('first method returns recovery codes and revokes every other portal session', async () => {
    const harness = createHarness()

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', { setupId: 'setup-1', payload: { code: '123456' } }),
      providerParams(),
    )

    expect(response.status).toBe(200)
    expect(harness.mfaService.confirmMethod).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      'setup-1',
      { code: '123456' },
      'totp',
      expect.anything(),
    )
    expect(harness.mfaService.generateRecoveryCodes).toHaveBeenCalledWith({ type: 'customer_user', id: CUSTOMER_ID })
    expect(harness.mfaVerificationService.runWithEnrollmentConfirmationLock).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      TENANT_ID,
      expect.any(Function),
      { mode: 'wait' },
    )
    expect(harness.mfaVerificationService.expirePendingEnrollmentChallenges).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID, invalidatePendingSetups: true },
    )
    expect(harness.sessionService.revokeOtherUserSessions).toHaveBeenCalledWith(CUSTOMER_ID, SESSION_ID)
    expect(await readBody(response)).toEqual({ ok: true, recoveryCodes: ['AAAAA11111', 'BBBBB22222'] })
  })

  test('additional methods neither return recovery codes nor revoke sessions, preserve concurrent setups when an allowed method exists, and still expire pending enrolment challenges', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })

    const response = await confirmProvider(
      buildRequest('/provider/passkey', 'PUT', { setupId: 'setup-2', payload: { credential: {} } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(200)
    expect(await readBody(response)).toEqual({ ok: true })
    expect(harness.mfaVerificationService.expirePendingEnrollmentChallenges).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID, invalidatePendingSetups: false },
    )
    expect(harness.mfaService.generateRecoveryCodes).not.toHaveBeenCalled()
    expect(harness.sessionService.revokeOtherUserSessions).not.toHaveBeenCalled()
  })

  test('confirming an allowed method when only a disallowed method existed invalidates stale pending setups', async () => {
    const harness = createHarness({
      methods: [buildMethod(METHOD_ID, { type: 'totp' })],
      policy: { isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline: null },
    })

    const response = await confirmProvider(
      buildRequest('/provider/passkey', 'PUT', { setupId: 'setup-2', payload: { credential: {} } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(200)
    expect(harness.mfaVerificationService.expirePendingEnrollmentChallenges).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID, invalidatePendingSetups: true },
    )
  })

  test('rejects confirming a provider outside an enforced portal policy', async () => {
    const harness = createHarness({
      methods: [buildMethod(METHOD_ID)],
      policy: { isEnforced: true, allowedMethods: ['totp'], enforcementDeadline: null },
    })

    const response = await confirmProvider(
      buildRequest('/provider/passkey', 'PUT', { setupId: 'setup-2', payload: { credential: {} } }),
      providerParams('passkey'),
    )

    expect(response.status).toBe(403)
    expect(await readBody(response)).toEqual({ error: 'This MFA method is not allowed by the portal policy.' })
    expect(harness.mfaService.confirmMethod).not.toHaveBeenCalled()
  })

  test('rejects cross-site confirmation', async () => {
    const harness = createHarness()

    const response = await confirmProvider(
      buildRequest('/provider/totp', 'PUT', { setupId: 'setup-1' }, { 'sec-fetch-site': 'cross-site' }),
      providerParams(),
    )

    expect(response.status).toBe(403)
    expect(harness.mfaService.confirmMethod).not.toHaveBeenCalled()
  })

  test('requires a setup id', async () => {
    createHarness()

    const response = await confirmProvider(buildRequest('/provider/totp', 'PUT', {}), providerParams())

    expect(response.status).toBe(400)
  })
})

describe('DELETE /portal/mfa/methods/[id]', () => {
  test('requires re-authentication in the body', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID), buildMethod(SECOND_METHOD_ID)] })

    const response = await removeMethod(buildRequest(`/methods/${METHOD_ID}`, 'DELETE', {}), methodParams(METHOD_ID))

    expect(response.status).toBe(403)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  test('returns 409 when removing the last method while the portal policy is enforced', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })
    harness.commandBus.execute.mockRejectedValueOnce(new CrudHttpError(409, {
      error: 'Cannot remove the last MFA method while MFA is enforced.',
    }))

    const response = await removeMethod(
      buildRequest(`/methods/${METHOD_ID}`, 'DELETE', { reauth: { currentPassword: 'correct-password' } }),
      methodParams(METHOD_ID),
    )

    expect(response.status).toBe(409)
    expect(harness.commandBus.execute).toHaveBeenCalledTimes(1)
  })

  test('removes a method through the command with the customer principal', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID), buildMethod(SECOND_METHOD_ID, { type: 'passkey' })] })

    const response = await removeMethod(
      buildRequest(`/methods/${METHOD_ID}`, 'DELETE', { reauth: { currentPassword: 'correct-password' } }),
      methodParams(METHOD_ID),
    )

    expect(response.status).toBe(200)
    expect(harness.commandBus.execute).toHaveBeenCalledWith('security.mfa.method.remove', {
      input: { id: METHOD_ID },
      ctx: expect.objectContaining({
        auth: { sub: CUSTOMER_ID, tenantId: TENANT_ID, orgId: ORG_ID, principalType: 'customer_user' },
        selectedOrganizationId: ORG_ID,
      }),
    })
  })

  test('returns 404 for a method outside the JWT tenant', async () => {
    const harness = createHarness({
      methods: [buildMethod(METHOD_ID), buildMethod(FOREIGN_METHOD_ID, { tenantId: OTHER_TENANT_ID })],
    })

    const response = await removeMethod(
      buildRequest(`/methods/${FOREIGN_METHOD_ID}`, 'DELETE', { reauth: { currentPassword: 'correct-password' } }),
      methodParams(FOREIGN_METHOD_ID),
    )

    expect(response.status).toBe(404)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  test('rejects cross-site removal', async () => {
    createHarness({ methods: [buildMethod(METHOD_ID)] })

    const response = await removeMethod(
      buildRequest(`/methods/${METHOD_ID}`, 'DELETE', {}, { 'sec-fetch-site': 'cross-site' }),
      methodParams(METHOD_ID),
    )

    expect(response.status).toBe(403)
  })
})

describe('POST /portal/mfa/reauth/prepare', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      JWT_SECRET: 'test-only-portal-passkey-reauth-signing-secret',
    })
  })

  afterEach(() => jest.restoreAllMocks())

  test('prepares passkey proof for a passwordless user and binds it to the current session', async () => {
    const harness = createHarness({ passwordless: true, methods: [buildMethod(METHOD_ID, { type: 'passkey' })] })
    const prepare = await preparePasskeyReauth(buildRequest('/reauth/prepare', 'POST'))
    expect(prepare.status).toBe(200)
    const { challengeToken } = await readBody(prepare)
    const assertion = {
      reauth: { methodType: 'passkey', challengeToken, payload: { response: { id: 'test-credential' } } },
    }
    const originalAuth = await getCustomerAuthFromRequest(buildRequest('/status', 'GET'))
    if (!originalAuth) throw new Error('[internal] Missing test auth')
    jest.mocked(getCustomerAuthFromRequest).mockResolvedValueOnce({ ...originalAuth, sid: FOREIGN_METHOD_ID })
    const wrongSession = await regenerateRecoveryCodes(buildRequest('/recovery-codes/regenerate', 'POST', assertion))
    expect(wrongSession.status).toBe(403)
    expect(harness.mfaVerificationService.verifyChallenge).not.toHaveBeenCalled()

    harness.mfaVerificationService.verifyChallenge.mockResolvedValueOnce(true)
    const refreshed = await regenerateRecoveryCodes(buildRequest('/recovery-codes/regenerate', 'POST', assertion))
    expect(refreshed.status).toBe(200)
    expect(harness.mfaVerificationService.verifyChallenge).toHaveBeenCalledWith(
      'challenge-1', 'passkey', assertion.reauth.payload, expect.objectContaining({ audience: 'portal' }),
      { userId: CUSTOMER_ID, principalType: 'customer_user' },
    )
    expect(harness.userService.verifyPassword).not.toHaveBeenCalled()
  })
})

describe('POST /portal/mfa/recovery-codes/regenerate', () => {
  test('requires re-authentication when a method is active', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })

    const response = await regenerateRecoveryCodes(buildRequest('/recovery-codes/regenerate', 'POST', {}))

    expect(response.status).toBe(403)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  test('regenerates codes for the customer principal after password re-authentication', async () => {
    const harness = createHarness({ methods: [buildMethod(METHOD_ID)] })

    const response = await regenerateRecoveryCodes(
      buildRequest('/recovery-codes/regenerate', 'POST', { reauth: { currentPassword: 'correct-password' } }),
    )

    expect(response.status).toBe(200)
    expect(await readBody(response)).toEqual({ ok: true, recoveryCodes: ['CCCCC33333'] })
    expect(harness.commandBus.execute).toHaveBeenCalledWith('security.mfa.recovery_codes.regenerate', {
      input: {},
      ctx: expect.objectContaining({
        auth: expect.objectContaining({ sub: CUSTOMER_ID, principalType: 'customer_user' }),
      }),
    })
  })

  test('returns 403 without the manage feature', async () => {
    createHarness({ hasManageFeature: false, methods: [buildMethod(METHOD_ID)] })

    const response = await regenerateRecoveryCodes(
      buildRequest('/recovery-codes/regenerate', 'POST', { reauth: { currentPassword: 'correct-password' } }),
    )

    expect(response.status).toBe(403)
  })

  test('returns 409 when the customer has zero active MFA methods', async () => {
    const harness = createHarness({ methods: [] })

    const response = await regenerateRecoveryCodes(
      buildRequest('/recovery-codes/regenerate', 'POST', { reauth: { currentPassword: 'correct-password' } }),
    )

    expect(response.status).toBe(409)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })
})
