/** @jest-environment node */

import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const mockFindOneWithDecryption = jest.fn()
const mockCreateEmailVerification = jest.fn()
const mockSendEmail = jest.fn()
const mockUrlForCustomerOrg = jest.fn()
const mockFindOrganizationInTenant = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerUrl', () => ({
  urlForCustomerOrg: (...args: unknown[]) => mockUrlForCustomerOrg(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/organizationLookup', () => ({
  findOrganizationInTenant: (...args: unknown[]) => mockFindOrganizationInTenant(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/emails/CustomerSignupVerificationEmail', () => ({
  __esModule: true,
  default: jest.fn((props: unknown) => ({ component: 'CustomerSignupVerificationEmail', props })),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/emails/CustomerExistingAccountEmail', () => ({
  __esModule: true,
  default: jest.fn((props: unknown) => ({ component: 'CustomerExistingAccountEmail', props })),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    child: () => ({
      error: (...args: unknown[]) => mockLoggerError(...args),
      warn: (...args: unknown[]) => mockLoggerWarn(...args),
    }),
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))

import handle, { metadata } from '@open-mercato/core/modules/customer_accounts/workers/signupEmailDelivery'
import {
  CUSTOMER_SIGNUP_EMAIL_QUEUE,
  CUSTOMER_SIGNUP_EMAIL_WORKER_ID,
  isCustomerSignupEmailJobPayload,
} from '@open-mercato/core/modules/customer_accounts/lib/signupEmailQueue'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const fakeEm = { id: 'fake-em' }

const ctx = {
  jobId: 'job-1',
  attemptNumber: 1,
  queueName: CUSTOMER_SIGNUP_EMAIL_QUEUE,
  resolve: jest.fn((token: string) => {
    if (token === 'em') return fakeEm
    if (token === 'customerTokenService') return { createEmailVerification: mockCreateEmailVerification }
    return null
  }),
}

function makeJob(payload: unknown) {
  return { id: 'job-1', payload, createdAt: new Date().toISOString() }
}

describe('customer_accounts:signup-email-delivery worker (#14973)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv, APP_URL: 'https://portal.example.test' }
    mockFindOneWithDecryption.mockResolvedValue({
      id: userId,
      tenantId,
      organizationId,
      email: 'customer@example.com',
      isActive: true,
      emailVerifiedAt: null,
      createdAt: new Date(),
    })
    mockCreateEmailVerification.mockResolvedValue('raw-verification-token')
    mockUrlForCustomerOrg.mockImplementation(async (_orgId: string, suffix: string) => `https://custom.example.test${suffix}`)
    mockFindOrganizationInTenant.mockResolvedValue({ id: organizationId, slug: 'acme' })
    mockSendEmail.mockResolvedValue(undefined)
  })

  afterAll(() => {
    process.env = { ...originalEnv }
  })

  it('declares the expected queue metadata', () => {
    expect(metadata).toEqual({
      queue: CUSTOMER_SIGNUP_EMAIL_QUEUE,
      id: CUSTOMER_SIGNUP_EMAIL_WORKER_ID,
      concurrency: 5,
    })
  })

  it('validates job payloads strictly', () => {
    expect(isCustomerSignupEmailJobPayload({
      kind: 'verification',
      userId,
      tenantId,
      organizationId,
      locale: 'en',
    })).toBe(true)
    expect(isCustomerSignupEmailJobPayload({
      kind: 'existing-account',
      userId,
      tenantId,
      organizationId,
      locale: 'pl',
    })).toBe(true)
    expect(isCustomerSignupEmailJobPayload(null)).toBe(false)
    expect(isCustomerSignupEmailJobPayload({ kind: 'unknown', userId, tenantId, organizationId, locale: 'en' })).toBe(false)
    expect(isCustomerSignupEmailJobPayload({ kind: 'verification', userId: '', tenantId, organizationId, locale: 'en' })).toBe(false)
  })

  it('mints a verification token and delivers verification email for a pending user', async () => {
    const createdAt = new Date()
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: userId,
      tenantId,
      organizationId,
      email: 'new@example.com',
      isActive: true,
      emailVerifiedAt: null,
      createdAt,
    })

    await handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx)

    expect(mockCreateEmailVerification).toHaveBeenCalledWith(userId, tenantId, createdAt, undefined, { replaceUnused: true })
    expect(mockUrlForCustomerOrg).toHaveBeenCalledWith(
      organizationId,
      '/verify?token=raw-verification-token',
      expect.objectContaining({ container: expect.any(Object) }),
    )
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'new@example.com',
      tenantId,
      organizationId,
      react: expect.objectContaining({
        component: 'CustomerSignupVerificationEmail',
        props: expect.objectContaining({
          verifyUrl: 'https://custom.example.test/verify?token=raw-verification-token',
        }),
      }),
    }))
  })

  it('falls back to platform URL via findOrganizationInTenant when urlForCustomerOrg fails', async () => {
    mockUrlForCustomerOrg.mockRejectedValueOnce(new Error('domain lookup unavailable'))

    await handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx)

    expect(mockFindOrganizationInTenant).toHaveBeenCalledWith(fakeEm, organizationId, tenantId)
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      react: expect.objectContaining({
        props: expect.objectContaining({
          verifyUrl: 'https://portal.example.test/acme/portal/verify?token=raw-verification-token',
        }),
      }),
    }))
  })

  it('delivers existing-account notice in default locale without minting any verification token', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: userId,
      tenantId,
      organizationId,
      email: 'existing@example.com',
      isActive: true,
      emailVerifiedAt: new Date(),
      createdAt: new Date(0),
    })

    await handle(makeJob({ kind: 'existing-account', userId, tenantId, organizationId, locale: 'pl' }), ctx)

    expect(mockCreateEmailVerification).not.toHaveBeenCalled()
    expect(mockUrlForCustomerOrg).toHaveBeenCalledWith(
      organizationId,
      '/login',
      expect.objectContaining({ container: expect.any(Object) }),
    )
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'existing@example.com',
      subject: 'You already have a portal account',
      tenantId,
      organizationId,
      react: expect.objectContaining({
        component: 'CustomerExistingAccountEmail',
        props: expect.objectContaining({
          loginUrl: 'https://custom.example.test/login',
        }),
      }),
    }))
  })

  it('falls back to platform login URL for existing-account notices when urlForCustomerOrg fails', async () => {
    mockUrlForCustomerOrg.mockRejectedValueOnce(new Error('no custom domain'))

    await handle(makeJob({ kind: 'existing-account', userId, tenantId, organizationId, locale: 'en' }), ctx)

    expect(mockFindOrganizationInTenant).toHaveBeenCalledWith(fakeEm, organizationId, tenantId)
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      react: expect.objectContaining({
        props: expect.objectContaining({
          loginUrl: 'https://portal.example.test/acme/portal/login',
        }),
      }),
    }))
  })

  it('skips verification delivery when the user is missing, already verified, inactive, expired, logged in, revoked, or scope-mismatched', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    await handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx)

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: userId, tenantId, organizationId, email: 'a@example.com', isActive: true, emailVerifiedAt: new Date(), createdAt: new Date(),
    })
    await handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx)

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: userId, tenantId, organizationId, email: 'a@example.com', isActive: false, emailVerifiedAt: null, createdAt: new Date(),
    })
    await handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx)

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: userId, tenantId, organizationId, email: 'a@example.com', isActive: true, emailVerifiedAt: null, createdAt: new Date(0),
    })
    await handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx)

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: userId, tenantId, organizationId, email: 'a@example.com', isActive: true, emailVerifiedAt: null, lastLoginAt: new Date(), createdAt: new Date(),
    })
    await handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx)

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: userId, tenantId, organizationId, email: 'a@example.com', isActive: true, emailVerifiedAt: null, sessionsRevokedAt: new Date(), createdAt: new Date(),
    })
    await handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx)

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: userId, tenantId: 'other-tenant', organizationId, email: 'a@example.com', isActive: true, emailVerifiedAt: null, createdAt: new Date(),
    })
    await handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx)

    expect(mockCreateEmailVerification).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('ignores malformed payloads with a warning and does not throw', async () => {
    await expect(handle(makeJob({ broken: true }), ctx)).resolves.toBeUndefined()
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('logs, reports telemetry, and rethrows on email delivery failure so the queue retries', async () => {
    const failure = new Error('smtp down')
    mockSendEmail.mockRejectedValueOnce(failure)

    await expect(
      handle(makeJob({ kind: 'verification', userId, tenantId, organizationId, locale: 'en' }), ctx),
    ).rejects.toThrow('smtp down')

    expect(mockLoggerError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      module: 'customer_accounts',
      code: 'customer_accounts.signup_verification_email_failed',
    })

    const existingFailure = new Error('smtp down 2')
    mockSendEmail.mockRejectedValueOnce(existingFailure)

    await expect(
      handle(makeJob({ kind: 'existing-account', userId, tenantId, organizationId, locale: 'en' }), ctx),
    ).rejects.toThrow('smtp down 2')

    expect(mockReportError).toHaveBeenCalledWith(existingFailure, {
      module: 'customer_accounts',
      code: 'customer_accounts.signup_existing_account_email_failed',
    })
  })

  it('reports encryption outage with dedicated code and rethrows for retry', async () => {
    const kmsError = new EncryptionUnavailableError()
    mockFindOneWithDecryption.mockRejectedValueOnce(kmsError)

    await expect(
      handle(makeJob({ kind: 'existing-account', userId, tenantId, organizationId, locale: 'en' }), ctx),
    ).rejects.toThrow(EncryptionUnavailableError)

    expect(mockReportError).toHaveBeenCalledWith(kmsError, {
      module: 'customer_accounts',
      code: 'customer_accounts.signup_email_encryption_unavailable',
    })
  })

  it.each(['verification', 'existing-account'] as const)(
    'times out hung %s delivery for retry, handles late rejection, and permits the next job',
    async (kind) => {
      jest.useFakeTimers()
      try {
        let rejectDelivery: ((error: Error) => void) | undefined
        mockSendEmail.mockReturnValueOnce(new Promise<never>((_resolve, reject) => {
          rejectDelivery = reject
        }))

        const job = makeJob({ kind, userId, tenantId, organizationId, locale: 'en' })
        const failure = expect(handle(job, ctx)).rejects.toThrow(
          '[internal] Customer signup email delivery timed out',
        )

        await jest.advanceTimersByTimeAsync(29_999)
        expect(mockReportError).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(1)
        await failure

        expect(mockLoggerError).toHaveBeenCalledTimes(1)
        expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
          module: 'customer_accounts',
          code: kind === 'verification'
            ? 'customer_accounts.signup_verification_email_failed'
            : 'customer_accounts.signup_existing_account_email_failed',
        })
        expect(jest.getTimerCount()).toBe(0)

        rejectDelivery?.(new Error('late provider rejection'))
        await jest.advanceTimersByTimeAsync(0)
        await expect(handle(job, ctx)).resolves.toBeUndefined()

        expect(mockSendEmail).toHaveBeenCalledTimes(2)
        expect(mockReportError).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
      } finally {
        jest.useRealTimers()
      }
    },
  )
})
