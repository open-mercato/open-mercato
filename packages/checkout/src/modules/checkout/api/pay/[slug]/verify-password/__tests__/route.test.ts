import { readBoundedRequestBytes, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks/body'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { checkRateLimit } from '@open-mercato/shared/lib/ratelimit/helpers'
import polishCheckout from '../../../../../i18n/pl.json'
import { verifyCheckoutPassword } from '../../../../../lib/utils'
import { POST } from '../route'

const LINK_ID = '11111111-1111-4111-8111-111111111111'

jest.mock('@open-mercato/shared/lib/webhooks/body', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/webhooks/body'),
  readBoundedRequestBytes: jest.fn(jest.requireActual('@open-mercato/shared/lib/webhooks/body').readBoundedRequestBytes),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  checkRateLimit: jest.fn(),
  getClientIp: jest.fn(() => '127.0.0.1'),
  RATE_LIMIT_FALLBACK_KEY: 'global',
  RATE_LIMIT_UNAVAILABLE_KEY: 'api.errors.rateLimitUnavailable',
  RATE_LIMIT_UNAVAILABLE_FALLBACK: 'Service temporarily unavailable. Please try again later.',
}))

jest.mock('../../../../../lib/utils', () => ({
  ...jest.requireActual('../../../../../lib/utils'),
  verifyCheckoutPassword: jest.fn(),
  signCheckoutAccessToken: jest.fn(() => 'signed-token'),
}))

function verifyRequest() {
  return POST(
    new Request('https://merchant.example/api/checkout/pay/donate/verify-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'letmein' }),
    }),
    { params: { slug: 'donate' } },
  )
}

describe('POST /api/checkout/pay/[slug]/verify-password', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(checkRateLimit as jest.Mock).mockResolvedValue(null)
    ;(verifyCheckoutPassword as jest.Mock).mockResolvedValue(true)
    jest.mocked(resolveTranslations).mockResolvedValue({
      locale: 'en',
      dict: {},
      t: createTranslator({}),
      translate: createFallbackTranslator({}),
    })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rateLimiterService') return { trustProxyDepth: 0 }
        if (name === 'em') return {}
        throw new Error(`Unknown dependency: ${name}`)
      },
    })
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({
      id: LINK_ID,
      slug: 'donate',
      status: 'active',
      passwordHash: 'hashed',
    })
  })

  it('accepts a correct password when the limiter allows the request', async () => {
    const response = await verifyRequest()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
  })

  it('returns 413 after rate limiting and before password verification', async () => {
    jest.mocked(readBoundedRequestBytes).mockRejectedValueOnce(new WebhookBodyTooLargeError(16))

    expect((await verifyRequest()).status).toBe(413)
    expect(jest.mocked(checkRateLimit).mock.invocationCallOrder[0]).toBeLessThan(
      jest.mocked(readBoundedRequestBytes).mock.invocationCallOrder[0],
    )
    expect(verifyCheckoutPassword).not.toHaveBeenCalled()
  })

  it('asks the limiter to fail closed', async () => {
    await verifyRequest()

    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ failClosed: true }),
    )
  })

  it('returns 503 without verifying the password when the limiter cannot decide', async () => {
    ;(checkRateLimit as jest.Mock).mockRejectedValue(new Error('backing store unreachable'))

    const response = await verifyRequest()

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Service temporarily unavailable. Please try again later.',
    })
    expect(verifyCheckoutPassword).not.toHaveBeenCalled()
  })

  it('fails closed when password limiting is enabled but no limiter is registered', async () => {
    jest.mocked(createRequestContainer).mockResolvedValue({
      hasRegistration: (name: string) => name !== 'rateLimiterService',
      resolve: (name: string) => {
        throw new Error(`[internal] Unknown dependency: ${name}`)
      },
    } as Awaited<ReturnType<typeof createRequestContainer>>)

    const response = await verifyRequest()

    expect(response.status).toBe(503)
    expect(checkRateLimit).not.toHaveBeenCalled()
    expect(verifyCheckoutPassword).not.toHaveBeenCalled()
  })

  it('passes a 503 from the limiter straight through', async () => {
    ;(checkRateLimit as jest.Mock).mockResolvedValue(
      new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }),
    )

    const response = await verifyRequest()

    expect(response.status).toBe(503)
    expect(verifyCheckoutPassword).not.toHaveBeenCalled()
  })

  it('returns localized Polish 429 copy when password attempts are throttled', async () => {
    const polishDict = { ...polishCheckout }
    jest.mocked(resolveTranslations).mockResolvedValueOnce({
      locale: 'pl',
      dict: polishDict,
      t: createTranslator(polishDict),
      translate: createFallbackTranslator(polishDict),
    })
    ;(checkRateLimit as jest.Mock).mockImplementationOnce(
      async (_service: unknown, _config: unknown, _key: string, errorMessage: string) =>
        new Response(JSON.stringify({ error: errorMessage }), { status: 429 }),
    )

    const response = await verifyRequest()

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: 'Zbyt wiele prób wprowadzenia hasła. Spróbuj ponownie później.',
    })
    expect(verifyCheckoutPassword).not.toHaveBeenCalled()
  })

  it('returns localized Polish 503 copy via RATE_LIMIT_UNAVAILABLE_KEY when the limiter fails closed', async () => {
    const polishUnavailable = 'Usługa jest chwilowo niedostępna. Spróbuj ponownie później.'
    const polishDict = {
      ...polishCheckout,
      'api.errors.rateLimitUnavailable': polishUnavailable,
    }
    jest.mocked(resolveTranslations).mockResolvedValue({
      locale: 'pl',
      dict: polishDict,
      t: createTranslator(polishDict),
      translate: createFallbackTranslator(polishDict),
    })

    ;(checkRateLimit as jest.Mock).mockRejectedValueOnce(new Error('backing store unreachable'))
    const thrownResponse = await verifyRequest()
    expect(thrownResponse.status).toBe(503)
    expect(await thrownResponse.json()).toEqual({ error: polishUnavailable })

    ;(checkRateLimit as jest.Mock).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }),
    )
    const degradedResponse = await verifyRequest()
    expect(degradedResponse.status).toBe(503)
    expect(await degradedResponse.json()).toEqual({ error: polishUnavailable })

    expect(verifyCheckoutPassword).not.toHaveBeenCalled()
  })
})
