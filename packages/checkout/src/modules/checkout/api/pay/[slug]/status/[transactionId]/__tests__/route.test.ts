import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polishCheckout from '../../../../../../i18n/pl.json'
import { GET } from '../route'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

describe('GET /api/checkout/pay/[slug]/status/[transactionId] rate-limit localization', () => {
  const consume = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    consume.mockResolvedValue({
      allowed: false,
      remainingPoints: 0,
      msBeforeNext: 30_000,
      consumedPoints: 121,
    })
    jest.mocked(createRequestContainer).mockResolvedValue({
      hasRegistration: (name: string) => name === 'rateLimiterService' || name === 'em',
      resolve: (name: string) => {
        if (name === 'rateLimiterService') return { trustProxyDepth: 0, consume }
        if (name === 'em') return {}
        throw new Error(`Unknown dependency: ${name}`)
      },
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
    jest.mocked(findOneWithDecryption).mockResolvedValue({
      id: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      organizationId: '33333333-3333-4333-8333-333333333333',
      slug: 'donate',
    } as never)
  })

  it.each([
    { locale: 'pl', dict: polishCheckout, expected: 'Zbyt wiele żądań sprawdzenia statusu płatności. Spróbuj ponownie później.' },
    { locale: 'en', dict: {}, expected: 'Too many checkout status requests. Please try again later.' },
  ] as const)('returns a localized $locale 429 response when throttled', async ({ locale, dict, expected }) => {
    jest.mocked(resolveTranslations).mockResolvedValueOnce({
      locale,
      dict,
      t: createTranslator(dict),
      translate: createFallbackTranslator(dict),
    })

    const response = await GET(
      new Request('https://merchant.example/api/checkout/pay/donate/status/44444444-4444-4444-8444-444444444444'),
      { params: Promise.resolve({ slug: 'donate', transactionId: '44444444-4444-4444-8444-444444444444' }) },
    )

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ error: expected })
  })
})
