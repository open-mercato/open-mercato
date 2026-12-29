/** @jest-environment node */

const retrieveCurrentMock = jest.fn()

jest.mock('stripe', () => {
  const StripeMock = jest.fn().mockImplementation(() => ({
    accounts: {
      retrieveCurrent: retrieveCurrentMock,
    },
  }))
  return { __esModule: true, default: StripeMock }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import Stripe from 'stripe'
import { stripeHealthCheck } from '../lib/health'

describe('stripeHealthCheck (#13941)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['missing', undefined],
    ['null', null],
    ['non-string', 42],
  ])('reports unhealthy without calling Stripe when webhookSecret is %s', async (_label, webhookSecret) => {
    const result = await stripeHealthCheck.check({
      publishableKey: 'pk_test_123',
      secretKey: 'sk_test_123',
      ...(webhookSecret !== undefined ? { webhookSecret } : {}),
    })

    expect(result.status).toBe('unhealthy')
    expect(result.message).toBe('Stripe webhook signing secret is not configured.')
    expect(result.details).toMatchObject({ missingCredential: 'webhookSecret' })
    expect(Stripe).not.toHaveBeenCalled()
    expect(retrieveCurrentMock).not.toHaveBeenCalled()
  })

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['missing', undefined],
  ])('reports unhealthy without calling Stripe when secretKey is %s', async (_label, secretKey) => {
    const result = await stripeHealthCheck.check({
      publishableKey: 'pk_test_123',
      ...(secretKey !== undefined ? { secretKey } : {}),
      webhookSecret: 'whsec_valid',
    })

    expect(result.status).toBe('unhealthy')
    expect(result.message).toBe('Stripe secret key is not configured.')
    expect(result.details).toMatchObject({ missingCredential: 'secretKey' })
    expect(Stripe).not.toHaveBeenCalled()
    expect(retrieveCurrentMock).not.toHaveBeenCalled()
  })

  it('reports healthy when secretKey and webhookSecret are configured and Stripe responds', async () => {
    retrieveCurrentMock.mockResolvedValueOnce({
      id: 'acct_123',
      business_type: 'company',
      charges_enabled: true,
      payouts_enabled: true,
      country: 'PL',
    })

    const result = await stripeHealthCheck.check({
      publishableKey: 'pk_test_123',
      secretKey: ' sk_test_123 ',
      webhookSecret: ' whsec_valid ',
    })

    expect(Stripe).toHaveBeenCalledWith('sk_test_123')
    expect(retrieveCurrentMock).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('healthy')
    expect(result.message).toBe('Connected to Stripe account acct_123')
    expect(result.details).toEqual({
      accountId: 'acct_123',
      businessType: 'company',
      chargesEnabled: true,
      payoutsEnabled: true,
      country: 'PL',
    })
  })

  it('reports unhealthy when Stripe account retrieval throws', async () => {
    retrieveCurrentMock.mockRejectedValueOnce(new Error('Invalid API Key provided'))

    const result = await stripeHealthCheck.check({
      publishableKey: 'pk_test_123',
      secretKey: 'sk_test_bad',
      webhookSecret: 'whsec_valid',
    })

    expect(result.status).toBe('unhealthy')
    expect(result.message).toBe('Stripe connection failed: Invalid API Key provided')
    expect(result.details).toEqual({ error: 'Invalid API Key provided' })
  })
})
