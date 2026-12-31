import Stripe from 'stripe'
import { readStripeSessionIdHint, sanitizeStripeWebhookData, verifyStripeWebhook } from '../lib/webhook-handler'

function stripeEvent(object: Record<string, unknown>): Record<string, unknown> {
  return { id: 'evt_1', object: 'event', type: 'test', data: { object } }
}

describe('stripe webhook helper', () => {
  it('extracts the payment intent id from the raw Stripe payload', () => {
    expect(readStripeSessionIdHint({
      data: {
        object: {
          payment_intent: 'pi_123',
        },
      },
    })).toBe('pi_123')
  })

  it('uses the PaymentIntent object id for payment_intent events', () => {
    expect(readStripeSessionIdHint(stripeEvent({
      id: 'pi_123',
      object: 'payment_intent',
      status: 'succeeded',
    }))).toBe('pi_123')
  })

  it.each([
    ['charge', { id: 'ch_1', object: 'charge', payment_intent: 'pi_123', amount: 1000, amount_refunded: 1000 }],
    ['refund', { id: 're_1', object: 'refund', payment_intent: 'pi_123', charge: 'ch_1', amount: 400 }],
    ['dispute', { id: 'dp_1', object: 'dispute', payment_intent: 'pi_123', charge: 'ch_1', amount: 1000 }],
  ])('locates a %s object by the PaymentIntent it references, not by its own id', (_kind, object) => {
    expect(readStripeSessionIdHint(stripeEvent(object))).toBe('pi_123')
  })

  it('falls back to the object id when the object references no PaymentIntent', () => {
    expect(readStripeSessionIdHint(stripeEvent({ id: 'ch_legacy', object: 'charge', payment_intent: null }))).toBe('ch_legacy')
    expect(readStripeSessionIdHint(stripeEvent({ id: 'ch_expanded', object: 'charge', payment_intent: { id: 'pi_123' } }))).toBe('ch_expanded')
  })

  it('returns null without a payload', () => {
    expect(readStripeSessionIdHint(null)).toBeNull()
  })

  it('strips buyer PII, secrets, and nested objects in verifyStripeWebhook while keeping safe operational fields (#13911)', async () => {
    const secret = 'whsec_test_pii_redaction'
    const payload = JSON.stringify({
      id: 'evt_pii_1',
      object: 'event',
      api_version: '2025-02-24.acacia',
      type: 'charge.refunded',
      created: 1790000000,
      data: {
        object: {
          id: 'ch_1',
          object: 'charge',
          payment_intent: 'pi_123',
          status: 'succeeded',
          currency: 'usd',
          amount: 1000,
          amount_captured: 1000,
          amount_refunded: 400,
          captured: true,
          refunded: false,
          client_secret: 'pi_123_secret_leaked',
          billing_details: {
            name: 'Alice Buyer',
            email: 'alice@example.com',
            phone: '+15550100',
            address: { line1: '123 Main St', city: 'Warsaw' },
          },
          receipt_email: 'alice@example.com',
          shipping: { name: 'Alice Buyer', address: { line1: '123 Main St' } },
          customer: 'cus_123',
          customer_details: { email: 'alice@example.com' },
          payment_method_details: { card: { last4: '4242' } },
          metadata: { customerEmail: 'alice@example.com' },
        },
      },
    })
    const signature = new Stripe('sk_test_local').webhooks.generateTestHeaderString({ payload, secret })

    const verified = await verifyStripeWebhook({
      rawBody: payload,
      headers: { 'stripe-signature': signature },
      credentials: { secretKey: 'sk_test_local', webhookSecret: secret },
    })

    expect(verified.data).toEqual({
      id: 'ch_1',
      object: 'charge',
      payment_intent: 'pi_123',
      status: 'succeeded',
      currency: 'usd',
      amount: 1000,
      amount_captured: 1000,
      amountReceived: '10',
      amount_refunded: 400,
      captured: true,
      refunded: false,
    })
    expect(verified.refundedTotal).toEqual({ amount: '4', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    const serialized = JSON.stringify(verified)
    expect(serialized).not.toContain('alice@example.com')
    expect(serialized).not.toContain('Alice Buyer')
    expect(serialized).not.toContain('billing_details')
    expect(serialized).not.toContain('receipt_email')
    expect(serialized).not.toContain('client_secret')
  })

  it('drops expanded nested objects on allow-listed id fields in sanitizeStripeWebhookData', () => {
    expect(sanitizeStripeWebhookData({
      id: 'pi_1',
      object: 'payment_intent',
      latest_charge: { id: 'ch_1', billing_details: { email: 'expanded@example.com' } },
      status: 'succeeded',
    })).toEqual({
      id: 'pi_1',
      object: 'payment_intent',
      status: 'succeeded',
    })
  })

  it.each([
    ['empty string', ''],
    ['whitespace only', '   \t\n  '],
    ['undefined', undefined],
    ['null', null],
    ['non-string', 12345],
  ])('refuses %s webhookSecret even when payload is signed with that value (#13941)', async (_label, webhookSecret) => {
    const payload = JSON.stringify({
      id: 'evt_forged_empty_1',
      object: 'event',
      type: 'payment_intent.succeeded',
      created: 1790000000,
      data: { object: { id: 'pi_forged', object: 'payment_intent', status: 'succeeded' } },
    })
    const signingSecret = typeof webhookSecret === 'string' ? webhookSecret : ''
    const signature = new Stripe('sk_test_local').webhooks.generateTestHeaderString({
      payload,
      secret: signingSecret,
    })

    await expect(verifyStripeWebhook({
      rawBody: payload,
      headers: { 'stripe-signature': signature },
      credentials: { secretKey: 'sk_test_local', webhookSecret },
    })).rejects.toThrow('Missing Stripe webhook signing secret')
  })

  it('refuses a missing or blank stripe-signature header', async () => {
    const payload = JSON.stringify(stripeEvent({ id: 'pi_1', object: 'payment_intent', status: 'succeeded' }))

    await expect(verifyStripeWebhook({
      rawBody: payload,
      headers: {},
      credentials: { secretKey: 'sk_test_local', webhookSecret: 'whsec_real' },
    })).rejects.toThrow('Missing stripe-signature header')

    await expect(verifyStripeWebhook({
      rawBody: payload,
      headers: { 'stripe-signature': '   ' },
      credentials: { secretKey: 'sk_test_local', webhookSecret: 'whsec_real' },
    })).rejects.toThrow('Missing stripe-signature header')
  })

  it('rejects a payload signed with an empty key or wrong key when a real secret is configured', async () => {
    const payload = JSON.stringify({
      id: 'evt_control_1',
      object: 'event',
      type: 'payment_intent.succeeded',
      created: 1790000000,
      data: { object: { id: 'pi_1', object: 'payment_intent', status: 'succeeded' } },
    })
    const emptyKeySig = new Stripe('sk_test_local').webhooks.generateTestHeaderString({ payload, secret: '' })
    const wrongKeySig = new Stripe('sk_test_local').webhooks.generateTestHeaderString({ payload, secret: 'whsec_wrong' })

    await expect(verifyStripeWebhook({
      rawBody: payload,
      headers: { 'stripe-signature': emptyKeySig },
      credentials: { secretKey: 'sk_test_local', webhookSecret: 'whsec_real' },
    })).rejects.toThrow()

    await expect(verifyStripeWebhook({
      rawBody: payload,
      headers: { 'stripe-signature': wrongKeySig },
      credentials: { secretKey: 'sk_test_local', webhookSecret: 'whsec_real' },
    })).rejects.toThrow()
  })
})
