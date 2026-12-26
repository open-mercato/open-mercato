/** @jest-environment node */
import { GET, POST, openApi } from '../status/route'
import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi/generator'
import type { Module } from '@open-mercato/shared/modules/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { transactionNotFound } from '../../lib/transaction-not-found'
import { createPaymentGatewayService } from '../../lib/gateway-service'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const mockResolve = jest.fn()
const mockGetAuth = jest.fn()
const mockValidateGuard = jest.fn()
const mockRunGuardAfter = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createRoutedQueueProducer: () => ({ enqueue: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => token === 'crudMutationGuardService'
      ? { validateMutation: mockValidateGuard, afterMutationSuccess: mockRunGuardAfter }
      : mockResolve(token),
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

const TRANSACTION_ID = '11111111-1111-4111-8111-111111111111'

function makeTransaction() {
  return {
    id: TRANSACTION_ID,
    paymentId: '22222222-2222-4222-8222-222222222222',
    providerKey: 'stripe',
    providerSessionId: 'sess_123',
    unifiedStatus: 'authorized',
    gatewayStatus: 'requires_capture',
    amount: '100.0000',
    currencyCode: 'USD',
    redirectUrl: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  }
}

function makeService() {
  return {
    findTransaction: jest.fn().mockResolvedValue(makeTransaction()),
    getPaymentStatus: jest.fn().mockResolvedValue({
      status: 'captured',
      amount: 100,
      amountReceived: 100,
      currencyCode: 'USD',
      providerData: {},
    }),
  }
}

function getRequest(transactionId: string = TRANSACTION_ID): Request {
  return {
    method: 'GET',
    url: `http://localhost/api/payment_gateways/status?transactionId=${transactionId}`,
    headers: new Headers(),
  } as unknown as Request
}

function postRequest(body: unknown): Request {
  return {
    method: 'POST',
    url: 'http://localhost/api/payment_gateways/status',
    headers: new Headers({ 'content-type': 'application/json' }),
    text: jest.fn(async () => JSON.stringify(body)),
  } as unknown as Request
}

describe('payment_gateways status route', () => {
  let service: ReturnType<typeof makeService>

  beforeEach(() => {
    jest.clearAllMocks()
    service = makeService()
    mockGetAuth.mockResolvedValue({
      sub: '33333333-3333-4333-8333-333333333333',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockResolve.mockImplementation((token: string) => {
      if (token === 'paymentGatewayService') return service
      throw new Error(`Unexpected token: ${token}`)
    })
    mockValidateGuard.mockResolvedValue(null)
    mockRunGuardAfter.mockResolvedValue(undefined)
  })

  it.each(['GET', 'POST'] as const)('documents the actual %s success response', async (method) => {
    const response = method === 'GET'
      ? await GET(getRequest())
      : await POST(postRequest({ transactionId: TRANSACTION_ID }))
    const body: unknown = await response.json()
    const schema = openApi.methods[method].responses[0].schema!
    expect(schema.parse(body)).toEqual(body)
    expect(schema.safeParse({ amount: '100' }).success).toBe(false)
    const modules: Module[] = [{
      id: 'payment_gateways',
      apis: [{
        path: '/payment_gateways/status',
        handlers: { GET, POST },
        docs: openApi,
      }],
    }]
    const document = buildOpenApiDocument(modules)
    const operation = document.paths['/payment_gateways/status'][method.toLowerCase()] as {
      responses: Record<string, { content: { 'application/json': { schema: {
        properties: Record<string, unknown>
        required: string[]
      } } } }>
    }
    const generated = operation.responses['200'].content['application/json'].schema
    expect(generated.properties).toMatchObject({
      transactionId: { type: 'string', format: 'uuid' },
      paymentId: { type: 'string', format: 'uuid' },
      amount: { type: 'number' },
      createdAt: { type: 'string' },
      updatedAt: { type: 'string' },
    })
    expect(Object.keys(generated.properties).sort()).toEqual(Object.keys(body as object).sort())
    expect(generated.required).toEqual(expect.arrayContaining(['amount', 'amountExact', 'status', 'updatedAt']))
    expect(JSON.stringify(generated)).not.toContain('Schema not declared')
  })

  it.each(['GET', 'POST'] as const)('documents omitted provider identifiers in the %s response', async (method) => {
    service.findTransaction.mockResolvedValue({
      ...makeTransaction(),
      providerSessionId: undefined,
      gatewayStatus: undefined,
      redirectUrl: undefined,
    })
    const response = method === 'GET'
      ? await GET(getRequest())
      : await POST(postRequest({ transactionId: TRANSACTION_ID }))
    const body: unknown = await response.json()
    expect(openApi.methods[method].responses[0].schema!.parse(body)).toEqual(body)
  })

  it('preserves a not-found refusal if the transaction disappears during refresh', async () => {
    service.getPaymentStatus.mockRejectedValue(transactionNotFound('Transaction not found'))

    const response = await POST(postRequest({ transactionId: TRANSACTION_ID }))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Transaction not found' })
    expect(mockRunGuardAfter).not.toHaveBeenCalled()
  })

  it.each([422, 404, 409])('preserves provider failure mapping for an unrelated typed %s error', async (status) => {
    service.getPaymentStatus.mockRejectedValue(new CrudHttpError(status, { error: 'Provider unavailable', code: 'adapter_error' }))

    const response = await POST(postRequest({ transactionId: TRANSACTION_ID }))

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: 'Provider unavailable',
      requestId: response.headers.get('x-request-id'),
    })
    expect(response.headers.get('x-request-id')).toBeTruthy()
    expect(mockRunGuardAfter).not.toHaveBeenCalled()
  })

  it('returns a generic 502 for an unexpected provider error', async () => {
    service.getPaymentStatus.mockRejectedValue(new Error('Synthetic provider diagnostic'))

    const response = await POST(postRequest({ transactionId: TRANSACTION_ID }))
    const requestId = response.headers.get('x-request-id')

    expect(response.status).toBe(502)
    expect(requestId).toBeTruthy()
    expect(await response.json()).toEqual({ error: 'Internal server error', requestId })
    expect(mockRunGuardAfter).not.toHaveBeenCalled()
  })

  it('answers 503 with the code and Retry-After when the tenant key is unavailable during refresh', async () => {
    service.getPaymentStatus.mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 30 }))

    const response = await POST(postRequest({ transactionId: TRANSACTION_ID }))

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(await response.json()).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(mockRunGuardAfter).not.toHaveBeenCalled()
  })

  it('preserves the actual missing-adapter response during refresh', async () => {
    const error = 'No gateway adapter registered for provider: unavailable'
    const transaction = { ...makeTransaction(), providerKey: 'unavailable', organizationId: 'org-1', tenantId: 'tenant-1' }
    jest.mocked(findOneWithDecryption).mockResolvedValue(transaction as never)
    const actualService = createPaymentGatewayService({
      em: { nativeUpdate: jest.fn(async () => 1) } as never,
      integrationCredentialsService: { resolve: jest.fn(async () => ({})) } as never,
    })
    mockResolve.mockImplementation((token: string) => {
      if (token === 'paymentGatewayService') return actualService
      throw new Error(`Unexpected token: ${token}`)
    })

    const response = await POST(postRequest({ transactionId: TRANSACTION_ID }))

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error, requestId: response.headers.get('x-request-id') })
    expect(mockRunGuardAfter).not.toHaveBeenCalled()
  })

  it('forwards the actual scoped refusal when the transaction disappears between route and service reads', async () => {
    const transaction = { ...makeTransaction(), organizationId: 'org-1', tenantId: 'tenant-1' }
    jest.mocked(findOneWithDecryption).mockReset().mockResolvedValueOnce(transaction as never).mockResolvedValueOnce(null)
    const actualService = createPaymentGatewayService({
      em: {} as never,
      integrationCredentialsService: { resolve: jest.fn(async () => ({})) } as never,
    })
    mockResolve.mockImplementation((token: string) => {
      if (token === 'paymentGatewayService') return actualService
      throw new Error(`Unexpected token: ${token}`)
    })

    const response = await POST(postRequest({ transactionId: TRANSACTION_ID }))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Transaction not found' })
    expect(mockRunGuardAfter).not.toHaveBeenCalled()
  })

  describe('GET (read-only)', () => {
    it('returns stored status WITHOUT polling the provider (a read must not mutate)', async () => {
      const res = await GET(getRequest())
      expect(res.status).toBe(200)
      const body = await res.json()
      // Regression for #3269: the GET handler must not invoke the mutating provider poller.
      expect(service.getPaymentStatus).not.toHaveBeenCalled()
      expect(service.findTransaction).toHaveBeenCalledTimes(1)
      // Response reflects the stored transaction state, not a freshly polled value.
      expect(body.status).toBe('authorized')
      expect(body.amount).toBe(100)
    })

    it('returns 404 when the transaction is missing', async () => {
      service.findTransaction.mockResolvedValue(null)
      const res = await GET(getRequest())
      expect(res.status).toBe(404)
      expect(service.getPaymentStatus).not.toHaveBeenCalled()
    })
  })

  describe('POST (guarded refresh)', () => {
    it('polls the provider and routes the write through the mutation guard lifecycle', async () => {
      const res = await POST(postRequest({ transactionId: TRANSACTION_ID }))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(service.getPaymentStatus).toHaveBeenCalledTimes(1)
      expect(service.getPaymentStatus).toHaveBeenCalledWith(TRANSACTION_ID, {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      })
      expect(mockValidateGuard).toHaveBeenCalledTimes(1)
      const guardInput = mockValidateGuard.mock.calls[0][0]
      expect(guardInput).toMatchObject({
        resourceKind: 'payment_gateways.gateway_transaction',
        resourceId: TRANSACTION_ID,
        operation: 'custom',
        requestMethod: 'POST',
      })
      expect(body.status).toBe('captured')
    })

    it('keeps stored exact amounts when the provider reports matching floats only', async () => {
      service.findTransaction.mockResolvedValue({
        ...makeTransaction(),
        amount: '1234.567890123456789012',
        capturedAmount: '1000.000000000000000001',
      })
      service.getPaymentStatus.mockResolvedValue({
        status: 'captured',
        amount: Number('1234.567890123456789012'),
        amountReceived: 1000,
        currencyCode: 'USD',
        providerData: {},
      })
      const res = await POST(postRequest({ transactionId: TRANSACTION_ID }))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.amountExact).toBe('1234.567890123456789012')
      expect(body.amountReceivedExact).toBe('1000.000000000000000001')
    })

    it('prefers the provider float when it differs from the stored amount', async () => {
      service.findTransaction.mockResolvedValue({ ...makeTransaction(), capturedAmount: '100' })
      service.getPaymentStatus.mockResolvedValue({
        status: 'partially_captured',
        amount: 100,
        amountReceived: 40.5,
        currencyCode: 'USD',
        providerData: {},
      })
      const res = await POST(postRequest({ transactionId: TRANSACTION_ID }))
      const body = await res.json()
      expect(body.amountExact).toBe('100')
      expect(body.amountReceivedExact).toBe('40.5')
    })

    it('blocks the write when the mutation guard denies it', async () => {
      mockValidateGuard.mockResolvedValue({ ok: false, status: 409, body: { error: 'locked' } })
      const res = await POST(postRequest({ transactionId: TRANSACTION_ID }))
      expect(res.status).toBe(409)
      expect(service.getPaymentStatus).not.toHaveBeenCalled()
    })

    it('rejects an invalid payload with 422', async () => {
      const res = await POST(postRequest({ transactionId: 'not-a-uuid' }))
      expect(res.status).toBe(422)
      expect(service.getPaymentStatus).not.toHaveBeenCalled()
    })

    it('returns 404 when the transaction is missing', async () => {
      service.findTransaction.mockResolvedValue(null)
      const res = await POST(postRequest({ transactionId: TRANSACTION_ID }))
      expect(res.status).toBe(404)
      expect(service.getPaymentStatus).not.toHaveBeenCalled()
    })
  })
})
