import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { clearGatewayAdapters, registerGatewayAdapter } from '@open-mercato/shared/modules/payment_gateways/types'
import type { GatewayTransaction } from '@open-mercato/core/modules/payment_gateways/data/entities'
import { createPaymentGatewayService } from '@open-mercato/core/modules/payment_gateways/lib/gateway-service'
import { tpayAdapterV1 } from '../lib/adapters/v1'
import handleStatusPoll from '../workers/status-poller'

jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createRoutedQueueProducer: () => ({ enqueue: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key, translate: (key: string) => key }),
}))

const scope = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

function fixture() {
  const stored = {
    id: '33333333-3333-4333-8333-333333333333',
    paymentId: '44444444-4444-4444-8444-444444444444',
    providerKey: 'tpay',
    providerSessionId: 'ta_settlement',
    unifiedStatus: 'pending',
    gatewayStatus: 'pending',
    amount: '100',
    capturedAmount: '0',
    currencyCode: 'PLN',
    gatewayMetadata: {},
    deletedAt: null,
    ...scope,
  } as GatewayTransaction
  const managed = { ...stored }
  const emit = jest.fn(async (_eventId: string, _payload: unknown) => undefined)
  setGlobalEventBus({ emit })
  const em = {
    nativeUpdate: jest.fn(async (_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
      expect(where).toMatchObject({ id: stored.id, ...scope })
      Object.assign(stored, data)
      return 1
    }),
    flush: jest.fn(async () => { Object.assign(stored, managed) }),
    fork: jest.fn((): unknown => em),
    transactional: jest.fn(async (callback: (manager: unknown) => Promise<unknown>) => callback(em)),
  }
  jest.mocked(findOneWithDecryption).mockImplementation(async (_manager, _entity, where) => {
    expect(where).toMatchObject({ id: stored.id, ...scope, deletedAt: null })
    Object.assign(managed, stored)
    return managed as never
  })
  jest.mocked(findWithDecryption).mockImplementation(async (_manager, _entity, where) => {
    expect(where).toMatchObject({ providerKey: 'tpay', ...scope, deletedAt: null })
    return ['pending', 'authorized', 'partially_captured'].includes(stored.unifiedStatus)
      ? [{ ...stored }] as never
      : []
  })
  const service = createPaymentGatewayService({
    em: em as never,
    integrationCredentialsService: {
      resolve: async () => ({ clientId: 'test-client', clientSecret: 'test-secret', environment: 'sandbox' }),
    } as never,
  })
  const poll = () => handleStatusPoll(
    { id: 'poll-settlement', createdAt: new Date().toISOString(), payload: { scope } },
    { resolve: () => service } as never,
  )
  return { stored, emit, em, service, poll }
}

describe('Tpay settlement status reconciliation', () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    jest.clearAllMocks()
    clearGatewayAdapters()
    registerGatewayAdapter(tpayAdapterV1)
  })

  afterEach(() => {
    clearGatewayAdapters()
    setGlobalEventBus({ emit: async () => undefined })
    global.fetch = originalFetch
  })

  it('persists a verified refund when capture and refund webhooks are both missing', async () => {
    const { stored, emit, service } = fixture()
    const settlement = { status: 'refund', amount: 100, currency: 'PLN', payments: { amountPaid: 100 } }
    global.fetch = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'test-token' }))
      .mockResolvedValueOnce(jsonResponse({ ...settlement, currency: 'EUR' }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'test-token' }))
      .mockResolvedValueOnce(jsonResponse(settlement))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'test-token' }))
      .mockResolvedValueOnce(jsonResponse(settlement))
    expect((await service.getPaymentStatus(stored.id, scope)).status).toBe('pending')
    expect(emit).not.toHaveBeenCalled()
    for (let poll = 0; poll < 2; poll++) {
      expect((await service.getPaymentStatus(stored.id, scope)).status).toBe('refunded')
      expect(await service.findTransaction(stored.id, scope)).toMatchObject({
        unifiedStatus: 'refunded', capturedAmount: '100',
      })
    }
    expect(emit.mock.calls.map(([event]) => event)).toEqual([
      'payment_gateways.payment.captured', 'payment_gateways.payment.refunded',
    ])
  })

  it('keeps settled responses pending when the stored amount cannot be determined', async () => {
    const { stored, emit, poll } = fixture()
    stored.amount = ''
    global.fetch = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'test-token' }))
      .mockResolvedValueOnce(jsonResponse({ status: 'paid', amount: 100, payments: { amountPaid: 100 } }))
    await poll()
    expect(stored).toMatchObject({ unifiedStatus: 'pending', capturedAmount: '0' })
    expect(emit).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'missing both amounts', amounts: {} },
    { name: 'missing expected amount', amounts: { payments: { amountPaid: 100 } } },
    { name: 'zero expected amount', amounts: { amount: 0, payments: { amountPaid: 100 } } },
    { name: 'agreeing positive underpayment below stored transaction amount', amounts: { amount: 10, payments: { amountPaid: 10 } } },
    { name: 'sub-grosz underpayment', amounts: { amount: 100, payments: { amountPaid: '99.999' } } },
    { name: 'mismatched provider currency', amounts: { amount: 100, currency: 'EUR', payments: { amountPaid: 100 } } },
  ])('preserves the payment for $name, then captures once after valid settlement', async ({ amounts }) => {
    const { stored, emit, em, service, poll } = fixture()
    const validSettlement = { transactionId: 'ta_settlement', status: 'paid', amount: 100, payments: { amountPaid: 100 } }
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'test-token' }))
      .mockResolvedValueOnce(jsonResponse({ transactionId: 'ta_settlement', status: 'paid', ...amounts }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'test-token' }))
      .mockResolvedValueOnce(jsonResponse(validSettlement))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'test-token' }))
      .mockResolvedValueOnce(jsonResponse(validSettlement))
    global.fetch = fetchMock as unknown as typeof fetch

    await poll()

    expect(stored).toMatchObject({ unifiedStatus: 'pending', gatewayStatus: 'pending', capturedAmount: '0' })
    expect(emit).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(stored.lastPolledAt).toBeInstanceOf(Date)

    await poll()

    expect(stored).toMatchObject({ unifiedStatus: 'captured', gatewayStatus: 'captured', capturedAmount: '100' })
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit.mock.calls[0]).toEqual([
      'payment_gateways.payment.captured',
      expect.objectContaining({ transactionId: stored.id, previousStatus: 'pending', ...scope }),
      expect.anything(),
    ])
    expect(em.flush).toHaveBeenCalledTimes(2)

    await service.getPaymentStatus(stored.id, scope)
    await poll()

    expect(stored).toMatchObject({ unifiedStatus: 'captured', capturedAmount: '100' })
    expect(emit).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })
})
