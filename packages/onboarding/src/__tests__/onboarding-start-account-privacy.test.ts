const findOneWithDecryption = jest.fn()
const createOrUpdateRequest = jest.fn()
const clearLastEmailSent = jest.fn()
const sendEmail = jest.fn()
const getSecurityEmailBaseUrl = jest.fn()
const executeNoticeSql = jest.fn()
const resolveRateLimiterService = jest.fn()
const loadDictionary = jest.fn(async (_locale: string) => ({} as Record<string, string>))
const mockResolvePublicLegalHost = jest.fn()
const mockResolveCurrentLegalDocument = jest.fn()

const mockReportError = jest.fn()
let mockEncryptionService: unknown = undefined

const originalSelfServiceOnboardingEnabled = process.env.SELF_SERVICE_ONBOARDING_ENABLED

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    hasRegistration: (name: string) => name !== 'legalEntityService',
    resolve: (name: string) => {
      if (name === 'em') return { flush: jest.fn(), getConnection: () => ({ execute: executeNoticeSql }) }
      if (name === 'tenantEncryptionService') return mockEncryptionService
      if (name === 'rateLimiterService') return resolveRateLimiterService()
      if (name === 'publicLegalHostResolver') return mockResolvePublicLegalHost
      if (name === 'legalDocumentService') return { resolveCurrent: mockResolveCurrentLegalDocument }
      throw new Error(`[internal] unexpected resolve(${name})`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/aes', () => ({
  lookupHashCandidates: (email: string) => [`candidate:${email}`],
  hashForLookup: (email: string) => `hash:${email}`,
}))

jest.mock('@open-mercato/shared/lib/url', () => ({
  getSecurityEmailBaseUrl: (...args: unknown[]) => getSecurityEmailBaseUrl(...args),
  mapSecurityEmailUrlError: (error: unknown) => {
    if (error instanceof Error && error.message === 'APP_URL missing') {
      return { status: 500, body: { error: 'Self-service onboarding is not configured.' } }
    }
    return null
  },
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: (locale: string) => loadDictionary(locale),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/service', () => ({
  OnboardingService: jest.fn().mockImplementation(() => ({ createOrUpdateRequest, clearLastEmailSent })),
}))

jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({
  User: class User {},
}))

import { clearRegisteredLocales, registerLocales, restrictLocales } from '@open-mercato/shared/lib/i18n/locale-registry'
import { POST } from '../modules/onboarding/api/post/onboarding'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { OnboardingStartInput } from '../modules/onboarding/data/validators'

type UserLookup = { $or?: Array<{ email?: string }> }

const EXISTING_EMAIL = 'has-account@example.com'
const NEW_EMAIL = 'no-account@example.com'
const BASE_URL = 'https://app.example.com'

type ProbeResult = { status: number; body: unknown }

function submission(email: string, locale?: string) {
  return {
    ...(locale ? { locale } : {}),
    email,
    firstName: 'Mallory',
    lastName: 'Prober',
    organizationName: 'Probe Industries',
    password: 'Str0ng!Passw0rd',
    confirmPassword: 'Str0ng!Passw0rd',
    termsAccepted: true,
    marketingConsent: false,
  }
}

async function probe(email: string, locale?: string): Promise<ProbeResult> {
  const response = await POST(new Request(`${BASE_URL}/api/onboarding/onboarding`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: new URL(BASE_URL).host },
    body: JSON.stringify(submission(email, locale)),
  }))
  return { status: response.status, body: await response.json() }
}

type RenderedNode = { props?: { href?: unknown; children?: unknown } }

function collectStrings(node: unknown, into: string[] = []): string[] {
  if (node == null || typeof node === 'boolean') return into
  if (typeof node === 'string' || typeof node === 'number') {
    into.push(String(node))
    return into
  }
  if (Array.isArray(node)) {
    for (const child of node) collectStrings(child, into)
    return into
  }
  if (typeof node === 'object') {
    const props = (node as RenderedNode).props
    if (!props) return into
    if (typeof props.href === 'string') into.push(props.href)
    collectStrings(props.children, into)
  }
  return into
}

function noticeEmailCall() {
  return sendEmail.mock.calls.find((call) => call[0]?.subject === 'About your Open Mercato account')
}

function verificationEmailCall() {
  return sendEmail.mock.calls.find((call) => call[0]?.subject === 'Confirm your email to finish onboarding')
}

beforeEach(() => {
  jest.clearAllMocks()
  loadDictionary.mockImplementation(async () => ({}))
  process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'
  getSecurityEmailBaseUrl.mockReturnValue(BASE_URL)
  mockResolvePublicLegalHost.mockResolvedValue({ class: 'unknown' })
  mockResolveCurrentLegalDocument.mockResolvedValue(null)
  sendEmail.mockResolvedValue(undefined)
  executeNoticeSql.mockImplementation(async (sql: string) => {
    if (sql.trim().toLowerCase().startsWith('insert into "onboarding_existing_account_notices"')) {
      return [{ id: 'notice-1', last_notice_sent_at: new Date() }]
    }
    return { rowCount: 1 }
  })
  resolveRateLimiterService.mockImplementation(() => {
    throw new Error('[internal] rateLimiterService is not registered')
  })
  findOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: UserLookup) => {
    const probed = where?.$or?.[0]?.email
    return probed === EXISTING_EMAIL ? { id: 'user-1', email: EXISTING_EMAIL } : null
  })
  createOrUpdateRequest.mockImplementation(async (input: OnboardingStartInput) => ({
    request: {
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      organizationName: input.organizationName,
      marketingConsent: false,
      lastEmailSentAt: new Date(),
    },
    token: 'verification-token',
  }))
})

afterAll(() => {
  if (originalSelfServiceOnboardingEnabled === undefined) {
    delete process.env.SELF_SERVICE_ONBOARDING_ENABLED
  } else {
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = originalSelfServiceOnboardingEnabled
  }
})

describe('onboarding start does not disclose whether an email already has an account', () => {
  it('answers identically for an address with an account and one without', async () => {
    const existing = await probe(EXISTING_EMAIL)
    const fresh = await probe(NEW_EMAIL)

    expect(existing.status).toBe(200)
    expect(existing.body).toEqual({ ok: true, email: EXISTING_EMAIL })
    expect(fresh.status).toBe(existing.status)
    expect(fresh.body).toEqual({ ok: true, email: NEW_EMAIL })
  })

  it('answers identically inside the pending-verification window', async () => {
    createOrUpdateRequest.mockRejectedValueOnce(new Error('PENDING_REQUEST:7'))

    const throttled = await probe(NEW_EMAIL)

    expect(throttled.status).toBe(200)
    expect(throttled.body).toEqual({ ok: true, email: NEW_EMAIL })
  })

  it('answers identically when the outbound email fails on either branch', async () => {
    sendEmail.mockRejectedValue(new Error('smtp down'))

    const existing = await probe(EXISTING_EMAIL)
    const fresh = await probe(NEW_EMAIL)

    expect(existing.status).toBe(502)
    expect(fresh.status).toBe(502)
    expect(existing.body).toEqual(fresh.body)
    expect(clearLastEmailSent).toHaveBeenCalledTimes(1)
    expect(clearLastEmailSent).toHaveBeenCalledWith(expect.objectContaining({ email: NEW_EMAIL }))
  })

  it('answers identically when the base URL is misconfigured on either branch', async () => {
    getSecurityEmailBaseUrl.mockImplementation(() => {
      throw new Error('APP_URL missing')
    })

    const existing = await probe(EXISTING_EMAIL)
    const fresh = await probe(NEW_EMAIL)

    expect(existing.status).toBe(500)
    expect(fresh.status).toBe(500)
    expect(existing.body).toEqual(fresh.body)
  })
})

describe('onboarding start handles the existing account out of band', () => {
  it('emails the address owner a neutral notice instead of a verification link', async () => {
    await probe(EXISTING_EMAIL)

    expect(verificationEmailCall()).toBeUndefined()
    expect(createOrUpdateRequest).not.toHaveBeenCalled()

    const notice = noticeEmailCall()
    expect(notice?.[0].to).toBe(EXISTING_EMAIL)

    const rendered = collectStrings(notice?.[0].react)
    expect(rendered).toContain(`${BASE_URL}/login`)
    expect(rendered).toContain('You already have an account')
    for (const submitterSupplied of ['Mallory', 'Prober', 'Probe Industries']) {
      expect(rendered.some((text) => text.includes(submitterSupplied))).toBe(false)
    }
  })

  it('sends the verification email for an address without an account', async () => {
    await probe(NEW_EMAIL)

    expect(noticeEmailCall()).toBeUndefined()
    expect(verificationEmailCall()?.[0].to).toBe(NEW_EMAIL)
  })

  it('passes the terms snapshot for the request host to the onboarding request writer', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const documentId = '22222222-2222-4222-8222-222222222222'
    const contentHash = 'sha256:example-content'
    mockResolvePublicLegalHost.mockResolvedValue({ class: 'tenant', tenantId })
    mockResolveCurrentLegalDocument.mockResolvedValue({ id: documentId, version: 3, contentHash })

    const response = await probe(NEW_EMAIL, 'pl')

    expect(response.status).toBe(200)
    const requestHeaders = mockResolvePublicLegalHost.mock.calls[0]?.[0]
    expect(requestHeaders?.get('host')).toBe('app.example.com')
    expect(mockResolveCurrentLegalDocument).toHaveBeenCalledWith('terms', { tenantId }, 'pl')
    expect(createOrUpdateRequest).toHaveBeenCalledWith(expect.objectContaining({ email: NEW_EMAIL }), {
      termsSnapshot: {
        termsDocumentId: documentId,
        termsDocumentVersion: 3,
        termsDocumentContentHash: contentHash,
      },
    })
  })

  it('throttles the notice per address via the persisted window and still returns the accepted response', async () => {
    executeNoticeSql.mockResolvedValueOnce([])

    const throttled = await probe(EXISTING_EMAIL)

    expect(executeNoticeSql).toHaveBeenCalledWith(
      expect.stringContaining('insert into "onboarding_existing_account_notices"'),
      expect.arrayContaining([`hash:${EXISTING_EMAIL}`]),
      'all',
    )
    expect(noticeEmailCall()).toBeUndefined()
    expect(throttled.status).toBe(200)
    expect(throttled.body).toEqual({ ok: true, email: EXISTING_EMAIL })
  })

  it('releases the persisted notice window when the send fails so a retry behaves like the other branch', async () => {
    sendEmail.mockRejectedValueOnce(new Error('smtp down'))

    await probe(EXISTING_EMAIL)

    expect(executeNoticeSql).toHaveBeenCalledWith(
      expect.stringContaining('update "onboarding_existing_account_notices"'),
      expect.arrayContaining([`hash:${EXISTING_EMAIL}`]),
      'run',
    )
  })

  it('writes the notice in the instance default locale, not the one the submitter asked for', async () => {
    loadDictionary.mockImplementation(async (requested: string) => ({
      'onboarding.existingAccountEmail.heading': requested === 'en' ? 'Default locale heading' : 'Submitter locale heading',
      'onboarding.email.heading': requested === 'en' ? 'Default locale welcome' : 'Submitter locale welcome',
    }))

    await probe(EXISTING_EMAIL, 'pl')

    const rendered = collectStrings(noticeEmailCall()?.[0].react)
    expect(rendered).toContain('Default locale heading')
    expect(rendered).not.toContain('Submitter locale heading')
  })

  it('still writes the verification email in the locale the submitter asked for', async () => {
    loadDictionary.mockImplementation(async (requested: string) => ({
      'onboarding.email.heading': requested === 'en' ? 'Default locale welcome' : 'Submitter locale welcome',
    }))

    await probe(NEW_EMAIL, 'pl')

    const rendered = collectStrings(verificationEmailCall()?.[0].react)
    expect(rendered).toContain('Submitter locale welcome')
  })

  it('writes the verification email in the default locale when the app does not serve the requested one', async () => {
    restrictLocales(['en', 'pl'])
    loadDictionary.mockImplementation(async (requested: string) => ({
      'onboarding.email.heading': requested === 'en' ? 'Default locale welcome' : 'Submitter locale welcome',
    }))

    try {
      await probe(NEW_EMAIL, 'de')
    } finally {
      restrictLocales(null)
    }

    const rendered = collectStrings(verificationEmailCall()?.[0].react)
    expect(rendered).toContain('Default locale welcome')
    expect(loadDictionary).not.toHaveBeenCalledWith('de')
  })

  it('writes the verification email in the default locale for an app-registered locale without an allow-list', async () => {
    registerLocales(['cs'])
    loadDictionary.mockImplementation(async (requested: string) => ({
      'onboarding.email.heading': requested === 'en' ? 'Default locale welcome' : 'Submitter locale welcome',
    }))

    try {
      await probe(NEW_EMAIL, 'cs')
    } finally {
      clearRegisteredLocales()
    }

    const rendered = collectStrings(verificationEmailCall()?.[0].react)
    expect(rendered).toContain('Default locale welcome')
    expect(loadDictionary).not.toHaveBeenCalledWith('cs')
  })

  it('records the rendered marketing wording for a served custom locale while using the default verification locale', async () => {
    registerLocales(['cs'])
    const marketingLabelText = 'Localized marketing wording'
    loadDictionary.mockImplementation(async (requested: string): Promise<Record<string, string>> => requested === 'cs'
      ? { 'onboarding.form.marketingLabel': marketingLabelText }
      : { 'onboarding.email.heading': 'Default locale welcome' })

    try {
      const response = await POST(new Request(`${BASE_URL}/api/onboarding/onboarding`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: new URL(BASE_URL).host },
        body: JSON.stringify({ ...submission(NEW_EMAIL, 'cs'), marketingConsent: true, marketingLabelText }),
      }))

      expect(response.status).toBe(200)
      expect(createOrUpdateRequest).toHaveBeenCalledWith(
        expect.objectContaining({ locale: 'cs', marketingConsent: true }),
        expect.objectContaining({ renderedMarketingLabel: marketingLabelText }),
      )
      expect(collectStrings(verificationEmailCall()?.[0].react)).toContain('Default locale welcome')
    } finally {
      clearRegisteredLocales()
    }
  })

  it('fails open and sends the notice when the DB throttle store errors', async () => {
    executeNoticeSql.mockRejectedValueOnce(new Error('db unavailable'))

    const existing = await probe(EXISTING_EMAIL)

    expect(noticeEmailCall()?.[0].to).toBe(EXISTING_EMAIL)
    expect(existing.status).toBe(200)
  })

  describe('during a key outage (D38)', () => {
    const originalEnv = { ...process.env }
    const keyBytes = Buffer.alloc(32, 7).toString('base64')
    const requestedKeys: string[] = []

    function useEncryption(keyAvailable: boolean) {
      const dek = (keyId: string) => {
        requestedKeys.push(keyId)
        return keyAvailable ? { tenantId: keyId, key: keyBytes, fetchedAt: Date.now() } : null
      }
      const kms: KmsService = {
        isHealthy: () => keyAvailable,
        getTenantDek: async (keyId: string) => dek(keyId),
        createTenantDek: async (keyId: string) => dek(keyId),
        getCachedTenantDek: () => null,
      }
      mockEncryptionService = new TenantDataEncryptionService({ execute: async () => [] } as never, { kms, isolatedKeyCache: true })
    }

    beforeEach(() => {
      process.env = { ...originalEnv, SELF_SERVICE_ONBOARDING_ENABLED: 'true', TENANT_DATA_ENCRYPTION: 'yes' }
      delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
      delete process.env.OM_KMS_DRIVER
      requestedKeys.length = 0
    })

    afterEach(() => {
      mockEncryptionService = undefined
      process.env = { ...originalEnv }
    })

    it('answers an existing and a new e-mail with the same generic error before the account lookup', async () => {
      useEncryption(false)

      const existing = await probe(EXISTING_EMAIL)
      const fresh = await probe(NEW_EMAIL)

      expect(existing).toEqual(fresh)
      expect(existing.status).toBe(500)
      expect(existing.body).toEqual({ ok: false, error: 'Something went wrong. Please try again later.' })
      expect(findOneWithDecryption).not.toHaveBeenCalled()
      expect(createOrUpdateRequest).not.toHaveBeenCalled()
      expect(sendEmail).not.toHaveBeenCalled()
      expect(requestedKeys.every((keyId) => keyId === 'system:onboarding:onboarding_request')).toBe(true)
      expect(mockReportError).toHaveBeenCalledWith(
        expect.objectContaining({ status: 503 }),
        expect.objectContaining({ code: 'onboarding.start_encryption_unavailable' }),
      )
    })

    it('proceeds for both e-mails when the system key is available', async () => {
      useEncryption(true)

      expect((await probe(EXISTING_EMAIL)).status).toBe(200)
      expect((await probe(NEW_EMAIL)).status).toBe(200)
      expect(createOrUpdateRequest).toHaveBeenCalledTimes(1)
    })

    it('proceeds under the plaintext policy', async () => {
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
      useEncryption(false)

      expect((await probe(NEW_EMAIL)).status).toBe(200)
      expect(mockReportError).not.toHaveBeenCalled()
    })
  })
})
