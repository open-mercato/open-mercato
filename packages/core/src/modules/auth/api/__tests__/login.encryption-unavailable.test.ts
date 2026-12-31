/** @jest-environment node */
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const createRequestContainerMock = jest.fn()
const loggerErrorMock = jest.fn()
const reportErrorMock = jest.fn()

jest.mock('@open-mercato/telemetry', () => ({
  reportError: (...args: unknown[]) => reportErrorMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    error: (...args: unknown[]) => loggerErrorMock(...args),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({ signJwt: () => 'jwt-token' }))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  resetAuthRateLimit: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))

const { POST } = require('@open-mercato/core/modules/auth/api/login')

function loginRequest(email: string) {
  return new Request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email, password: 'whatever' }).toString(),
  })
}

function containerWhoseAccountLookupThrows(error: unknown) {
  return {
    resolve: (name: string) => {
      if (name === 'authService') {
        return {
          findUsersByEmail: async () => {
            throw error
          },
        }
      }
      if (name === 'eventBus') return { emitEvent: async () => undefined }
      if (name === 'em') return {}
      return null
    },
  }
}

describe('POST /api/auth/login — no tenant encryption key (D28)', () => {
  beforeEach(() => {
    registerApiInterceptors([])
    jest.clearAllMocks()
  })

  test('answers the generic 500 body, never the encryption 503, so accounts stay indistinguishable', async () => {
    createRequestContainerMock.mockResolvedValue(containerWhoseAccountLookupThrows(new EncryptionUnavailableError({ retryAfterSeconds: 30 })))

    const response = await POST(loginRequest('someone@example.com'))

    expect(response.status).toBe(500)
    expect(response.headers.get('Retry-After')).toBeNull()
    const serialized = JSON.stringify(await response.json())
    expect(JSON.parse(serialized)).toEqual({ ok: false, error: 'An error occurred. Please try again.' })
    expect(serialized).not.toMatch(/ENCRYPTION_UNAVAILABLE/)
  })

  test('logs the cause and reports it to telemetry with a stable code', async () => {
    const cause = new EncryptionUnavailableError({ retryAfterSeconds: 30 })
    createRequestContainerMock.mockResolvedValue(containerWhoseAccountLookupThrows(cause))

    await POST(loginRequest('someone@example.com'))

    expect(loggerErrorMock).toHaveBeenCalledWith('Unhandled auth route error', expect.objectContaining({ scope: 'auth.login', err: cause }))
    expect(reportErrorMock).toHaveBeenCalledWith(cause, expect.objectContaining({ module: 'auth', code: 'auth.encryption_unavailable' }))
  })

  test('an unknown account still gets the generic 401 (D43)', async () => {
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'authService') {
          return {
            findUsersByEmail: async () => [],
            verifyPassword: async () => false,
          }
        }
        if (name === 'eventBus') return { emitEvent: async () => undefined }
        if (name === 'em') return { findOne: jest.fn(async () => null) }
        return null
      },
    })

    const response = await POST(loginRequest('unknown@example.com'))

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  test('reports any other unhandled failure under the generic route code', async () => {
    const cause = new Error('connect ECONNREFUSED')
    createRequestContainerMock.mockResolvedValue(containerWhoseAccountLookupThrows(cause))

    await POST(loginRequest('someone@example.com'))

    expect(reportErrorMock).toHaveBeenCalledWith(cause, expect.objectContaining({ module: 'auth', code: 'auth.route_failed' }))
  })
})
