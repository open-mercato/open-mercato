const mockFindOneWithDecryption = jest.fn()
const mockCreateOrUpdateRequest = jest.fn()
const mockClearLastEmailSent = jest.fn()
const mockEnqueueOnboardingSignupEmail = jest.fn()
const mockGetSecurityEmailBaseUrl = jest.fn()
const mockLoadDictionary = jest.fn()
const mockEmitOnboardingEvent = jest.fn()
const mockStartProcessing = jest.fn()
const mockFindByToken = jest.fn()
const mockSetupInitialTenant = jest.fn()
const mockSendWorkspaceReadyEmail = jest.fn()
const mockHasPersistedWorkspace = jest.fn()

jest.mock('next/server', () => {
  const actual = jest.requireActual('next/server')
  return {
    ...actual,
    after: (callback: () => unknown) => {
      void callback()
    },
  }
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    hasRegistration: () => false,
    dispose: jest.fn(async () => undefined),
    resolve: (name: string) => {
      if (name === 'em') {
        return {
          fork: jest.fn(),
          flush: jest.fn(),
          getUnitOfWork: () => ({ unsetIdentity: jest.fn() }),
        }
      }
      if (name === 'tenantEncryptionService') return undefined
      throw new Error(`unexpected resolve(${name})`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/aes', () => ({
  lookupHashCandidates: (email: string) => [`candidate:${email}`],
  hashForLookup: (email: string) => `hash:${email}`,
}))

jest.mock('@open-mercato/shared/lib/url', () => ({
  getSecurityEmailBaseUrl: (...args: unknown[]) => mockGetSecurityEmailBaseUrl(...args),
  mapSecurityEmailUrlError: () => null,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: (...args: unknown[]) => mockLoadDictionary(...args),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/signup-email-queue', () => ({
  enqueueOnboardingSignupEmail: (...args: unknown[]) => mockEnqueueOnboardingSignupEmail(...args),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/service', () => ({
  OnboardingService: jest.fn().mockImplementation(() => ({
    createOrUpdateRequest: (...args: unknown[]) => mockCreateOrUpdateRequest(...args),
    clearLastEmailSent: (...args: unknown[]) => mockClearLastEmailSent(...args),
    findByToken: (...args: unknown[]) => mockFindByToken(...args),
    startProcessing: (...args: unknown[]) => mockStartProcessing(...args),
    resetProcessing: jest.fn(async () => true),
  })),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/verify-base-url', () => ({
  resolveVerifyRedirectBaseUrl: () => ({ ok: true, baseUrl: 'https://app.example.com' }),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/ready-email', () => ({
  sendWorkspaceReadyEmail: (...args: unknown[]) => mockSendWorkspaceReadyEmail(...args),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/consentClientIp', () => ({
  resolveConsentClientIp: jest.fn(() => null),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/tenant-continuation', () => ({
  hasPersistedWorkspace: (...args: unknown[]) => mockHasPersistedWorkspace(...args),
  runOnboardingIdentity: async <T>(fn: () => Promise<T>) => fn(),
  runOnboardingTenant: async <T>(_tenantId: string, fn: (container: unknown) => Promise<T>) => fn({}),
  withOnboardingSlowStepWarning: async <T>(_ms: number, fn: () => Promise<T>) => fn(),
}))

jest.mock('@open-mercato/core/modules/auth/lib/setup-app', () => ({
  setupInitialTenant: (...args: unknown[]) => mockSetupInitialTenant(...args),
}))

jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({
  User: class User {},
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/events', () => ({
  emitOnboardingEvent: (...args: unknown[]) => mockEmitOnboardingEvent(...args),
}))

import { POST, openApi as startOpenApi } from '../modules/onboarding/api/post/onboarding'
import { GET, openApi as verifyOpenApi } from '../modules/onboarding/api/get/onboarding/verify'
import {
  GET as GET_VERIFY_CONFIRM,
  POST as POST_VERIFY_CONFIRM,
  openApi as verifyConfirmOpenApi,
} from '../modules/onboarding/api/verify/route'
import {
  DEFAULT_JURISDICTION_BLOCKED_KEY,
  DEFAULT_JURISDICTION_BLOCKED_MESSAGE,
  DEFAULT_JURISDICTION_UNAVAILABLE_KEY,
  DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE,
  ONBOARDING_JURISDICTION_RULES_ENV,
} from '../modules/onboarding/lib/jurisdiction-screening'

const BASE_URL = 'https://app.example.com'
const TOKEN = 'b'.repeat(64)

function signupRequest(email: string, locale = 'pl') {
  return new Request(`${BASE_URL}/api/onboarding/onboarding`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: new URL(BASE_URL).host },
    body: JSON.stringify({
      email,
      firstName: 'Ada',
      lastName: 'Lovelace',
      organizationName: 'Analytical Engines',
      password: 'Str0ng!Passw0rd',
      confirmPassword: 'Str0ng!Passw0rd',
      termsAccepted: true,
      marketingConsent: false,
      locale,
    }),
  })
}

function verifyRequest() {
  return new Request(`${BASE_URL}/api/onboarding/onboarding/verify?token=${TOKEN}`)
}

describe('onboarding routes enforce jurisdiction screening before write boundaries', () => {
  const originalEnabled = process.env.SELF_SERVICE_ONBOARDING_ENABLED
  const originalRules = process.env[ONBOARDING_JURISDICTION_RULES_ENV]

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'
    delete process.env[ONBOARDING_JURISDICTION_RULES_ENV]
    mockGetSecurityEmailBaseUrl.mockReturnValue(BASE_URL)
    mockFindOneWithDecryption.mockResolvedValue(null)
    mockHasPersistedWorkspace.mockResolvedValue(true)
    mockEmitOnboardingEvent.mockResolvedValue(undefined)
    mockLoadDictionary.mockImplementation(async (locale: string) => {
      if (locale === 'en') {
        return {
          [DEFAULT_JURISDICTION_BLOCKED_KEY]: DEFAULT_JURISDICTION_BLOCKED_MESSAGE,
          [DEFAULT_JURISDICTION_UNAVAILABLE_KEY]: DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE,
        }
      }
      return {
        [DEFAULT_JURISDICTION_BLOCKED_KEY]: 'Polish translation must not be used for compliance notice.',
        [DEFAULT_JURISDICTION_UNAVAILABLE_KEY]: 'Polish unavailable must not be used.',
      }
    })
    mockCreateOrUpdateRequest.mockResolvedValue({
      request: {
        id: 'req-allowed',
        email: 'user@allowed.test',
        lastEmailSentAt: new Date('2026-12-22T10:00:00.000Z'),
      },
      token: 'verify-tok',
    })
    mockEnqueueOnboardingSignupEmail.mockResolvedValue('job-1')
  })

  afterAll(() => {
    if (originalEnabled === undefined) delete process.env.SELF_SERVICE_ONBOARDING_ENABLED
    else process.env.SELF_SERVICE_ONBOARDING_ENABLED = originalEnabled
    if (originalRules === undefined) delete process.env[ONBOARDING_JURISDICTION_RULES_ENV]
    else process.env[ONBOARDING_JURISDICTION_RULES_ENV] = originalRules
  })

  it('blocks POST /api/onboarding/onboarding with 403 English notice before account lookup, DB write, or email', async () => {
    process.env[ONBOARDING_JURISDICTION_RULES_ENV] = JSON.stringify([
      { id: 'synthetic-domain', kind: 'domain', value: 'restricted.test' },
    ])

    const response = await POST(signupRequest('alice@team.restricted.test', 'pl'))

    expect(response.status).toBe(403)
    expect(response.headers.get('content-language')).toBe('en')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      ok: false,
      error: DEFAULT_JURISDICTION_BLOCKED_MESSAGE,
    })
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockCreateOrUpdateRequest).not.toHaveBeenCalled()
    expect(mockEnqueueOnboardingSignupEmail).not.toHaveBeenCalled()
    expect(mockEmitOnboardingEvent).toHaveBeenCalledWith(
      'onboarding.signup.blocked',
      expect.objectContaining({
        ruleId: 'synthetic-domain',
        reason: 'rule_matched',
        phase: 'signup',
      }),
      { persistent: true, tenantId: null, organizationId: null },
    )
  })

  it('blocks POST /api/onboarding/onboarding with 503 English notice on malformed rule config', async () => {
    process.env[ONBOARDING_JURISDICTION_RULES_ENV] = '[{"id":"bad","kind":"country","value":"XX"}]'

    const response = await POST(signupRequest('alice@allowed.test', 'pl'))

    expect(response.status).toBe(503)
    expect(response.headers.get('content-language')).toBe('en')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      ok: false,
      error: DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE,
    })
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockCreateOrUpdateRequest).not.toHaveBeenCalled()
    expect(mockEnqueueOnboardingSignupEmail).not.toHaveBeenCalled()
  })

  it('allows POST /api/onboarding/onboarding for non-matching domains when rules are configured', async () => {
    process.env[ONBOARDING_JURISDICTION_RULES_ENV] = JSON.stringify([
      { id: 'synthetic-tld', kind: 'tld', value: 'blocked' },
    ])

    const response = await POST(signupRequest('alice@allowed.test', 'en'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, email: 'alice@allowed.test' })
    expect(mockCreateOrUpdateRequest).toHaveBeenCalledTimes(1)
    expect(mockEnqueueOnboardingSignupEmail).toHaveBeenCalledTimes(1)
  })

  it('blocks pending GET /api/onboarding/onboarding/verify with plain-text 403 before taking a processing lease', async () => {
    process.env[ONBOARDING_JURISDICTION_RULES_ENV] = JSON.stringify([
      { id: 'synthetic-tld', kind: 'tld', value: 'blocked', message: 'Custom English compliance notice.' },
    ])
    mockFindByToken.mockResolvedValue({
      id: 'req-pending-1',
      email: 'pending@corp.blocked',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
      tenantId: null,
      organizationId: null,
      processingStartedAt: null,
    })

    const response = await GET(verifyRequest())

    expect(response.status).toBe(403)
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(response.headers.get('content-language')).toBe('en')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('location')).toBeNull()
    expect(await response.text()).toBe('Custom English compliance notice.')
    expect(mockStartProcessing).not.toHaveBeenCalled()
    expect(mockSetupInitialTenant).not.toHaveBeenCalled()
    expect(mockSendWorkspaceReadyEmail).not.toHaveBeenCalled()
    expect(mockEmitOnboardingEvent).toHaveBeenCalledWith(
      'onboarding.signup.blocked',
      expect.objectContaining({
        ruleId: 'synthetic-tld',
        reason: 'rule_matched',
        phase: 'verify',
      }),
      { persistent: true, tenantId: null, organizationId: null },
    )
  })

  it('blocks pending GET /api/onboarding/onboarding/verify with plain-text 503 on malformed config', async () => {
    process.env[ONBOARDING_JURISDICTION_RULES_ENV] = 'not-valid-json'
    mockFindByToken.mockResolvedValue({
      id: 'req-pending-2',
      email: 'pending@allowed.test',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
      tenantId: null,
      organizationId: null,
      processingStartedAt: null,
    })

    const response = await GET(verifyRequest())

    expect(response.status).toBe(503)
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(response.headers.get('content-language')).toBe('en')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe(DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE)
    expect(mockStartProcessing).not.toHaveBeenCalled()
    expect(mockSetupInitialTenant).not.toHaveBeenCalled()
  })

  it('keeps existing provisioned-workspace recovery unaffected even when the stored email matches a later rule', async () => {
    process.env[ONBOARDING_JURISDICTION_RULES_ENV] = JSON.stringify([
      { id: 'synthetic-tld', kind: 'tld', value: 'blocked' },
    ])
    mockFindByToken.mockResolvedValue({
      id: 'req-completed-1',
      email: 'existing@corp.blocked',
      status: 'completed',
      expiresAt: new Date(Date.now() + 60_000),
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      preparationCompletedAt: new Date(),
      readyEmailSentAt: new Date(),
    })

    const response = await GET(verifyRequest())

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe(
      'https://app.example.com/login?tenant=11111111-1111-4111-8111-111111111111',
    )
    expect(mockEmitOnboardingEvent).not.toHaveBeenCalled()
  })

  it('blocks direct GET and POST /api/onboarding/verify for restricted pending requests before provisioning', async () => {
    process.env[ONBOARDING_JURISDICTION_RULES_ENV] = JSON.stringify([
      { id: 'synthetic-tld', kind: 'tld', value: 'blocked', message: 'Custom English compliance notice.' },
    ])
    mockFindByToken.mockResolvedValue({
      id: 'req-pending-confirm-1',
      email: 'pending@corp.blocked',
      firstName: 'Ada',
      lastName: 'Lovelace',
      organizationName: 'Analytical Engines',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
      tenantId: null,
      organizationId: null,
      processingStartedAt: null,
    })

    const getRes = await GET_VERIFY_CONFIRM(new Request(`${BASE_URL}/api/onboarding/verify?token=${TOKEN}`))
    expect(getRes.status).toBe(403)
    expect(getRes.headers.get('content-language')).toBe('en')
    expect(await getRes.json()).toEqual({ ok: false, error: 'Custom English compliance notice.' })

    const postRes = await POST_VERIFY_CONFIRM(
      new Request(`${BASE_URL}/api/onboarding/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: new URL(BASE_URL).host },
        body: JSON.stringify({
          token: TOKEN,
          firstName: 'Ada',
          lastName: 'Lovelace',
          organizationName: 'Analytical Engines',
          password: 'Str0ng!Passw0rd',
          confirmPassword: 'Str0ng!Passw0rd',
          locale: 'pl',
        }),
      }),
    )
    expect(postRes.status).toBe(403)
    expect(postRes.headers.get('content-language')).toBe('en')
    expect(await postRes.json()).toEqual({ ok: false, error: 'Custom English compliance notice.' })
    expect(mockStartProcessing).not.toHaveBeenCalled()
    expect(mockSetupInitialTenant).not.toHaveBeenCalled()
  })

  it('documents 403 and 503 outcomes in OpenAPI metadata for both routes', () => {
    expect(startOpenApi.methods?.POST?.errors?.map((item) => item.status)).toEqual(
      expect.arrayContaining([403, 503]),
    )
    expect(verifyOpenApi.methods?.GET?.errors?.map((item) => item.status)).toEqual(
      expect.arrayContaining([403, 503]),
    )
    expect(verifyConfirmOpenApi.methods?.GET?.errors?.map((item) => item.status)).toEqual(
      expect.arrayContaining([403, 503]),
    )
    expect(verifyConfirmOpenApi.methods?.POST?.errors?.map((item) => item.status)).toEqual(
      expect.arrayContaining([403, 503]),
    )
  })
})
