/** @jest-environment node */
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const mockRequestPasswordReset = jest.fn()
const mockLoggerError = jest.fn()
const mockReportError = jest.fn()
const mockSendStaffCredentialEmail = jest.fn()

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

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => (name === 'authService' ? { requestPasswordReset: mockRequestPasswordReset } : null),
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

jest.mock('@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail', () => ({
  sendStaffCredentialEmail: (...args: unknown[]) => mockSendStaffCredentialEmail(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null })),
}))

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))

const { POST } = require('@open-mercato/core/modules/auth/api/reset')

const originalEnv = process.env

function resetRequest(email: string) {
  return new Request('https://app.example.com/api/auth/reset', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email }).toString(),
  })
}

describe('POST /api/auth/reset — no tenant encryption key (D45)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv, APP_URL: 'https://app.example.com' }
  })

  afterAll(() => {
    process.env = originalEnv
  })

  test('answers the generic 500 with no code when the account lookup has no key', async () => {
    const cause = new EncryptionUnavailableError({ retryAfterSeconds: 30 })
    mockRequestPasswordReset.mockRejectedValue(cause)

    const response = await POST(resetRequest('existing@example.com'))

    expect(response.status).toBe(500)
    expect(response.headers.get('Retry-After')).toBeNull()
    const body = await response.json()
    expect(body).toEqual({ ok: false, error: 'An error occurred. Please try again.' })
    expect(body).not.toHaveProperty('code')
    expect(JSON.stringify(body)).not.toMatch(/ENCRYPTION_UNAVAILABLE/)
    expect(mockSendStaffCredentialEmail).not.toHaveBeenCalled()
  })

  test('logs the cause and reports it with the encryption code', async () => {
    const cause = new EncryptionUnavailableError({ retryAfterSeconds: 30 })
    mockRequestPasswordReset.mockRejectedValue(cause)

    await POST(resetRequest('existing@example.com'))

    expect(mockLoggerError).toHaveBeenCalledWith('Unhandled auth route error', expect.objectContaining({ scope: 'auth.reset', err: cause }))
    expect(mockReportError).toHaveBeenCalledWith(cause, expect.objectContaining({ module: 'auth', code: 'auth.encryption_unavailable' }))
  })

  test('an unknown account still gets the normal 200 (D43)', async () => {
    mockRequestPasswordReset.mockResolvedValue(null)

    const response = await POST(resetRequest('unknown@example.com'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('any other failure keeps propagating', async () => {
    const cause = new Error('connect ECONNREFUSED')
    mockRequestPasswordReset.mockRejectedValue(cause)

    await expect(POST(resetRequest('existing@example.com'))).rejects.toBe(cause)
    expect(mockReportError).not.toHaveBeenCalled()
  })
})
