/** @jest-environment node */

import { describe, expect, it, jest, beforeEach } from '@jest/globals'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { GET as getPay } from '../[slug]/route'
import { GET as getLogo } from '../[slug]/logo/route'
import { POST as verifyPassword } from '../[slug]/verify-password/route'
import { POST as submitPay } from '../[slug]/submit/route'
import { GET as getStatus } from '../[slug]/status/[transactionId]/route'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

jest.mock('../../../lib/rateLimiter', () => ({
  checkoutPublicViewRateLimitConfig: { keyPrefix: 'test-view', points: 60, duration: 60 },
  checkoutPasswordRateLimitConfig: { keyPrefix: 'test-pw', points: 10, duration: 60 },
  checkoutSubmitRateLimitConfig: { keyPrefix: 'test-submit', points: 10, duration: 60 },
  checkoutStatusRateLimitConfig: { keyPrefix: 'test-status', points: 60, duration: 60 },
  enforceCheckoutRateLimit: jest.fn(async (opts: { resolveResource?: () => Promise<unknown> }) => {
    await opts.resolveResource?.()
    return null
  }),
}))

describe('public checkout pay/[slug]/* routes reject malformed slugs and IDs before DB queries (#13973)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(createRequestContainer).mockResolvedValue({
      hasRegistration: () => false,
      resolve: () => ({}),
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
    jest.mocked(resolveTranslations).mockResolvedValue({
      locale: 'en',
      dict: {},
      t: createTranslator({}),
      translate: createFallbackTranslator({}),
    })
  })

  it('rejects NUL-byte slug on GET /pay/[slug], /logo, /status/[txId] without DB queries', async () => {
    const payRes = await getPay(new Request('https://merchant.example/api/checkout/pay/%00'), {
      params: Promise.resolve({ slug: '\0' }),
    })
    expect(payRes.status).toBe(404)

    const logoRes = await getLogo(new Request('https://merchant.example/api/checkout/pay/%00/logo'), {
      params: Promise.resolve({ slug: '\0' }),
    })
    expect(logoRes.status).toBe(404)

    const statusRes = await getStatus(
      new Request('https://merchant.example/api/checkout/pay/%00/status/11111111-1111-4111-8111-111111111111'),
      { params: Promise.resolve({ slug: '\0', transactionId: '11111111-1111-4111-8111-111111111111' }) },
    )
    expect(statusRes.status).toBe(404)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('rejects NUL-byte slug on POST /verify-password and POST /submit without DB queries', async () => {
    const pwRes = await verifyPassword(
      new Request('https://merchant.example/api/checkout/pay/%00/verify-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'secret' }),
      }),
      { params: Promise.resolve({ slug: '\0' }) },
    )
    expect(pwRes.status).toBe(401)

    const submitRes = await submitPay(
      new Request('https://merchant.example/api/checkout/pay/%00/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'idem-malformed-slug-13973' },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {} }),
      }),
      { params: Promise.resolve({ slug: '\0' }) },
    )
    expect(submitRes.status).toBe(404)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns 404 without querying CheckoutTransaction for non-UUID transactionId on /status/[transactionId]', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: '11111111-1111-4111-8111-111111111111',
      slug: 'donate',
      organizationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      passwordHash: null,
    } as never)

    const res = await getStatus(
      new Request('https://merchant.example/api/checkout/pay/donate/status/not-a-uuid'),
      { params: Promise.resolve({ slug: 'donate', transactionId: 'not-a-uuid' }) },
    )

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Transaction not found' })
    expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
  })
})
