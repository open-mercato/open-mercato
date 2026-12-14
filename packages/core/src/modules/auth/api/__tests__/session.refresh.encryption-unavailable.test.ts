/** @jest-environment node */
import { GET, POST } from '@open-mercato/core/modules/auth/api/session/refresh'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { KmsDriverError } from '@open-mercato/shared/lib/encryption/kms-driver'

const refreshFromSessionToken = jest.fn()
const createRequestContainer = jest.fn()
const reportError = jest.fn()
const originalAppUrl = process.env.APP_URL

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => (key === 'api.errors.serviceUnavailable' ? 'Translated unavailable' : fallback ?? ''),
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/telemetry', () => ({
  reportError: (...args: unknown[]) => reportError(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: async () => ({ error: null }),
}))

function containerWithRefresh() {
  return {
    resolve: () => ({ refreshFromSessionToken: (...args: unknown[]) => refreshFromSessionToken(...args) }),
  }
}

function browserRefresh() {
  return new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend%2Fcustomers%2Fpeople', {
    headers: { cookie: 'session_token=session-token' },
  })
}

function apiRefresh() {
  return new Request('https://demo.openmercato.com/api/auth/session/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: 'refresh-token' }),
  })
}

describe('/api/auth/session/refresh while the key store is unavailable (F2)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env.APP_URL = 'https://demo.openmercato.com'
    createRequestContainer.mockResolvedValue(containerWithRefresh())
  })

  afterAll(() => {
    if (originalAppUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = originalAppUrl
  })

  it('GET sends the browser to the sign-in page with the unavailable notice and keeps the session cookies', async () => {
    refreshFromSessionToken.mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 2 }))

    const response = await GET(browserRefresh())

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe(
      'https://demo.openmercato.com/login?redirect=%2Fbackend%2Fcustomers%2Fpeople&reason=service_unavailable',
    )
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(reportError).toHaveBeenCalledWith(expect.any(EncryptionUnavailableError), expect.objectContaining({ code: 'auth.session_refresh_unavailable' }))
  })

  it('GET answers the same redirect when the selected KMS driver never started', async () => {
    createRequestContainer.mockRejectedValue(new KmsDriverError('unavailable', '[internal] The KMS driver failed its startup readiness check.'))

    const response = await GET(browserRefresh())

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toContain('reason=service_unavailable')
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('POST answers a translated retryable 503 and keeps the cookies', async () => {
    refreshFromSessionToken.mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 2 }))

    const response = await POST(apiRefresh())

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('2')
    expect(response.headers.get('set-cookie')).toBeNull()
    await expect(response.json()).resolves.toEqual({ ok: false, error: 'Translated unavailable' })
  })

  it('POST passes the error\'s own Retry-After through', async () => {
    refreshFromSessionToken.mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 30 }))

    const response = await POST(apiRefresh())

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('30')
  })

  it('POST answers the same 503 when the selected KMS driver never started', async () => {
    createRequestContainer.mockRejectedValue(new KmsDriverError('not_initialized', '[internal] not initialized'))

    const response = await POST(apiRefresh())

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('2')
    await expect(response.json()).resolves.toEqual({ ok: false, error: 'Translated unavailable' })
  })

  it('lets any other failure propagate', async () => {
    refreshFromSessionToken.mockRejectedValue(new Error('[internal] database down'))

    await expect(GET(browserRefresh())).rejects.toThrow('[internal] database down')
  })
})
