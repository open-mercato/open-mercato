/** @jest-environment node */
import { GET } from '../transactions/[id]/route'
import { GatewayPaymentOperation, GatewayTransaction } from '../../data/entities'

const mockResolve = jest.fn()
const mockGetAuth = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockLogQuery = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: mockResolve })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => 'org-1'),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

describe('GET /api/payment_gateways/transactions/[id]', () => {
  const em = {
    transactional: <Result>(read: (readEm: object) => Promise<Result>) => read(em),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuth.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockResolve.mockImplementation((key: string) => {
      if (key === 'em') return em
      if (key === 'integrationLogService') return { query: mockLogQuery }
      throw new Error(`Unexpected resolve(${key})`)
    })
    mockLogQuery.mockResolvedValue({ items: [] })
  })

  it('surfaces durable reconciliation operations in the scoped detail response without leaking internal keys', async () => {
    const updatedAt = new Date('2026-12-17T12:00:00.000Z')
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: 'txn-1',
      paymentId: 'pay-1',
      providerKey: 'mock',
      unifiedStatus: 'cancelled',
      amount: '100',
      capturedAmount: '100',
      currencyCode: 'EUR',
      gatewayMetadata: null,
      webhookLog: [],
      createdAt: updatedAt,
      updatedAt,
    }).mockResolvedValueOnce(null)
    mockFindWithDecryption.mockResolvedValue([
      {
        operationId: 'op-reconcile',
        operationType: 'capture',
        status: 'succeeded',
        result: {
          status: 'captured',
          capturedAmount: 100,
          __settledTransactionStatus: 'cancelled',
          __reconciliationRequired: true,
        },
        updatedAt,
      },
      {
        operationId: 'op-normal',
        operationType: 'refund',
        status: 'succeeded',
        result: {
          status: 'refunded',
          __settledTransactionStatus: 'refunded',
        },
        updatedAt,
      },
    ])

    const req = { method: 'GET', url: 'http://localhost/api/payment_gateways/transactions/txn-1', headers: new Headers() } as unknown as Request
    const response = await GET(req, { params: { id: 'txn-1' } })

    expect(response.status).toBe(200)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      GatewayTransaction,
      { id: 'txn-1', organizationId: 'org-1', tenantId: 'tenant-1', deletedAt: null },
      undefined,
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      GatewayPaymentOperation,
      { transactionId: 'txn-1', organizationId: 'org-1', tenantId: 'tenant-1', status: 'succeeded' },
      { orderBy: { updatedAt: 'desc', id: 'desc' }, limit: 100 },
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
    const body = await response.json()
    expect(body.logs).toEqual([])
    expect(body.reconciliationOperations).toEqual([
      {
        operationId: 'op-reconcile',
        action: 'capture',
        settledStatus: 'cancelled',
        resultStatus: 'captured',
        updatedAt: '2026-12-17T12:00:00.000Z',
      },
    ])
    expect(JSON.stringify(body)).not.toContain('__reconciliationRequired')
    expect(JSON.stringify(body)).not.toContain('__settledTransactionStatus')
  })

  it('returns 404 without querying operations when the transaction is outside scope', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)

    const req = { method: 'GET', url: 'http://localhost/api/payment_gateways/transactions/txn-other', headers: new Headers() } as unknown as Request
    const response = await GET(req, { params: { id: 'txn-other' } })

    expect(response.status).toBe(404)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(mockLogQuery).not.toHaveBeenCalled()
  })

  it('strips raw provider buyer PII and client secrets from gatewayMetadata while retaining safe operational fields (#13911)', async () => {
    const updatedAt = new Date('2026-12-17T12:00:00.000Z')
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: 'txn-pii',
      paymentId: 'pay-pii',
      providerKey: 'stripe',
      providerSessionId: 'pi_test_13911',
      unifiedStatus: 'captured',
      gatewayStatus: 'payment_intent.succeeded',
      amount: '50.00',
      capturedAmount: '50.00',
      currencyCode: 'USD',
      clientSecret: 'pi_test_13911_secret_column',
      gatewayMetadata: JSON.stringify({
        id: 'ch_test_13911',
        object: 'charge',
        payment_intent: 'pi_test_13911',
        paymentIntentId: 'pi_test_13911',
        publishableKey: 'pk_test_13911',
        status: 'succeeded',
        amount: 5000,
        amount_captured: 5000,
        currency: 'usd',
        captured: true,
        client_secret: 'pi_test_13911_secret_webhook',
        clientSession: {
          type: 'embedded',
          rendererKey: 'stripe',
          payload: {
            clientSecret: 'pi_test_13911_secret_session',
            publishableKey: 'pk_test_13911',
          },
        },
        billing_details: {
          name: 'Alice Buyer',
          email: 'alice.buyer@example.com',
          phone: '+15550199',
          address: {
            line1: '123 Secret Street',
            city: 'Warsaw',
            postal_code: '00-001',
            country: 'PL',
          },
        },
        receipt_email: 'alice.buyer@example.com',
        shipping: {
          name: 'Alice Buyer',
          phone: '+15550199',
          address: { line1: '123 Secret Street' },
        },
        customer_details: {
          email: 'alice.buyer@example.com',
          name: 'Alice Buyer',
        },
        captureResult: {
          chargeId: 'ch_test_13911',
          billing_details: { email: 'nested@example.com' },
        },
      }),
      webhookLog: [],
      createdAt: updatedAt,
      updatedAt,
    }).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    mockFindWithDecryption.mockResolvedValue([])

    const req = { method: 'GET', url: 'http://localhost/api/payment_gateways/transactions/txn-pii', headers: new Headers() } as unknown as Request
    const response = await GET(req, { params: { id: 'txn-pii' } })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.transaction.gatewayMetadata).toEqual({
      id: 'ch_test_13911',
      object: 'charge',
      payment_intent: 'pi_test_13911',
      paymentIntentId: 'pi_test_13911',
      publishableKey: 'pk_test_13911',
      status: 'succeeded',
      amount: 5000,
      amount_captured: 5000,
      currency: 'usd',
      captured: true,
      captureResult: { chargeId: 'ch_test_13911' },
    })
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain('alice.buyer@example.com')
    expect(serialized).not.toContain('Alice Buyer')
    expect(serialized).not.toContain('+15550199')
    expect(serialized).not.toContain('123 Secret Street')
    expect(serialized).not.toContain('billing_details')
    expect(serialized).not.toContain('receipt_email')
    expect(serialized).not.toContain('customer_details')
    expect(serialized).not.toContain('client_secret')
    expect(serialized).not.toContain('clientSession')
    expect(serialized).not.toContain('pi_test_13911_secret')
  })
})
