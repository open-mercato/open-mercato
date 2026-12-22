const findOneWithDecryption = jest.fn()
const createOrUpdateRequest = jest.fn()
const clearLastEmailSent = jest.fn()
const sendEmail = jest.fn()
const enqueueOnboardingSignupEmail = jest.fn()
const getSecurityEmailBaseUrl = jest.fn()
const executeNoticeSql = jest.fn()
const resolveRateLimiterService = jest.fn()
const loadDictionary = jest.fn(async (_locale: string) => ({} as Record<string, string>))
const mockResolvePublicLegalHost = jest.fn()
const mockResolveCurrentLegalDocument = jest.fn()
const mockHashPassword = jest.fn(async () => 'equalized-hash')

const mockReportError = jest.fn()
let mockEncryptionService: unknown = undefined

const originalSelfServiceOnboardingEnabled = process.env.SELF_SERVICE_ONBOARDING_ENABLED
const originalAdminEmail = process.env.ADMIN_EMAIL

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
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

jest.mock('@open-mercato/shared/lib/auth/passwordHasher', () => ({
  getPasswordHasher: () => ({
    hash: (...args: unknown[]) => mockHashPassword(...args),
  }),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/signup-email-queue', () => ({
  ONBOARDING_SIGNUP_EMAIL_QUEUE: 'onboarding-signup-email',
  ONBOARDING_SIGNUP_EMAIL_WORKER_ID: 'onboarding:signup-email-delivery',
  enqueueOnboardingSignupEmail: (...args: unknown[]) => enqueueOnboardingSignupEmail(...args),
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
import { openApi, POST } from '../modules/onboarding/api/post/onboarding'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { OnboardingStartInput } from '../modules/onboarding/data/validators'

type UserLookup = { $or?: Array<{ email?: string }> }

const EXISTING_EMAIL = 'has-account@example.com'
const NEW_EMAIL = 'no-account@example.com'
const BASE_URL = 'https://app.example.com'
const REQUEST_ID = 'req-new-1'
const REQUESTED_AT = new Date('2026-12-21T11:00:00.000Z')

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

function noticeJob() {
  return enqueueOnboardingSignupEmail.mock.calls.find((call) => call[0]?.kind === 'existing-account-notice')?.[0]
}

function verificationJob() {
  return enqueueOnboardingSignupEmail.mock.calls.find((call) => call[0]?.kind === 'verification')?.[0]
}

function adminJob() {
  return enqueueOnboardingSignupEmail.mock.calls.find((call) => call[0]?.kind === 'admin-notification')?.[0]
}

beforeEach(() => {
  jest.clearAllMocks()
  loadDictionary.mockImplementation(async () => ({}))
  process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'
  delete process.env.ADMIN_EMAIL
  getSecurityEmailBaseUrl.mockReturnValue(BASE_URL)
  mockResolvePublicLegalHost.mockResolvedValue({ class: 'unknown' })
  mockResolveCurrentLegalDocument.mockResolvedValue(null)
  sendEmail.mockResolvedValue(undefined)
  enqueueOnboardingSignupEmail.mockResolvedValue('job-1')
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
    return probed === EXISTING_EMAIL
      ? { id: 'user-1', email: EXISTING_EMAIL, tenantId: 'tenant-1', organizationId: 'org-1' }
      : null
  })
  createOrUpdateRequest.mockImplementation(async (input: OnboardingStartInput) => ({
    request: {
      id: REQUEST_ID,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      organizationName: input.organizationName,
      marketingConsent: false,
      lastEmailSentAt: REQUESTED_AT,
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
  if (originalAdminEmail === undefined) {
    delete process.env.ADMIN_EMAIL
  } else {
    process.env.ADMIN_EMAIL = originalAdminEmail
  }
})

describe('onboarding start does not disclose whether an email already has an account', () => {
  it('answers identically for an address with an account and one without without sending email inline', async () => {
    process.env.ADMIN_EMAIL = 'admin@example.com'

    const existing = await probe(EXISTING_EMAIL)
    const fresh = await probe(NEW_EMAIL)

    expect(existing.status).toBe(200)
    expect(existing.body).toEqual({ ok: true, email: EXISTING_EMAIL })
    expect(fresh.status).toBe(existing.status)
    expect(fresh.body).toEqual({ ok: true, email: NEW_EMAIL })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(mockHashPassword).toHaveBeenCalledWith('Str0ng!Passw0rd')
  })

  it('answers identically inside the pending-verification window', async () => {
    createOrUpdateRequest.mockRejectedValueOnce(new Error('PENDING_REQUEST:7'))

    const throttled = await probe(NEW_EMAIL)

    expect(throttled.status).toBe(200)
    expect(throttled.body).toEqual({ ok: true, email: NEW_EMAIL })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(enqueueOnboardingSignupEmail).not.toHaveBeenCalled()
  })

  it('answers identically when enqueueing outbound email fails on either branch', async () => {
    enqueueOnboardingSignupEmail.mockRejectedValue(new Error('queue unavailable'))

    const existing = await probe(EXISTING_EMAIL)
    const fresh = await probe(NEW_EMAIL)

    expect(existing.status).toBe(502)
    expect(fresh.status).toBe(502)
    expect(existing.body).toEqual(fresh.body)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(clearLastEmailSent).toHaveBeenCalledTimes(1)
    expect(clearLastEmailSent).toHaveBeenCalledWith(expect.objectContaining({ email: NEW_EMAIL }))
    expect(executeNoticeSql).toHaveBeenCalledWith(
      expect.stringContaining('update "onboarding_existing_account_notices"'),
      expect.arrayContaining([`hash:${EXISTING_EMAIL}`]),
      'run',
    )
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'queue unavailable' }),
      expect.objectContaining({ module: 'onboarding', code: 'onboarding.start_email_enqueue_failed' }),
    )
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
    expect(enqueueOnboardingSignupEmail).not.toHaveBeenCalled()
  })

  it('documents queued outbound delivery and timing guarantees in OpenAPI', () => {
    const description = openApi.methods?.POST?.description ?? ''
    expect(description).toContain('onboarding-signup-email')
    expect(description).toContain('queue')
    expect(description).not.toContain('sends two emails where the existing-account branch sends one')
    const error502 = openApi.methods?.POST?.errors?.find((item) => item.status === 502)
    expect(error502?.description.toLowerCase()).toContain('queue')
  })
})

describe('onboarding start queues outbound signup emails without inline SMTP or sensitive payloads', () => {
  it('enqueues a neutral existing-account notice referencing only userId and trusted scope', async () => {
    process.env.ADMIN_EMAIL = 'admin@example.com'

    await probe(EXISTING_EMAIL, 'pl')

    expect(sendEmail).not.toHaveBeenCalled()
    expect(verificationJob()).toBeUndefined()
    expect(adminJob()).toBeUndefined()
    expect(createOrUpdateRequest).not.toHaveBeenCalled()

    const job = noticeJob()
    expect(job).toEqual({
      kind: 'existing-account-notice',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      requestedAt: expect.any(String),
    })
    const serialized = JSON.stringify(job)
    for (const secretOrPii of [EXISTING_EMAIL, 'Mallory', 'Prober', 'Probe Industries', 'Str0ng!Passw0rd', 'pl']) {
      expect(serialized).not.toContain(secretOrPii)
    }
  })

  it('enqueues both verification and admin notification jobs for a new address when ADMIN_EMAIL is set', async () => {
    process.env.ADMIN_EMAIL = 'admin@example.com'

    const response = await probe(NEW_EMAIL, 'pl')

    expect(response.status).toBe(200)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(noticeJob()).toBeUndefined()

    expect(verificationJob()).toEqual({
      kind: 'verification',
      requestId: REQUEST_ID,
      locale: 'pl',
      requestedAt: REQUESTED_AT.toISOString(),
    })
    expect(adminJob()).toEqual({
      kind: 'admin-notification',
      requestId: REQUEST_ID,
      locale: 'pl',
      requestedAt: REQUESTED_AT.toISOString(),
    })

    const serialized = JSON.stringify(enqueueOnboardingSignupEmail.mock.calls)
    for (const secretOrPii of [NEW_EMAIL, 'verification-token', 'Mallory', 'Prober', 'Probe Industries', 'Str0ng!Passw0rd', 'admin@example.com']) {
      expect(serialized).not.toContain(secretOrPii)
    }
  })

  it('skips enqueueing the admin notification when ADMIN_EMAIL is unset', async () => {
    delete process.env.ADMIN_EMAIL

    const response = await probe(NEW_EMAIL)

    expect(response.status).toBe(200)
    expect(verificationJob()).toBeDefined()
    expect(adminJob()).toBeUndefined()
  })

  it('still returns 200 when admin notification enqueue fails after verification is queued', async () => {
    process.env.ADMIN_EMAIL = 'admin@example.com'
    enqueueOnboardingSignupEmail
      .mockResolvedValueOnce('job-verify')
      .mockRejectedValueOnce(new Error('admin queue hiccup'))

    const response = await probe(NEW_EMAIL)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ ok: true, email: NEW_EMAIL })
    expect(clearLastEmailSent).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'admin queue hiccup' }),
      expect.objectContaining({ module: 'onboarding', code: 'onboarding.admin_email_enqueue_failed' }),
    )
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
    expect(noticeJob()).toBeUndefined()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(throttled.status).toBe(200)
    expect(throttled.body).toEqual({ ok: true, email: EXISTING_EMAIL })
  })

  it('enqueues the verification job with the default locale when the app does not serve the requested one', async () => {
    restrictLocales(['en', 'pl'])
    try {
      await probe(NEW_EMAIL, 'de')
    } finally {
      restrictLocales(null)
    }

    expect(verificationJob()?.locale).toBe('en')
    expect(loadDictionary).not.toHaveBeenCalledWith('de')
  })

  it('enqueues the verification job with the default locale for an app-registered locale without an allow-list', async () => {
    registerLocales(['cs'])
    try {
      await probe(NEW_EMAIL, 'cs')
    } finally {
      clearRegisteredLocales()
    }

    expect(verificationJob()?.locale).toBe('en')
    expect(loadDictionary).not.toHaveBeenCalledWith('cs')
  })

<<<<<<< HEAD
  it('fails open and sends the notice when the DB throttle store errors', async () => {
=======
  it('records the rendered marketing wording for a served custom locale while enqueueing the default verification locale', async () => {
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
      expect(verificationJob()?.locale).toBe('en')
    } finally {
      clearRegisteredLocales()
    }
  })

  it('fails open and enqueues the notice when the DB throttle store errors', async () => {
>>>>>>> 5f3c05a085 (fix(onboarding): queue public signup emails to close timing oracle (#5693) (#13589))
    executeNoticeSql.mockRejectedValueOnce(new Error('db unavailable'))

    const existing = await probe(EXISTING_EMAIL)

    expect(noticeJob()).toEqual(expect.objectContaining({
      kind: 'existing-account-notice',
      userId: 'user-1',
    }))
    expect(sendEmail).not.toHaveBeenCalled()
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

    it('answers an existing and a new e-mail with the same generic error before lookup, hashing, or enqueueing', async () => {
      useEncryption(false)

      const existing = await probe(EXISTING_EMAIL)
      const fresh = await probe(NEW_EMAIL)

      expect(existing).toEqual(fresh)
      expect(existing.status).toBe(500)
      expect(existing.body).toEqual({ ok: false, error: 'Something went wrong. Please try again later.' })
      expect(findOneWithDecryption).not.toHaveBeenCalled()
      expect(mockHashPassword).not.toHaveBeenCalled()
      expect(createOrUpdateRequest).not.toHaveBeenCalled()
      expect(enqueueOnboardingSignupEmail).not.toHaveBeenCalled()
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
      expect(enqueueOnboardingSignupEmail).toHaveBeenCalledTimes(2)
    })

    it('proceeds under the plaintext policy', async () => {
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
      useEncryption(false)

      expect((await probe(NEW_EMAIL)).status).toBe(200)
      expect(mockReportError).not.toHaveBeenCalled()
    })
  })
})
