/** @jest-environment node */
import { after } from 'next/server'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const mockRequestPasswordReset = jest.fn()
const mockFindUsersByEmail = jest.fn()
const mockFindUserByEmailAndTenant = jest.fn()
const mockLoggerError = jest.fn()
const mockReportError = jest.fn()
const mockSendStaffCredentialEmail = jest.fn()

jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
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
    resolve: (name: string) => (name === 'authService' ? {
      requestPasswordReset: mockRequestPasswordReset,
      findUsersByEmail: mockFindUsersByEmail,
      findUserByEmailAndTenant: mockFindUserByEmailAndTenant,
    } : null),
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

jest.mock('@open-mercato/core/modules/auth/lib/resetEmailBudget', () => ({
  consumeStaffResetEmailBudget: jest.fn(async () => true),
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

  test.each([
    { email: 'existing@example.com', error: new EncryptionUnavailableError({ retryAfterSeconds: 30 }), code: 'auth.encryption_unavailable' },
    { email: 'existing@example.com', error: new Error('provider details including sensitive information'), code: 'auth.reset_failed' },
    { email: 'unknown@example.com', error: null, code: null },
  ])('keeps the generic response and reports deferred failures with safe diagnostics ($code)', async ({ email, error, code }) => {
    if (error) {
      mockFindUsersByEmail.mockResolvedValueOnce([{ id: 'user-1', email }])
      mockRequestPasswordReset.mockRejectedValueOnce(error)
    } else {
      mockFindUsersByEmail.mockResolvedValueOnce([])
    }

    const response = await POST(resetRequest(email))

    expect(response.status).toBe(200)
    expect(response.headers.get('Retry-After')).toBeNull()
    expect(await response.json()).toEqual({ ok: true })
    expect(mockRequestPasswordReset).not.toHaveBeenCalled()

    const callback = jest.mocked(after).mock.calls[0]?.[0]
    if (typeof callback !== 'function') throw new Error('Expected a reset callback')
    await callback()

    if (error) expect(mockRequestPasswordReset).toHaveBeenCalledWith(email, undefined)
    else expect(mockRequestPasswordReset).not.toHaveBeenCalled()
    expect(mockSendStaffCredentialEmail).not.toHaveBeenCalled()
    if (code) {
      expect(mockLoggerError).toHaveBeenCalledWith('Password reset background work failed', { code })
      expect(mockReportError).toHaveBeenCalledWith(new Error('Password reset background work failed'), { module: 'auth', code })
    } else {
      expect(mockReportError).not.toHaveBeenCalled()
    }
  })
})
