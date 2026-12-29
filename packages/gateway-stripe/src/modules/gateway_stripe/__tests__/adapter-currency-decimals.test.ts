import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import type { CreateSessionInput, GatewayAdapter } from '@open-mercato/shared/modules/payment_gateways/types'
import { getPaymentGatewayDescriptor } from '@open-mercato/shared/modules/payment_gateways/types'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { resolveStripeClient } from '../lib/client'
import { stripeAdapterV20231016 } from '../lib/adapters/v2023-10-16'
import { stripeAdapterV20241218 } from '../lib/adapters/v2024-12-18'
import { stripeAdapterV20250224Acacia } from '../lib/adapters/v2025-02-24.acacia'
import { register } from '../di'

jest.mock('../lib/client', () => ({
  resolveStripeClient: jest.fn(),
}))

const createPaymentIntent = jest.fn()
const capturePaymentIntent = jest.fn()
const retrievePaymentIntent = jest.fn()
const createRefund = jest.fn()
const retrieveCharge = jest.fn()

const stripe = {
  paymentIntents: {
    create: createPaymentIntent,
    capture: capturePaymentIntent,
    retrieve: retrievePaymentIntent,
  },
  refunds: { create: createRefund },
  charges: { retrieve: retrieveCharge },
}

const adapters: Array<[string, GatewayAdapter]> = [
  ['2023-10-16', stripeAdapterV20231016],
  ['2024-12-18', stripeAdapterV20241218],
  ['2025-02-24.acacia', stripeAdapterV20250224Acacia],
]

function makeSessionInput(amount: number, currencyCode: string, amountExact?: string): CreateSessionInput {
  return {
    paymentId: '11111111-1111-4111-8111-111111111111',
    tenantId: '22222222-2222-4222-8222-222222222222',
    organizationId: '33333333-3333-4333-8333-333333333333',
    amount,
    amountExact,
    currencyCode,
    credentials: { secretKey: 'sk_test', publishableKey: 'pk_test' },
  }
}

describe('Stripe adapter currency decimal conversion', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(resolveStripeClient as jest.Mock).mockReturnValue(stripe)
  })

  describe.each(adapters)('adapter %s', (_version, adapter) => {
    it.each([
      ['KWD', 10, '10.000', 10000, '10'],
      ['BHD', 1.25, '1.250', 1250, '1.25'],
      ['JOD', 12.34, '12.340', 12340, '12.34'],
      ['OMR', 5.75, '5.750', 5750, '5.75'],
      ['TND', 3.12, '3.120', 3120, '3.12'],
      ['UGX', 5, '5', 500, '5'],
      ['ISK', 5, '5', 500, '5'],
      ['EUR', 10, '10.00', 1000, '10'],
      ['JPY', 1000, '1000', 1000, '1000'],
      ['KWD', 1.234, '1.234', 1234, '1.234'],
    ])(
      'round-trips %s %s through createSession, capture, refund, and getStatus',
      async (currencyCode, amount, amountExact, expectedMinor, expectedExact) => {
        const lowerCurrency = currencyCode.toLowerCase()
        createPaymentIntent.mockResolvedValue({
          id: 'pi_test',
          client_secret: 'secret_test',
          status: 'requires_payment_method',
        })
        retrievePaymentIntent.mockResolvedValue({
          id: 'pi_test',
          status: 'succeeded',
          amount: expectedMinor,
          amount_received: expectedMinor,
          currency: lowerCurrency,
        })
        capturePaymentIntent.mockResolvedValue({
          status: 'succeeded',
          amount_received: expectedMinor,
          currency: lowerCurrency,
          latest_charge: 'ch_test',
        })
        createRefund.mockResolvedValue({
          id: 're_test',
          status: 'succeeded',
          amount: expectedMinor,
          currency: lowerCurrency,
          charge: 'ch_test',
        })
        retrieveCharge.mockResolvedValue({
          amount: expectedMinor,
          amount_refunded: expectedMinor,
        })

        await adapter.createSession(makeSessionInput(amount, currencyCode, amountExact))
        expect(createPaymentIntent).toHaveBeenCalledWith(
          expect.objectContaining({
            amount: expectedMinor,
            currency: lowerCurrency,
          }),
          undefined,
        )

        const captured = await adapter.capture({
          sessionId: 'pi_test',
          amount,
          amountExact,
          credentials: { secretKey: 'sk_test' },
        })
        expect(capturePaymentIntent).toHaveBeenCalledWith(
          'pi_test',
          { amount_to_capture: expectedMinor },
          undefined,
        )
        expect(captured.capturedAmount).toBe(amount)
        expect(captured.capturedAmountExact).toBe(expectedExact)

        const refunded = await adapter.refund({
          sessionId: 'pi_test',
          amount,
          amountExact,
          credentials: { secretKey: 'sk_test' },
        })
        expect(createRefund).toHaveBeenCalledWith(
          expect.objectContaining({ payment_intent: 'pi_test', amount: expectedMinor }),
          undefined,
        )
        expect(refunded.refundedAmount).toBe(amount)
        expect(refunded.refundedAmountExact).toBe(expectedExact)

        const status = await adapter.getStatus({
          sessionId: 'pi_test',
          credentials: { secretKey: 'sk_test' },
        })
        expect(status.amount).toBe(amount)
        expect(status.amountExact).toBe(expectedExact)
        expect(status.amountReceived).toBe(amount)
        expect(status.amountReceivedExact).toBe(expectedExact)
        expect(status.currencyCode).toBe(currencyCode)
      },
    )

    it.each(['IQD', 'LYD', 'CLF', 'UYW', 'UYI', 'XAU', 'XYZ'])(
      'refuses unsupported currency %s before calling Stripe',
      async (currencyCode) => {
        await expect(adapter.createSession(makeSessionInput(10, currencyCode, '10'))).rejects.toThrow(
          /Unsupported Stripe currency/,
        )
        expect(createPaymentIntent).not.toHaveBeenCalled()

        retrievePaymentIntent.mockResolvedValue({
          id: 'pi_bad',
          status: 'succeeded',
          amount: 1000,
          amount_received: 1000,
          currency: currencyCode.toLowerCase(),
        })
        await expect(adapter.getStatus({
          sessionId: 'pi_bad',
          credentials: { secretKey: 'sk_test' },
        })).rejects.toThrow(/Unsupported Stripe currency/)
      },
    )
  })

  it('registers explicit supportedCurrencies instead of wildcard in di.ts', () => {
    const container = { register: jest.fn() } as unknown as AppContainer
    register(container)
    const supported = getPaymentGatewayDescriptor('stripe')?.sessionConfig?.supportedCurrencies
    expect(Array.isArray(supported)).toBe(true)
    expect(supported).toContain('KWD')
    expect(supported).toContain('BHD')
    expect(supported).toContain('JOD')
    expect(supported).toContain('OMR')
    expect(supported).toContain('TND')
    expect(supported).toContain('UGX')
    expect(supported).toContain('ISK')
    expect(supported).toContain('EUR')
    expect(supported).toContain('JPY')
    expect(supported).not.toContain('IQD')
    expect(supported).not.toContain('LYD')
    expect(supported).not.toContain('CLF')
    expect(supported).not.toContain('XAU')
    expect(supported).not.toContain('XYZ')
  })
})
