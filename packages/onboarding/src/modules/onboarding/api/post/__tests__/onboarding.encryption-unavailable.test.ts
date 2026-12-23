/** @jest-environment node */
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import defaultEncryptionMaps from '@open-mercato/onboarding/modules/onboarding/encryption'

const mockFindOneWithDecryption = jest.fn()
const mockClaimExistingAccountNoticeWindow = jest.fn()
const mockReleaseExistingAccountNoticeWindow = jest.fn()
const mockEnqueueOnboardingSignupEmail = jest.fn()
const mockCreateOrUpdateRequest = jest.fn()
const mockSendEmail = jest.fn()
const mockReportError = jest.fn()
const mockLoggerError = jest.fn()
const mockHashPassword = jest.fn(async () => 'equalized-hash')
let mockEncryptionService: TenantDataEncryptionService | null = null

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/existing-account-notice', () => ({
  claimExistingAccountNoticeWindow: (...args: unknown[]) => mockClaimExistingAccountNoticeWindow(...args),
  releaseExistingAccountNoticeWindow: (...args: unknown[]) => mockReleaseExistingAccountNoticeWindow(...args),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/signup-email-queue', () => ({
  enqueueOnboardingSignupEmail: (...args: unknown[]) => mockEnqueueOnboardingSignupEmail(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/passwordHasher', () => ({
  getPasswordHasher: () => ({
    hash: (...args: unknown[]) => mockHashPassword(...args),
  }),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/service', () => ({
  OnboardingService: jest.fn().mockImplementation(() => ({
    createOrUpdateRequest: (...args: unknown[]) => mockCreateOrUpdateRequest(...args),
  })),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/emails/VerificationEmail', () => ({
  __esModule: true,
  default: jest.fn(() => '<verification-email />'),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/emails/AdminNotificationEmail', () => ({
  __esModule: true,
  default: jest.fn(() => '<admin-email />'),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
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

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'tenantEncryptionService') return mockEncryptionService
      if (name === 'em') return { flush: async () => undefined }
      return null
    },
  })),
}))

const { POST } = require('@open-mercato/onboarding/modules/onboarding/api/post/onboarding')

const originalEnv = process.env
const keyBytes = Buffer.alloc(32, 7).toString('base64')

function useSystemKey(available: boolean) {
  const kms: KmsService = {
    isHealthy: () => available,
    getTenantDek: async (keyId: string) => (available ? { tenantId: keyId, key: keyBytes, fetchedAt: Date.now() } : null),
    createTenantDek: async (keyId: string) => (available ? { tenantId: keyId, key: keyBytes, fetchedAt: Date.now() } : null),
    getCachedTenantDek: () => null,
  }
  mockEncryptionService = new TenantDataEncryptionService({ execute: async () => [] } as never, { kms, isolatedKeyCache: true })
}

function startRequest(email: string, extra?: { marketingConsent: boolean; marketingLabelText?: string }) {
  return new Request('https://app.example.com/api/onboarding/onboarding', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      firstName: 'Probe',
      lastName: 'User',
      organizationName: 'Probe Org',
      password: 'Valid-Password-123!',
      confirmPassword: 'Valid-Password-123!',
      termsAccepted: true,
      ...extra,
    }),
  })
}

async function start(email: string) {
  const response = await POST(startRequest(email))
  return { status: response.status, body: await response.json() }
}

describe('onboarding encryption map (D38)', () => {
  test('onboarding_request keeps its system key scope', () => {
    const map = defaultEncryptionMaps.find((entry) => entry.entityId === 'onboarding:onboarding_request')
    expect(map?.keyScope).toBe('system')
  })
})

describe('POST /api/onboarding/onboarding — no system encryption key (D38, D45)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...originalEnv,
      SELF_SERVICE_ONBOARDING_ENABLED: 'true',
      APP_URL: 'https://app.example.com',
      TENANT_DATA_ENCRYPTION: 'yes',
    }
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete process.env.OM_KMS_DRIVER
    delete process.env.ADMIN_EMAIL
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: { $or: Array<{ email?: string }> }) =>
      where.$or[0]?.email === 'existing@example.com' ? { id: 'user-1', email: 'existing@example.com' } : null,
    )
    mockClaimExistingAccountNoticeWindow.mockResolvedValue({
      outcome: 'claimed',
      claimedAt: new Date('2026-12-21T11:00:00.000Z'),
      claimedInDb: true,
    })
    mockReleaseExistingAccountNoticeWindow.mockResolvedValue(undefined)
    mockEnqueueOnboardingSignupEmail.mockResolvedValue('job-1')
    mockSendEmail.mockResolvedValue(undefined)
    mockCreateOrUpdateRequest.mockImplementation(async (input: { email: string }) => ({
      request: {
        id: 'req-1',
        email: input.email,
        firstName: 'Probe',
        lastName: 'User',
        organizationName: 'Probe Org',
        marketingConsent: false,
        lastEmailSentAt: new Date('2026-12-21T11:00:00.000Z'),
      },
      token: 'verify-token',
    }))
  })

  afterEach(() => {
    mockEncryptionService = null
  })

  afterAll(() => {
    process.env = originalEnv
  })

  test('an existing and a new e-mail get the same generic error, without an account lookup', async () => {
    useSystemKey(false)

    const existing = await start('existing@example.com')
    const created = await start('new@example.com')

    expect(existing).toEqual(created)
    expect(existing.status).toBe(500)
    expect(existing.body).toEqual({ ok: false, error: 'Something went wrong. Please try again later.' })
    expect(existing.body).not.toHaveProperty('code')
    expect(JSON.stringify(existing.body)).not.toContain('ENCRYPTION_UNAVAILABLE')
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockHashPassword).not.toHaveBeenCalled()
    expect(mockCreateOrUpdateRequest).not.toHaveBeenCalled()
    expect(mockClaimExistingAccountNoticeWindow).not.toHaveBeenCalled()
    expect(mockEnqueueOnboardingSignupEmail).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockLoggerError).toHaveBeenCalledWith('Onboarding start failed', expect.objectContaining({ err: expect.objectContaining({ status: 503 }) }))
    expect(mockReportError).toHaveBeenCalledTimes(2)
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ status: 503 }),
      expect.objectContaining({ module: 'onboarding', code: 'onboarding.start_encryption_unavailable' }),
    )
  })

  test('rejects mismatched marketing wording before checking account state', async () => {
    const response = await POST(startRequest('new@example.com', {
      marketingConsent: true,
      marketingLabelText: 'A different consent label',
    }))

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      fieldErrors: { marketingConsent: expect.any(String) },
    })
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockCreateOrUpdateRequest).not.toHaveBeenCalled()
  })

  test('an omitted marketing label uses server-rendered evidence', async () => {
    useSystemKey(true)

    const response = await POST(startRequest('new@example.com', { marketingConsent: true }))

    expect(response.status).toBe(200)
    expect(mockCreateOrUpdateRequest).toHaveBeenCalledWith(
      expect.objectContaining({ marketingConsent: true, locale: 'en' }),
      expect.objectContaining({
        renderedMarketingLabel: expect.stringContaining('direct marketing from the operator of this service'),
      }),
    )
  })

  test('with the system key available an existing and a new e-mail both get the normal accepted answer (D43; the route answers 200)', async () => {
    useSystemKey(true)

    const existing = await start('existing@example.com')
    const created = await start('new@example.com')

    expect(existing.status).toBe(200)
    expect(created.status).toBe(200)
    expect(existing.body).toEqual({ ok: true, email: 'existing@example.com' })
    expect(created.body).toEqual({ ok: true, email: 'new@example.com' })
    expect(mockClaimExistingAccountNoticeWindow).toHaveBeenCalledTimes(1)
    expect(mockCreateOrUpdateRequest).toHaveBeenCalledTimes(1)
    expect(mockEnqueueOnboardingSignupEmail).toHaveBeenCalledTimes(2)
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
  })
})
