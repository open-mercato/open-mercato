/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/payment_gateways/api/webhook/[provider]/route'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getWebhookHandler,
  WebhookVerificationUnavailableError,
  type WebhookResponseOutcome,
} from '@open-mercato/shared/modules/payment_gateways/types'
import { getPaymentGatewayQueue } from '@open-mercato/core/modules/payment_gateways/lib/queue'
import { processPaymentGatewayWebhookJob } from '@open-mercato/core/modules/payment_gateways/lib/webhook-processor'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  buildWebhookReferenceKey,
  markEstablishedWebhookReference,
  resetUntrustedAdmissionState,
} from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import { markPaymentWebhookReferencesEstablished } from '@open-mercato/core/modules/payment_gateways/lib/webhook-reference'

const mockResolve = jest.fn()
const mockRateLimiterService: {
  trustProxyDepth: number
  consume: jest.Mock
  get?: jest.Mock
  reward?: jest.Mock
} = { trustProxyDepth: 1, consume: jest.fn() }
const mockCredentialsService = { resolve: jest.fn() }
const mockQueue = { enqueue: jest.fn() }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: mockResolve,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/modules/payment_gateways/types', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/payment_gateways/types'),
  getWebhookHandler: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/payment_gateways/lib/queue', () => ({
  getPaymentGatewayQueue: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/payment_gateways/lib/webhook-processor', () => ({
  processPaymentGatewayWebhookJob: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(),
}))

function createMockRequest(body: string, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/api/payment_gateways/webhook/stripe', {
    method: 'POST',
    headers,
    body,
  })
}

describe('payment gateway webhook route security', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetUntrustedAdmissionState(mockRateLimiterService)
    delete mockRateLimiterService.get
    delete mockRateLimiterService.reward
    mockRateLimiterService.consume.mockResolvedValue({
      allowed: true,
      remainingPoints: 59,
      msBeforeNext: 0,
      consumedPoints: 1,
    })
    mockCredentialsService.resolve.mockResolvedValue({})
    mockResolve.mockImplementation((token: string) => {
      if (token === 'rateLimiterService') return mockRateLimiterService
      if (token === 'em') return {}
      if (token === 'paymentGatewayService') return {}
      if (token === 'integrationCredentialsService') return mockCredentialsService
      if (token === 'integrationLogService') return {}
      throw new Error(`Unexpected token: ${token}`)
    })
    ;(getPaymentGatewayQueue as jest.Mock).mockReturnValue(mockQueue)
  })

  test('rate limits unauthenticated provider webhooks before parsing the body', async () => {
    const request = createMockRequest('{"session":"sess_1"}', { 'x-forwarded-for': '203.0.113.9' })
    const getReaderSpy = jest.spyOn(request.body!, 'getReader')
    ;(getWebhookHandler as jest.Mock).mockReturnValue({
      handler: jest.fn(),
      readSessionIdHint: jest.fn(),
    })
    mockRateLimiterService.consume.mockResolvedValueOnce({
      allowed: false,
      remainingPoints: 0,
      msBeforeNext: 30_000,
      consumedPoints: 61,
    })

    const response = await POST(request, { params: { provider: 'stripe' } })

    expect(response.status).toBe(429)
    expect(mockRateLimiterService.consume).toHaveBeenCalledWith('stripe:203.0.113.9', {
      points: 60,
      duration: 60,
      keyPrefix: 'payment_gateways:webhook',
    })
    expect(getReaderSpy).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  test('fails open when the rate limiter throws during webhook ingestion', async () => {
    const request = createMockRequest('{"session":"sess_1"}', { 'x-forwarded-for': '203.0.113.9' })
    ;(getWebhookHandler as jest.Mock).mockReturnValue({
      handler: jest.fn(),
      readSessionIdHint: jest.fn(() => 'sess_1'),
    })
    mockRateLimiterService.consume.mockRejectedValueOnce(new Error('redis down'))
    ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([])

    const response = await POST(request, { params: { provider: 'stripe' } })

    expect(response.status).toBe(401)
    expect(findWithDecryption).toHaveBeenCalled()
  })

  test('rejects an oversized declared body before verification', async () => {
    const handler = jest.fn()
    ;(getWebhookHandler as jest.Mock).mockReturnValue({
      handler,
      readSessionIdHint: jest.fn(),
      maxBodyBytes: 1024 * 1024,
    })
    const request = new Request('http://localhost/api/payment_gateways/webhook/stripe', {
      method: 'POST',
      headers: { 'content-length': String(1024 * 1024 + 1) },
      body: '{}',
    })

    const response = await POST(request, { params: { provider: 'stripe' } })

    expect(response.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  test('preserves the legacy body reader when the provider does not opt into a limit', async () => {
    ;(getWebhookHandler as jest.Mock).mockReturnValue({
      handler: jest.fn(),
      readSessionIdHint: jest.fn(() => null),
    })
    const request = new Request('http://localhost/api/payment_gateways/webhook/stripe', {
      method: 'POST',
      headers: { 'content-length': String(1024 * 1024 + 1) },
      body: '{}',
    })
    const textSpy = jest.spyOn(request, 'text')

    const response = await POST(request, { params: { provider: 'stripe' } })

    expect(response.status).toBe(401)
    expect(textSpy).toHaveBeenCalledTimes(1)
  })

  test('does not reflect verifier exception details to unauthenticated callers', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const handler = jest.fn().mockRejectedValue(new Error('secret verifier internals'))
    ;(getWebhookHandler as jest.Mock).mockReturnValue({
      handler,
      readSessionIdHint: () => 'sess_1',
    })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([{
      id: 'txn_1',
      organizationId: 'org_1',
      tenantId: 'tenant_1',
    }])

    const response = await POST(createMockRequest('{"session":"sess_1"}'), { params: { provider: 'stripe' } })
    const body = await response.json()

    expect(response.status).toBe(401)
    expect(body).toEqual({ error: 'Webhook verification failed' })
    expect(JSON.stringify(body)).not.toContain('secret verifier internals')
    expect(processPaymentGatewayWebhookJob).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  test('passes locator context to one-argument JSON locators without changing the handler input', async () => {
    const rawBody = '{"session":"sess_1"}'
    const handler = jest.fn().mockRejectedValue(new Error('verification failed'))
    const readSessionIdHint = jest.fn((payload: Record<string, unknown> | null) => String(payload?.session))
    ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler, readSessionIdHint })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([{ id: 'txn_1', organizationId: 'org_1', tenantId: 'tenant_1' }])

    await POST(createMockRequest(rawBody, { 'content-type': 'application/json' }), { params: { provider: 'stripe' } })

    expect(readSessionIdHint).toHaveBeenCalledWith(
      { session: 'sess_1' },
      expect.objectContaining({ rawBody, headers: expect.objectContaining({ 'content-type': 'application/json' }) }),
    )
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ rawBody }))
    expect(typeof handler.mock.calls[0][0].rawBody).toBe('string')
  })

  test('locates the session from exact bytes and hands the identical Buffer to the handler', async () => {
    const bytes = Buffer.concat([Buffer.from('session_id=sess_9&note='), Buffer.from([0xff, 0xfe]), Buffer.from('&x=1')])
    const handler = jest.fn().mockRejectedValue(new Error('verification failed'))
    const readSessionIdHint = jest.fn((_payload: Record<string, unknown> | null, context?: { rawBody: string | Buffer }) => {
      const raw = context?.rawBody
      if (!Buffer.isBuffer(raw)) return null
      return new URLSearchParams(raw.toString('latin1')).get('session_id')
    })
    ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler, readSessionIdHint, rawBody: 'bytes', maxBodyBytes: 1024 })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([{ id: 'txn_1', organizationId: 'org_1', tenantId: 'tenant_1' }])
    const request = new Request('http://localhost/api/payment_gateways/webhook/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: bytes,
    })

    await POST(request, { params: { provider: 'stripe' } })

    const context = readSessionIdHint.mock.calls[0][1] as { rawBody: Buffer }
    expect(Buffer.isBuffer(context.rawBody)).toBe(true)
    expect(context.rawBody.equals(bytes)).toBe(true)
    expect(handler.mock.calls[0][0].rawBody).toBe(context.rawBody)
    expect((findWithDecryption as jest.Mock).mock.calls[0][2]).toMatchObject({ providerSessionId: 'sess_9' })
  })

  test('delivers lowercase header names to the locator and handler regardless of request casing', async () => {
    const handler = jest.fn().mockRejectedValue(new Error('verification failed'))
    const readSessionIdHint = jest.fn(() => 'sess_1')
    ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler, readSessionIdHint })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([{ id: 'txn_1', organizationId: 'org_1', tenantId: 'tenant_1' }])

    await POST(createMockRequest('{}', { 'X-Provider-Signature': 'sig' }), { params: { provider: 'stripe' } })

    const context = (readSessionIdHint.mock.calls[0] as unknown[])[1] as { headers: Record<string, string> }
    expect(context.headers['x-provider-signature']).toBe('sig')
    expect(context.headers['X-Provider-Signature']).toBeUndefined()
    expect(handler.mock.calls[0][0].headers).toBe(context.headers)
  })

  test('ignores tenant and organization fields in the body when querying candidates', async () => {
    const handler = jest.fn().mockRejectedValue(new Error('verification failed'))
    ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler, readSessionIdHint: () => 'sess_1' })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])

    await POST(
      createMockRequest('{"session":"sess_1","tenantId":"t_evil","organizationId":"o_evil"}'),
      { params: { provider: 'stripe' } },
    )

    expect((findWithDecryption as jest.Mock).mock.calls[0][2]).toEqual({
      providerKey: 'stripe',
      providerSessionId: 'sess_1',
      deletedAt: null,
    })
  })

  describe('payment locator, candidate snapshot and ambiguity rejection', () => {
    const paymentId = '11111111-1111-4111-8111-111111111111'
    const otherPaymentId = '22222222-2222-4222-8222-222222222222'
    const mockReportError = jest.fn()

    function buildTransaction(overrides: Record<string, unknown> = {}) {
      return {
        id: 'txn_1',
        paymentId,
        providerSessionId: 'sess_1',
        amount: '100.0000',
        currencyCode: 'PLN',
        organizationId: 'org_1',
        tenantId: 'tenant_1',
        gatewayMetadata: { secret: 'x' },
        ...overrides,
      }
    }

    function registerHandler(options: {
      handler: jest.Mock
      session?: string | null
      payment?: unknown
    }) {
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler: options.handler,
        ...(options.session !== undefined ? { readSessionIdHint: () => options.session } : {}),
        ...(options.payment !== undefined ? { readPaymentIdHint: () => options.payment } : {}),
      })
    }

    const acceptedEvent = { eventType: 'payment.captured', eventId: 'evt_1', data: {}, idempotencyKey: 'evt_1' }

    beforeEach(() => {
      mockReportError.mockReset()
      ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError: mockReportError })
      ;(processPaymentGatewayWebhookJob as jest.Mock).mockResolvedValue(undefined)
    })

    test('keeps the session-only where clause and query options unchanged', async () => {
      registerHandler({ handler: jest.fn().mockRejectedValue(new Error('nope')), session: 'sess_1' })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([])

      await POST(createMockRequest('{}'), { params: { provider: 'stripe' } })

      expect((findWithDecryption as jest.Mock).mock.calls[0][2]).toEqual({
        providerKey: 'stripe',
        providerSessionId: 'sess_1',
        deletedAt: null,
      })
      expect((findWithDecryption as jest.Mock).mock.calls[0][3]).toEqual({ limit: 10, orderBy: { createdAt: 'desc' } })
    })

    test('uses a non-empty session hint exactly as returned', async () => {
      registerHandler({ handler: jest.fn().mockRejectedValue(new Error('nope')), session: ' sess_1 ' })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([])

      await POST(createMockRequest('{}'), { params: { provider: 'stripe' } })

      expect((findWithDecryption as jest.Mock).mock.calls[0][2]).toEqual({
        providerKey: 'stripe',
        providerSessionId: ' sess_1 ',
        deletedAt: null,
      })
    })

    test('accepts a non-v4 UUID as a payment id hint', async () => {
      const legacyPaymentId = '11111111-1111-1111-1111-111111111111'
      registerHandler({ handler: jest.fn().mockRejectedValue(new Error('nope')), payment: legacyPaymentId })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([])

      await POST(createMockRequest('{}'), { params: { provider: 'mock' } })

      expect((findWithDecryption as jest.Mock).mock.calls[0][2]).toEqual({
        providerKey: 'mock',
        paymentId: legacyPaymentId,
        deletedAt: null,
      })
    })

    test('locates candidates by payment id only', async () => {
      registerHandler({ handler: jest.fn().mockRejectedValue(new Error('nope')), payment: paymentId })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([])

      await POST(createMockRequest('{}'), { params: { provider: 'mock' } })

      expect((findWithDecryption as jest.Mock).mock.calls[0][2]).toEqual({
        providerKey: 'mock',
        paymentId,
        deletedAt: null,
      })
      expect((findWithDecryption as jest.Mock).mock.calls[0][3]).toEqual({ limit: 10, orderBy: { createdAt: 'desc' } })
    })

    test('intersects session and payment hints when both are present', async () => {
      registerHandler({ handler: jest.fn().mockRejectedValue(new Error('nope')), session: 'sess_1', payment: paymentId })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([])

      const response = await POST(createMockRequest('{}'), { params: { provider: 'mock' } })

      expect(response.status).toBe(401)
      expect((findWithDecryption as jest.Mock).mock.calls[0][2]).toEqual({
        providerKey: 'mock',
        providerSessionId: 'sess_1',
        paymentId,
        deletedAt: null,
      })
    })

    test('ignores a malformed payment id hint', async () => {
      registerHandler({ handler: jest.fn().mockRejectedValue(new Error('nope')), session: 'sess_1', payment: 'not-a-uuid' })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([])

      await POST(createMockRequest('{}'), { params: { provider: 'mock' } })

      expect((findWithDecryption as jest.Mock).mock.calls[0][2]).toEqual({
        providerKey: 'mock',
        providerSessionId: 'sess_1',
        deletedAt: null,
      })
    })

    test('does not query and rejects when no valid hint is present', async () => {
      const handler = jest.fn()
      registerHandler({ handler, session: '', payment: 'invalid' })

      const response = await POST(createMockRequest('{}'), { params: { provider: 'mock' } })

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Webhook verification failed' })
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()
    })

    test('passes exactly the candidate snapshot fields to the handler', async () => {
      const handler = jest.fn().mockResolvedValue(acceptedEvent)
      registerHandler({ handler, payment: paymentId })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([buildTransaction({ providerSessionId: undefined })])

      const response = await POST(createMockRequest('{}'), { params: { provider: 'mock' } })

      expect(response.status).toBe(202)
      expect(handler.mock.calls[0][0].candidate).toEqual({
        transactionId: 'txn_1',
        paymentId,
        providerSessionId: null,
        amount: '100.0000',
        currencyCode: 'PLN',
      })
    })

    test('continues to the next candidate when the first rejects on a snapshot mismatch', async () => {
      const handler = jest.fn(async (input: { candidate?: { amount: string } }) => {
        if (input.candidate?.amount !== '25.0000') throw new Error('amount mismatch')
        return acceptedEvent
      })
      registerHandler({ handler, session: 'sess_1' })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([
        buildTransaction(),
        buildTransaction({ id: 'txn_2', amount: '25.0000', organizationId: 'org_2', tenantId: 'tenant_2' }),
      ])

      const response = await POST(createMockRequest('{}'), { params: { provider: 'mock' } })

      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ received: true, queued: true })
      expect(handler).toHaveBeenCalledTimes(2)
      expect(processPaymentGatewayWebhookJob).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          providerKey: 'mock',
          event: acceptedEvent,
          transactionId: 'txn_2',
          scope: { organizationId: 'org_2', tenantId: 'tenant_2' },
        }),
      )
    })

    test('verifies each candidate with its own tenant credentials and selects the matching scope', async () => {
      mockCredentialsService.resolve.mockImplementation(async (_key: string, scope: { tenantId: string }) => ({
        secret: `secret_${scope.tenantId}`,
      }))
      const handler = jest.fn(async (input: { credentials: Record<string, unknown> }) => {
        if (input.credentials.secret !== 'secret_tenant_b') throw new Error('bad signature')
        return acceptedEvent
      })
      registerHandler({ handler, payment: paymentId })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([
        buildTransaction({ organizationId: 'org_a', tenantId: 'tenant_a' }),
        buildTransaction({ id: 'txn_b', paymentId: otherPaymentId, organizationId: 'org_b', tenantId: 'tenant_b' }),
      ])

      const response = await POST(createMockRequest('{}'), { params: { provider: 'mock' } })

      expect(response.status).toBe(202)
      expect(mockCredentialsService.resolve).toHaveBeenCalledWith('gateway_mock', { organizationId: 'org_a', tenantId: 'tenant_a' })
      expect(mockCredentialsService.resolve).toHaveBeenCalledWith('gateway_mock', { organizationId: 'org_b', tenantId: 'tenant_b' })
      expect(processPaymentGatewayWebhookJob).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ transactionId: 'txn_b', scope: { organizationId: 'org_b', tenantId: 'tenant_b' } }),
      )
    })

    test('fails closed when more than one candidate verifies', async () => {
      const originalStrategy = process.env.QUEUE_STRATEGY
      process.env.QUEUE_STRATEGY = 'async'
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const handler = jest.fn().mockResolvedValue(acceptedEvent)
        registerHandler({ handler, session: 'sess_1' })
        ;(findWithDecryption as jest.Mock).mockResolvedValue([
          buildTransaction(),
          buildTransaction({ id: 'txn_2', organizationId: 'org_2', tenantId: 'tenant_2' }),
        ])

        const response = await POST(createMockRequest('{}'), { params: { provider: 'mock' } })

        expect(response.status).toBe(401)
        expect(await response.json()).toEqual({ error: 'Webhook verification failed' })
        expect(handler).toHaveBeenCalledTimes(2)
        expect(mockQueue.enqueue).not.toHaveBeenCalled()
        expect(processPaymentGatewayWebhookJob).not.toHaveBeenCalled()
        expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
          module: 'payment_gateways',
          code: 'payment_gateways.webhook_ambiguous_candidates',
        })
      } finally {
        errorSpy.mockRestore()
        if (originalStrategy === undefined) delete process.env.QUEUE_STRATEGY
        else process.env.QUEUE_STRATEGY = originalStrategy
      }
    })
  })

  describe('typed webhook outcomes and provider response formatting', () => {
    const mockReportError = jest.fn()
    const acceptedEvent = { eventType: 'payment.captured', eventId: 'evt_1', data: {}, idempotencyKey: 'evt_1' }
    const transaction = {
      id: 'txn_1',
      paymentId: '11111111-1111-4111-8111-111111111111',
      providerSessionId: 'sess_1',
      amount: '100.0000',
      currencyCode: 'PLN',
      organizationId: 'org_1',
      tenantId: 'tenant_1',
    }
    const outcomes: WebhookResponseOutcome[] = [
      'accepted',
      'no_candidate',
      'verification_failed',
      'verification_unavailable',
      'processing_failed',
      'payload_too_large',
      'rate_limited',
    ]
    const fixtureResponses: Record<WebhookResponseOutcome, { status: number; body: string }> = {
      accepted: { status: 200, body: 'TRUE' },
      no_candidate: { status: 400, body: 'FALSE - no candidate' },
      verification_failed: { status: 401, body: 'FALSE - verification failed' },
      verification_unavailable: { status: 503, body: 'RETRY - verification unavailable' },
      processing_failed: { status: 500, body: 'RETRY - processing failed' },
      payload_too_large: { status: 413, body: 'FALSE - payload too large' },
      rate_limited: { status: 429, body: 'RETRY - rate limited' },
    }
    const legacyResponses: Record<WebhookResponseOutcome, { status: number; body: Record<string, unknown> }> = {
      accepted: { status: 202, body: { received: true, queued: true } },
      no_candidate: { status: 401, body: { error: 'Webhook verification failed' } },
      verification_failed: { status: 401, body: { error: 'Webhook verification failed' } },
      verification_unavailable: { status: 401, body: { error: 'Webhook verification failed' } },
      processing_failed: { status: 401, body: { error: 'Webhook verification failed' } },
      payload_too_large: { status: 413, body: { error: 'Webhook payload too large' } },
      rate_limited: { status: 429, body: { error: 'Too many requests. Please try again later.' } },
    }
    let originalStrategy: string | undefined
    let consoleSpies: jest.SpyInstance[] = []

    function register(handler: jest.Mock, extra: Record<string, unknown> = {}) {
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint: () => 'sess_1',
        ...extra,
      })
    }

    function arrange(outcome: WebhookResponseOutcome, extra: Record<string, unknown> = {}): Request {
      ;(findWithDecryption as jest.Mock).mockResolvedValue([transaction])
      const handler = jest.fn().mockResolvedValue(acceptedEvent)
      if (outcome === 'no_candidate') (findWithDecryption as jest.Mock).mockResolvedValue([])
      if (outcome === 'verification_failed') handler.mockRejectedValue(new Error('bad signature'))
      if (outcome === 'verification_unavailable') handler.mockRejectedValue(new WebhookVerificationUnavailableError())
      if (outcome === 'processing_failed') {
        ;(processPaymentGatewayWebhookJob as jest.Mock).mockRejectedValue(new Error('database down'))
      }
      if (outcome === 'rate_limited') {
        mockRateLimiterService.consume.mockResolvedValueOnce({
          allowed: false,
          remainingPoints: 0,
          msBeforeNext: 30_000,
          consumedPoints: 61,
        })
      }
      register(handler, { ...(outcome === 'payload_too_large' ? { maxBodyBytes: 4 } : {}), ...extra })
      return createMockRequest('{"session":"sess_1"}')
    }

    function fixtureFormatter(outcome: WebhookResponseOutcome) {
      return fixtureResponses[outcome]
    }

    beforeEach(() => {
      originalStrategy = process.env.QUEUE_STRATEGY
      delete process.env.QUEUE_STRATEGY
      mockReportError.mockReset()
      ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError: mockReportError })
      ;(processPaymentGatewayWebhookJob as jest.Mock).mockResolvedValue(undefined)
      mockQueue.enqueue.mockResolvedValue(undefined)
      consoleSpies = (['info', 'warn', 'error'] as const).map((method) =>
        jest.spyOn(console, method).mockImplementation(() => undefined),
      )
    })

    afterEach(() => {
      consoleSpies.forEach((spy) => spy.mockRestore())
      if (originalStrategy === undefined) delete process.env.QUEUE_STRATEGY
      else process.env.QUEUE_STRATEGY = originalStrategy
    })

    test.each(outcomes)('keeps the exact legacy response for %s without a formatter', async (outcome) => {
      const response = await POST(arrange(outcome), { params: { provider: 'stripe' } })

      expect(response.status).toBe(legacyResponses[outcome].status)
      expect(response.headers.get('content-type')).toBe('application/json')
      expect(await response.text()).toBe(JSON.stringify(legacyResponses[outcome].body))
    })

    test('keeps the legacy rate limiter response headers without a formatter', async () => {
      const response = await POST(arrange('rate_limited'), { params: { provider: 'stripe' } })

      expect(response.headers.get('retry-after')).toBe('30')
      expect(response.headers.get('x-ratelimit-limit')).toBe('60')
    })

    test.each(outcomes)('formats the %s outcome with the provider formatter', async (outcome) => {
      const formatResponse = jest.fn(fixtureFormatter)

      const response = await POST(arrange(outcome, { formatResponse }), { params: { provider: 'tpay' } })

      expect(formatResponse).toHaveBeenCalledWith(outcome)
      expect(response.status).toBe(fixtureResponses[outcome].status)
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
      expect(await response.text()).toBe(fixtureResponses[outcome].body)
      expect(mockReportError).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        code: 'payment_gateways.webhook_formatter_invalid',
      }))
    })

    test('keeps the rate limiter headers on a formatted rate limited response', async () => {
      const response = await POST(arrange('rate_limited', { formatResponse: fixtureFormatter }), {
        params: { provider: 'tpay' },
      })

      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('30')
      expect(response.headers.get('x-ratelimit-remaining')).toBe('0')
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    })

    test('formats an object body as JSON with a custom JSON content type', async () => {
      const formatResponse = () => ({ status: 200, body: { ok: true }, contentType: 'application/vnd.provider+json' })

      const response = await POST(arrange('accepted', { formatResponse }), { params: { provider: 'tpay' } })

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('application/vnd.provider+json')
      expect(await response.text()).toBe('{"ok":true}')
    })

    test.each(['async', 'local'])('never reports accepted when %s processing fails', async (mode) => {
      if (mode === 'async') {
        process.env.QUEUE_STRATEGY = 'async'
        mockQueue.enqueue.mockRejectedValue(new Error('redis down'))
      } else {
        ;(processPaymentGatewayWebhookJob as jest.Mock).mockRejectedValue(new Error('database down'))
      }
      ;(findWithDecryption as jest.Mock).mockResolvedValue([transaction])
      const formatResponse = jest.fn(fixtureFormatter)
      register(jest.fn().mockResolvedValue(acceptedEvent), { formatResponse })

      const response = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(formatResponse).toHaveBeenCalledWith('processing_failed')
      expect(formatResponse).not.toHaveBeenCalledWith('accepted')
      expect(response.status).toBe(500)
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'payment_gateways',
        code: 'payment_gateways.webhook_processing_failed',
      })
    })

    test('returns the legacy 401 when async enqueue fails without a formatter', async () => {
      process.env.QUEUE_STRATEGY = 'async'
      mockQueue.enqueue.mockRejectedValue(new Error('redis down'))
      ;(findWithDecryption as jest.Mock).mockResolvedValue([transaction])
      register(jest.fn().mockResolvedValue(acceptedEvent))

      const response = await POST(createMockRequest('{}'), { params: { provider: 'stripe' } })

      expect(response.status).toBe(401)
      expect(await response.text()).toBe('{"error":"Webhook verification failed"}')
    })

    test('classifies unavailable verification separately from failed verification', async () => {
      const formatResponse = jest.fn(fixtureFormatter)
      const handler = jest.fn()
        .mockRejectedValueOnce(new Error('bad signature'))
        .mockRejectedValueOnce(new WebhookVerificationUnavailableError())
      ;(findWithDecryption as jest.Mock).mockResolvedValue([transaction, { ...transaction, id: 'txn_2' }])
      register(handler, { formatResponse })

      const unavailable = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(formatResponse).toHaveBeenLastCalledWith('verification_unavailable')
      expect(unavailable.status).toBe(503)

      handler.mockRejectedValue(new Error('bad signature'))
      const failed = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(formatResponse).toHaveBeenLastCalledWith('verification_failed')
      expect(failed.status).toBe(401)
    })

    test('classifies an ambiguous match as verification failed', async () => {
      const formatResponse = jest.fn(fixtureFormatter)
      ;(findWithDecryption as jest.Mock).mockResolvedValue([transaction, { ...transaction, id: 'txn_2' }])
      register(jest.fn().mockResolvedValue(acceptedEvent), { formatResponse })

      const response = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(formatResponse).toHaveBeenCalledWith('verification_failed')
      expect(response.status).toBe(401)
      expect(processPaymentGatewayWebhookJob).not.toHaveBeenCalled()
    })

    test.each([
      ['status below range', () => ({ status: 199, body: 'x' })],
      ['status above range', () => ({ status: 600, body: 'x' })],
      ['fractional status', () => ({ status: 1.5, body: 'x' })],
      ['array body', () => ({ status: 200, body: ['x'] })],
      ['class instance body', () => ({ status: 200, body: new Date() })],
      ['content type with a newline', () => ({ status: 200, body: 'x', contentType: 'text/plain\nX-Injected: 1' })],
      ['text body with JSON content type', () => ({ status: 200, body: 'x', contentType: 'application/json' })],
      ['object body with text content type', () => ({ status: 200, body: { ok: true }, contentType: 'text/plain' })],
      ['throwing formatter', () => {
        throw new Error('formatter exploded')
      }],
    ])('fails closed with a generic 500 for %s', async (_label, formatResponse) => {
      const response = await POST(arrange('accepted', { formatResponse }), { params: { provider: 'tpay' } })

      expect(response.status).toBe(500)
      expect(response.headers.get('content-type')).toBe('application/json')
      expect(await response.text()).toBe('{"error":"Internal server error"}')
      expect(response.headers.get('x-injected')).toBeNull()
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'payment_gateways',
        code: 'payment_gateways.webhook_formatter_invalid',
      })
    })

    test.each([
      ['without a formatter', undefined],
      ['with a formatter', fixtureFormatter],
    ])('stops before locating, resolving credentials or verifying on body overflow %s', async (_label, formatter) => {
      const handler = jest.fn()
      const readSessionIdHint = jest.fn(() => 'sess_1')
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint,
        maxBodyBytes: 4,
        ...(formatter ? { formatResponse: formatter } : {}),
      })

      const response = await POST(createMockRequest('{"session":"sess_1"}'), { params: { provider: 'tpay' } })

      expect(response.status).toBe(413)
      expect(readSessionIdHint).not.toHaveBeenCalled()
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()
    })

    test('returns 404 for an unknown provider without formatting', async () => {
      ;(getWebhookHandler as jest.Mock).mockReturnValue(undefined)

      const response = await POST(createMockRequest('{}'), { params: { provider: 'unknown' } })

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'No webhook handler for provider: unknown' })
      expect(mockRateLimiterService.consume).not.toHaveBeenCalled()
    })
  })
  describe('infrastructure failures and duplicate candidates', () => {
    const paymentId = '6f1c2b8e-1d2a-4c3b-9e4f-5a6b7c8d9e0f'
    const mockReportError = jest.fn()
    let consoleSpies: jest.SpyInstance[] = []

    function transaction(overrides: Record<string, unknown> = {}) {
      return {
        id: 'txn_1',
        paymentId,
        providerSessionId: 'sess_1',
        amount: '100.0000',
        currencyCode: 'PLN',
        organizationId: 'org_1',
        tenantId: 'tenant_1',
        ...overrides,
      }
    }

    beforeEach(() => {
      mockReportError.mockReset()
      ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError: mockReportError })
      ;(processPaymentGatewayWebhookJob as jest.Mock).mockResolvedValue(undefined)
      consoleSpies = (['info', 'warn', 'error'] as const).map((method) =>
        jest.spyOn(console, method).mockImplementation(() => undefined),
      )
    })

    afterEach(() => {
      consoleSpies.forEach((spy) => spy.mockRestore())
    })

    test('maps a throwing locator to no_candidate and reports it', async () => {
      const handler = jest.fn()
      const formatResponse = jest.fn((outcome: WebhookResponseOutcome) => ({ status: 400, body: outcome }))
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint: () => {
          throw new Error('malformed form body')
        },
        formatResponse,
      })

      const response = await POST(createMockRequest('a=b'), { params: { provider: 'tpay' } })

      expect(formatResponse).toHaveBeenCalledWith('no_candidate')
      expect(response.status).toBe(400)
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'payment_gateways',
        code: 'payment_gateways.webhook_locator_failed',
      })
    })

    test('keeps the legacy 401 when the candidate lookup fails and reports processing_failed', async () => {
      ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler: jest.fn(), readSessionIdHint: () => 'sess_1' })
      ;(findWithDecryption as jest.Mock).mockRejectedValueOnce(new Error('database unavailable'))

      const legacy = await POST(createMockRequest('{}'), { params: { provider: 'stripe' } })

      expect(legacy.status).toBe(401)
      expect(await legacy.json()).toEqual({ error: 'Webhook verification failed' })
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'payment_gateways',
        code: 'payment_gateways.webhook_lookup_failed',
      })

      const formatResponse = jest.fn((outcome: WebhookResponseOutcome) => ({ status: 503, body: outcome }))
      ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler: jest.fn(), readSessionIdHint: () => 'sess_1', formatResponse })
      ;(findWithDecryption as jest.Mock).mockRejectedValueOnce(new Error('database unavailable'))

      const formatted = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(formatResponse).toHaveBeenCalledWith('processing_failed')
      expect(formatted.status).toBe(503)
    })

    test('fails closed when one candidate cannot be verified even if another verifies', async () => {
      const handler = jest.fn(async () => ({ eventType: 'payment.captured', eventId: 'evt_1', data: {}, idempotencyKey: 'evt_1', timestamp: new Date() }))
      ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler, readSessionIdHint: () => 'sess_1' })
      ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([
        transaction({ id: 'txn_other', organizationId: 'org_2', tenantId: 'tenant_2' }),
        transaction(),
      ])
      mockCredentialsService.resolve
        .mockRejectedValueOnce(new Error('decryption failed'))
        .mockResolvedValueOnce({ secret: 'tenant_1' })

      const legacy = await POST(createMockRequest('{}'), { params: { provider: 'stripe' } })

      expect(legacy.status).toBe(401)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(processPaymentGatewayWebhookJob).not.toHaveBeenCalled()
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'payment_gateways',
        code: 'payment_gateways.webhook_credentials_failed',
      })

      const formatResponse = jest.fn((outcome: WebhookResponseOutcome) => ({ status: 503, body: outcome }))
      ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler, readSessionIdHint: () => 'sess_1', formatResponse })
      ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([
        transaction({ id: 'txn_other', organizationId: 'org_2', tenantId: 'tenant_2' }),
        transaction(),
      ])
      mockCredentialsService.resolve
        .mockResolvedValueOnce({ secret: 'tenant_2' })
        .mockResolvedValueOnce({ secret: 'tenant_1' })
      handler
        .mockRejectedValueOnce(new WebhookVerificationUnavailableError())
        .mockResolvedValueOnce({ eventType: 'payment.captured', eventId: 'evt_1', data: {}, idempotencyKey: 'evt_1', timestamp: new Date() })

      const formatted = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(formatResponse).toHaveBeenCalledWith('verification_unavailable')
      expect(formatted.status).toBe(503)
      expect(processPaymentGatewayWebhookJob).not.toHaveBeenCalled()
    })

    test('classifies credential resolution failure without a verified candidate as verification_unavailable', async () => {
      const handler = jest.fn()
      const formatResponse = jest.fn((outcome: WebhookResponseOutcome) => ({ status: 503, body: outcome }))
      ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler, readSessionIdHint: () => 'sess_1', formatResponse })
      ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([transaction()])
      mockCredentialsService.resolve.mockRejectedValueOnce(new Error('decryption failed'))

      const response = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(formatResponse).toHaveBeenCalledWith('verification_unavailable')
      expect(response.status).toBe(503)
      expect(handler).not.toHaveBeenCalled()
    })

    test('rejects two same-tenant transactions located only by payment id unless the verifier narrows them', async () => {
      const event = { eventType: 'payment.captured', eventId: 'evt_1', data: {}, idempotencyKey: 'evt_1', timestamp: new Date() }
      ;(findWithDecryption as jest.Mock).mockResolvedValue([
        transaction({ id: 'txn_retry', providerSessionId: 'sess_2' }),
        transaction(),
      ])
      const permissive = jest.fn(async () => event)
      ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler: permissive, readPaymentIdHint: () => paymentId })

      const ambiguous = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(ambiguous.status).toBe(401)
      expect(processPaymentGatewayWebhookJob).not.toHaveBeenCalled()

      const narrowing = jest.fn(async (input: { candidate?: { providerSessionId: string | null } }) => {
        if (input.candidate?.providerSessionId !== 'sess_1') throw new Error('session mismatch')
        return event
      })
      ;(getWebhookHandler as jest.Mock).mockReturnValue({ handler: narrowing, readPaymentIdHint: () => paymentId })

      const accepted = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(accepted.status).toBe(202)
      expect(processPaymentGatewayWebhookJob).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ transactionId: 'txn_1' }),
      )
    })

    test('rejects a non-JSON media type such as text/json for an object body', async () => {
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler: jest.fn(),
        readSessionIdHint: () => null,
        formatResponse: () => ({ status: 400, body: { ok: false }, contentType: 'text/json' }),
      })

      const response = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })

      expect(response.status).toBe(500)
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'payment_gateways',
        code: 'payment_gateways.webhook_formatter_invalid',
      })
    })
  })

  describe('rate-limit isolation when no trusted client IP exists (#13897)', () => {
    const acceptedEvent = { eventType: 'payment.captured', eventId: 'evt_1', data: {}, idempotencyKey: 'evt_1' }
    let consoleSpies: jest.SpyInstance[] = []

    function installStatefulRateLimiter(trustProxyDepth: number) {
      const counts = new Map<string, number>()
      mockRateLimiterService.trustProxyDepth = trustProxyDepth
      mockRateLimiterService.consume.mockImplementation(
        async (key: string, config: { points: number; duration: number; keyPrefix?: string }) => {
          const bucketKey = `${config.keyPrefix ?? ''}:${key}`
          const nextCount = (counts.get(bucketKey) ?? 0) + 1
          counts.set(bucketKey, nextCount)
          const allowed = nextCount <= config.points
          return {
            allowed,
            remainingPoints: Math.max(0, config.points - nextCount),
            msBeforeNext: allowed ? 0 : config.duration * 1000,
            consumedPoints: nextCount,
          }
        },
      )
      mockRateLimiterService.get = jest.fn(
        async (key: string, config: { points: number; duration: number; keyPrefix?: string }) => {
          const bucketKey = `${config.keyPrefix ?? ''}:${key}`
          const consumed = counts.get(bucketKey)
          if (!consumed) return null
          const remainingPoints = Math.max(0, config.points - consumed)
          return {
            allowed: remainingPoints > 0,
            remainingPoints,
            msBeforeNext: remainingPoints > 0 ? 0 : config.duration * 1000,
            consumedPoints: consumed,
          }
        },
      )
      mockRateLimiterService.reward = jest.fn(
        async (key: string, points: number, config: { points: number; duration: number; keyPrefix?: string }) => {
          const bucketKey = `${config.keyPrefix ?? ''}:${key}`
          const nextCount = Math.max(0, (counts.get(bucketKey) ?? 0) - points)
          counts.set(bucketKey, nextCount)
          return {
            allowed: true,
            remainingPoints: Math.max(0, config.points - nextCount),
            msBeforeNext: 0,
            consumedPoints: nextCount,
          }
        },
      )
      return counts
    }

    beforeEach(() => {
      ;(processPaymentGatewayWebhookJob as jest.Mock).mockResolvedValue(undefined)
      consoleSpies = (['info', 'warn', 'error'] as const).map((method) =>
        jest.spyOn(console, method).mockImplementation(() => undefined),
      )
    })

    afterEach(() => {
      mockRateLimiterService.trustProxyDepth = 1
      consoleSpies.forEach((spy) => spy.mockRestore())
    })

    test('accepts a valid webhook at trustProxyDepth=0 after 60+ unsigned requests and isolates other providers', async () => {
      const counts = installStatefulRateLimiter(0)
      const validHandler = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') {
          throw new Error('bad signature')
        }
        return acceptedEvent
      })
      ;(getWebhookHandler as jest.Mock).mockImplementation((provider: string) => {
        if (provider === 'stripe' || provider === 'tpay') {
          return {
            handler: validHandler,
            readSessionIdHint: (payload: Record<string, unknown> | null) =>
              typeof payload?.session === 'string' ? payload.session : null,
          }
        }
        return undefined
      })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { providerSessionId?: string }) => {
          if (where.providerSessionId === 'sess_valid') {
            return [{
              id: 'txn_valid',
              paymentId: '11111111-1111-4111-8111-111111111111',
              providerSessionId: 'sess_valid',
              amount: '100.0000',
              currencyCode: 'USD',
              organizationId: 'org_1',
              tenantId: 'tenant_1',
            }]
          }
          return []
        },
      )

      // 60 unsigned requests hit the unverified bucket and return 401.
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await POST(
          createMockRequest('{"session":"sess_valid"}', {
            'x-forwarded-for': `198.51.100.${(attempt % 200) + 1}`,
          }),
          { params: { provider: 'stripe' } },
        )
        expect(res.status).toBe(401)
      }

      // 61st unsigned request on the same provider is throttled BEFORE DB lookup or signature verification.
      ;(findWithDecryption as jest.Mock).mockClear()
      mockCredentialsService.resolve.mockClear()
      validHandler.mockClear()
      const throttledUnsigned = await POST(
        createMockRequest('{"session":"sess_valid"}', { 'x-forwarded-for': '198.51.100.250' }),
        { params: { provider: 'stripe' } },
      )
      expect(throttledUnsigned.status).toBe(429)
      expect(throttledUnsigned.headers.get('retry-after')).toBe('60')
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(validHandler).not.toHaveBeenCalled()

      // Control: another provider has its own isolated unverified bucket and still answers 401.
      const otherProviderUnsigned = await POST(
        createMockRequest('{"session":"sess_unknown"}'),
        { params: { provider: 'tpay' } },
      )
      expect(otherProviderUnsigned.status).toBe(401)

      // Valid signed webhook on the flooded provider MUST still be accepted.
      const validResponse = await POST(
        createMockRequest('{"session":"sess_valid"}', { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'stripe' } },
      )
      expect(validResponse.status).toBe(202)
      expect(processPaymentGatewayWebhookJob).toHaveBeenCalledTimes(1)
      expect(counts.has('payment_gateways:webhook:stripe:unknown')).toBe(false)
    })

    test('isolates verified transaction buckets across tenants at trustProxyDepth=0', async () => {
      installStatefulRateLimiter(0)
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler: jest.fn().mockResolvedValue(acceptedEvent),
        readSessionIdHint: (payload: Record<string, unknown> | null) =>
          typeof payload?.session === 'string' ? payload.session : null,
      })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { providerSessionId?: string }) => {
          if (where.providerSessionId === 'sess_a') {
            return [{
              id: 'txn_a',
              paymentId: '11111111-1111-4111-8111-111111111111',
              providerSessionId: 'sess_a',
              amount: '10.0000',
              currencyCode: 'USD',
              organizationId: 'org_a',
              tenantId: 'tenant_a',
            }]
          }
          if (where.providerSessionId === 'sess_b') {
            return [{
              id: 'txn_b',
              paymentId: '22222222-2222-4222-8222-222222222222',
              providerSessionId: 'sess_b',
              amount: '20.0000',
              currencyCode: 'USD',
              organizationId: 'org_b',
              tenantId: 'tenant_b',
            }]
          }
          return []
        },
      )

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await POST(createMockRequest('{"session":"sess_a"}'), { params: { provider: 'stripe' } })
        expect(res.status).toBe(202)
      }

      const throttledTenantA = await POST(createMockRequest('{"session":"sess_a"}'), { params: { provider: 'stripe' } })
      expect(throttledTenantA.status).toBe(429)
      expect(processPaymentGatewayWebhookJob).toHaveBeenCalledTimes(60)

      const tenantBResponse = await POST(createMockRequest('{"session":"sess_b"}'), { params: { provider: 'stripe' } })
      expect(tenantBResponse.status).toBe(202)
      expect(processPaymentGatewayWebhookJob).toHaveBeenCalledTimes(61)
    })

    test('still enforces pre-body IP rate limiting when trustProxyDepth=1 and client IP is present', async () => {
      installStatefulRateLimiter(1)
      const handler = jest.fn().mockResolvedValue(acceptedEvent)
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint: () => 'sess_1',
      })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([])

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await POST(
          createMockRequest('{"session":"sess_1"}', { 'x-forwarded-for': '203.0.113.9' }),
          { params: { provider: 'stripe' } },
        )
        expect(res.status).toBe(401)
      }

      ;(findWithDecryption as jest.Mock).mockClear()
      const limited = await POST(
        createMockRequest('{"session":"sess_1"}', { 'x-forwarded-for': '203.0.113.9' }),
        { params: { provider: 'stripe' } },
      )
      expect(limited.status).toBe(429)
      expect(findWithDecryption).not.toHaveBeenCalled()

      const otherIp = await POST(
        createMockRequest('{"session":"sess_1"}', { 'x-forwarded-for': '203.0.113.10' }),
        { params: { provider: 'stripe' } },
      )
      expect(otherIp.status).toBe(401)
    })

    test('does not charge the unverified bucket on verification_unavailable, processing_failed, or 413', async () => {
      const counts = installStatefulRateLimiter(0)
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler: jest.fn().mockRejectedValue(new WebhookVerificationUnavailableError()),
        readSessionIdHint: () => 'sess_1',
        maxBodyBytes: 8,
      })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([{
        id: 'txn_1',
        paymentId: '11111111-1111-4111-8111-111111111111',
        providerSessionId: 'sess_1',
        amount: '10.0000',
        currencyCode: 'USD',
        organizationId: 'org_1',
        tenantId: 'tenant_1',
      }])

      const unavailableRes = await POST(createMockRequest('{}'), { params: { provider: 'stripe' } })
      expect(unavailableRes.status).toBe(401)

      const tooLargeRes = await POST(createMockRequest('{"session":"too-large-payload"}'), { params: { provider: 'stripe' } })
      expect(tooLargeRes.status).toBe(413)

      ;(findWithDecryption as jest.Mock).mockRejectedValueOnce(new Error('db down'))
      const lookupFailedRes = await POST(createMockRequest('{}'), { params: { provider: 'stripe' } })
      expect(lookupFailedRes.status).toBe(401)

      expect(counts.size).toBe(0)
    })

    test('preserves provider formatResponse and rate-limit headers when throttled at trustProxyDepth=0', async () => {
      installStatefulRateLimiter(0)
      const formatResponse = jest.fn((outcome: WebhookResponseOutcome) => ({
        status: outcome === 'accepted' ? 200 : outcome === 'rate_limited' ? 429 : 400,
        body: `FMT:${outcome}`,
      }))
      const handler = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') throw new Error('bad signature')
        return acceptedEvent
      })
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint: () => 'sess_fmt',
        formatResponse,
      })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([{
        id: 'txn_fmt',
        paymentId: '11111111-1111-4111-8111-111111111111',
        providerSessionId: 'sess_fmt',
        amount: '10.0000',
        currencyCode: 'PLN',
        organizationId: 'org_1',
        tenantId: 'tenant_1',
      }])

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })
        expect(res.status).toBe(400)
      }
      const unverifiedThrottled = await POST(createMockRequest('{}'), { params: { provider: 'tpay' } })
      expect(unverifiedThrottled.status).toBe(429)
      expect(await unverifiedThrottled.text()).toBe('FMT:rate_limited')
      expect(unverifiedThrottled.headers.get('retry-after')).toBe('60')
      expect(unverifiedThrottled.headers.get('x-ratelimit-limit')).toBe('60')

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await POST(createMockRequest('{}', { 'x-test-signature': 'valid-sig' }), { params: { provider: 'tpay' } })
        expect(res.status).toBe(200)
      }
      const verifiedThrottled = await POST(
        createMockRequest('{}', { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'tpay' } },
      )
      expect(verifiedThrottled.status).toBe(429)
      expect(await verifiedThrottled.text()).toBe('FMT:rate_limited')
      expect(verifiedThrottled.headers.get('retry-after')).toBe('60')
      expect(verifiedThrottled.headers.get('x-ratelimit-remaining')).toBe('0')
    })

    test('bounds pre-verification DB and credential work under distinct invalid floods while keeping genuine callbacks admitted (#14974)', async () => {
      const counts = installStatefulRateLimiter(0)
      await markPaymentWebhookReferencesEstablished('stripe', 'sess_valid', '11111111-1111-4111-8111-111111111111')
      await markPaymentWebhookReferencesEstablished('stripe', 'sess_flooded', '22222222-2222-4222-8222-222222222222')
      const handler = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') throw new Error('bad signature')
        return acceptedEvent
      })
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint: (payload: Record<string, unknown> | null) =>
          typeof payload?.session === 'string' ? payload.session : null,
      })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { providerSessionId?: string }) => {
          if (where.providerSessionId === 'sess_valid') {
            return [{
              id: 'txn_valid',
              paymentId: '11111111-1111-4111-8111-111111111111',
              providerSessionId: 'sess_valid',
              amount: '10.0000',
              currencyCode: 'USD',
              organizationId: 'org_1',
              tenantId: 'tenant_1',
            }]
          }
          if (where.providerSessionId === 'sess_flooded') {
            return [{
              id: 'txn_flooded',
              paymentId: '22222222-2222-4222-8222-222222222222',
              providerSessionId: 'sess_flooded',
              amount: '20.0000',
              currencyCode: 'USD',
              organizationId: 'org_2',
              tenantId: 'tenant_2',
            }]
          }
          return []
        },
      )

      // 1. Exhaust provider unverified bucket with 60 distinct unknown session IDs.
      for (let i = 0; i < 60; i += 1) {
        const res = await POST(createMockRequest(JSON.stringify({ session: `unknown_${i}` })), { params: { provider: 'stripe' } })
        expect(res.status).toBe(401)
      }

      // 2. Replayed unknown probe is rejected BEFORE DB lookup.
      ;(findWithDecryption as jest.Mock).mockClear()
      mockCredentialsService.resolve.mockClear()
      handler.mockClear()
      const replayedUnknown = await POST(
        createMockRequest(JSON.stringify({ session: 'unknown_0' }), { 'x-forwarded-for': '203.0.113.99' }),
        { params: { provider: 'stripe' } },
      )
      expect(replayedUnknown.status).toBe(429)
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()

      // 3. Steady flow of 20 novel unknown-reference callbacks bounds aggregate DB lookups to
      //    at most 10 (admissionConfig.points) per 10s window, rejects the rest pre-DB, performs
      //    zero credential or signature work, creates zero per-reference keys, and NEVER starves
      //    genuine callbacks for established transactions.
      ;(findWithDecryption as jest.Mock).mockClear()
      for (let i = 0; i < 20; i += 1) {
        const novelInvalid = await POST(
          createMockRequest(JSON.stringify({ session: `novel_unknown_${i}` })),
          { params: { provider: 'stripe' } },
        )
        expect(novelInvalid.status).toBe(429)
      }
      expect(findWithDecryption).toHaveBeenCalledTimes(10)
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()
      expect(Array.from(counts.keys()).some((key) => key.includes(':ref:'))).toBe(false)

      // Further rotating fresh unknown references are rejected BEFORE DB lookup while interleaved
      // genuine signed callbacks for an established payment ALL return 202.
      ;(findWithDecryption as jest.Mock).mockClear()
      for (let i = 0; i < 10; i += 1) {
        const noise = await POST(
          createMockRequest(JSON.stringify({ session: `steady_noise_${i}` })),
          { params: { provider: 'stripe' } },
        )
        expect(noise.status).toBe(429)
        const genuine = await POST(
          createMockRequest(JSON.stringify({ session: 'sess_valid', seq: i }), { 'x-test-signature': 'valid-sig' }),
          { params: { provider: 'stripe' } },
        )
        expect(genuine.status).toBe(202)
      }
      // Only the 10 genuine callbacks reached DB; all 10 rotating steady_noise probes were blocked pre-DB.
      expect(findWithDecryption).toHaveBeenCalledTimes(10)

      // No 401-vs-429 or rate-limit-header existence oracle: both initial and replayed
      // bad-signature probes on an established existing transaction return the exact same 429
      // status and rate-limit headers as an unrecognized non-existing reference once provider
      // admission is drained.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const unrecognizedBadSig = await POST(
          createMockRequest(JSON.stringify({ session: 'sess_unknown_oracle_probe', probe: 'bad' }), { 'x-test-signature': 'wrong' }),
          { params: { provider: 'stripe' } },
        )
        const existingBadSig = await POST(
          createMockRequest(JSON.stringify({ session: 'sess_valid', probe: 'bad' }), { 'x-test-signature': 'wrong' }),
          { params: { provider: 'stripe' } },
        )
        expect(existingBadSig.status).toBe(429)
        expect(existingBadSig.status).toBe(unrecognizedBadSig.status)
        expect(existingBadSig.headers.get('x-ratelimit-limit')).toBe(unrecognizedBadSig.headers.get('x-ratelimit-limit'))
        expect(existingBadSig.headers.get('x-ratelimit-remaining')).toBe(unrecognizedBadSig.headers.get('x-ratelimit-remaining'))
        expect(existingBadSig.headers.get('retry-after')).toBe(unrecognizedBadSig.headers.get('retry-after'))
        expect(existingBadSig.headers.get('x-ratelimit-reset')).toBe(unrecognizedBadSig.headers.get('x-ratelimit-reset'))
      }

      // 4. Flooding a known reference (sess_flooded) with 60+ novel bad signatures bounds further
      //    probes on sess_flooded BEFORE DB lookup, credentials, or verification — while sess_valid
      //    stays completely isolated and accepted.
      for (let i = 0; i < 60; i += 1) {
        const res = await POST(
          createMockRequest(JSON.stringify({ session: 'sess_flooded', bad: i }), { 'x-test-signature': `bad-${i}` }),
          { params: { provider: 'stripe' } },
        )
        expect(res.status).toBe(429)
      }
      for (let i = 0; i < 10; i += 1) {
        const res = await POST(
          createMockRequest(JSON.stringify({ session: 'sess_flooded', novel: i }), { 'x-test-signature': `novel-${i}` }),
          { params: { provider: 'stripe' } },
        )
        expect(res.status).toBe(429)
      }

      ;(findWithDecryption as jest.Mock).mockClear()
      mockCredentialsService.resolve.mockClear()
      handler.mockClear()
      for (let i = 0; i < 5; i += 1) {
        const blocked = await POST(
          createMockRequest(JSON.stringify({ session: 'sess_flooded', after: i }), { 'x-test-signature': `after-${i}` }),
          { params: { provider: 'stripe' } },
        )
        expect(blocked.status).toBe(429)
      }
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()

      const validOnOtherTenant = await POST(
        createMockRequest(JSON.stringify({ session: 'sess_valid', afterFlood: true }), { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'stripe' } },
      )
      expect(validOnOtherTenant.status).toBe(202)
    })

    test('isolates missing-reference floods and tightened per-reference concurrency from genuine callbacks (#14974)', async () => {
      installStatefulRateLimiter(0)
      await markPaymentWebhookReferencesEstablished('stripe', 'sess_valid', '11111111-1111-4111-8111-111111111111')
      await markPaymentWebhookReferencesEstablished('stripe', 'sess_flooded', '22222222-2222-4222-8222-222222222222')
      const resolvers: Array<() => void> = []
      const handler = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') throw new Error('bad signature')
        return acceptedEvent
      })
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint: (payload: Record<string, unknown> | null) =>
          typeof payload?.session === 'string' ? payload.session : null,
      })

      // 1. Missing-reference flood (65 empty payloads) never starves a genuine callback.
      for (let i = 0; i < 65; i += 1) {
        const res = await POST(createMockRequest(JSON.stringify({ noise: i })), { params: { provider: 'stripe' } })
        expect(res.status).toBe(i < 60 ? 401 : 429)
      }

      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { providerSessionId?: string }) => {
          if (where.providerSessionId === 'sess_flooded') {
            return [{
              id: 'txn_flooded',
              paymentId: '22222222-2222-4222-8222-222222222222',
              providerSessionId: 'sess_flooded',
              amount: '20.0000',
              currencyCode: 'USD',
              organizationId: 'org_2',
              tenantId: 'tenant_2',
            }]
          }
          if (where.providerSessionId === 'sess_valid') {
            return [{
              id: 'txn_valid',
              paymentId: '11111111-1111-4111-8111-111111111111',
              providerSessionId: 'sess_valid',
              amount: '10.0000',
              currencyCode: 'USD',
              organizationId: 'org_1',
              tenantId: 'tenant_1',
            }]
          }
          return []
        },
      )

      const validAfterEmptyFlood = await POST(
        createMockRequest('{"session":"sess_valid"}', { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'stripe' } },
      )
      expect(validAfterEmptyFlood.status).toBe(202)

      // 2. Exhaust sess_flooded so its concurrency cap tightens to 1, then hold 1 in-flight lookup
      //    for sess_flooded and verify a 2nd sess_flooded is rejected while sess_valid still passes.
      for (let i = 0; i < 60; i += 1) {
        await POST(
          createMockRequest(JSON.stringify({ session: 'sess_flooded', attempt: i }), { 'x-test-signature': `bad-${i}` }),
          { params: { provider: 'stripe' } },
        )
      }

      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { providerSessionId?: string }) => {
          if (where.providerSessionId === 'sess_flooded') {
            return new Promise((resolve) => {
              resolvers.push(() => resolve([{
                id: 'txn_flooded',
                paymentId: '22222222-2222-4222-8222-222222222222',
                providerSessionId: 'sess_flooded',
                amount: '20.0000',
                currencyCode: 'USD',
                organizationId: 'org_2',
                tenantId: 'tenant_2',
              }]))
            })
          }
          return [{
            id: 'txn_valid',
            paymentId: '11111111-1111-4111-8111-111111111111',
            providerSessionId: 'sess_valid',
            amount: '10.0000',
            currencyCode: 'USD',
            organizationId: 'org_1',
            tenantId: 'tenant_1',
          }]
        },
      )

      const floodedInFlight = POST(
        createMockRequest('{"session":"sess_flooded","c":1}', { 'x-test-signature': 'bad-c1' }),
        { params: { provider: 'stripe' } },
      )
      for (let tick = 0; tick < 20 && resolvers.length < 1; tick += 1) {
        await new Promise((resolve) => setImmediate(resolve))
      }
      expect(resolvers.length).toBe(1)

      const secondFlooded = await POST(
        createMockRequest('{"session":"sess_flooded","c":2}', { 'x-test-signature': 'bad-c2' }),
        { params: { provider: 'stripe' } },
      )
      expect(secondFlooded.status).toBe(429)

      const validWhileFloodedBusy = await POST(
        createMockRequest('{"session":"sess_valid","c":1}', { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'stripe' } },
      )
      expect(validWhileFloodedBusy.status).toBe(202)

      while (resolvers.length > 0) resolvers.shift()?.()
      await floodedInFlight
    })

    test('canonicalizes mixed-case UUID paymentIdHint so case permutations share one bucket (#14974)', async () => {
      installStatefulRateLimiter(0)
      const handler = jest.fn().mockRejectedValue(new Error('bad signature'))
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readPaymentIdHint: (payload: Record<string, unknown> | null) =>
          typeof payload?.paymentId === 'string' ? payload.paymentId : null,
      })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([{
        id: 'txn_uuid',
        paymentId: 'abcdef12-3456-4789-abcd-ef0123456789',
        providerSessionId: 'sess_uuid',
        amount: '10.0000',
        currencyCode: 'PLN',
        organizationId: 'org_1',
        tenantId: 'tenant_1',
      }])

      // Send 70 novel bad-signature probes permuting UUID hex casing (60 unverified + 10 admission).
      const baseUuid = 'abcdef12-3456-4789-abcd-ef0123456789'
      for (let i = 0; i < 70; i += 1) {
        const variant = baseUuid
          .split('')
          .map((ch, idx) => (/[a-f]/.test(ch) && ((i >> (idx % 6)) & 1) ? ch.toUpperCase() : ch))
          .join('')
        const res = await POST(
          createMockRequest(JSON.stringify({ paymentId: variant, seq: i }), { 'x-test-signature': `bad-${i}` }),
          { params: { provider: 'tpay' } },
        )
        expect(res.status).toBe(i < 60 ? 401 : 429)
      }

      // 71st probe with yet another hex-case permutation MUST be rejected BEFORE DB lookup.
      ;(findWithDecryption as jest.Mock).mockClear()
      mockCredentialsService.resolve.mockClear()
      handler.mockClear()
      const blockedVariant = await POST(
        createMockRequest(
          JSON.stringify({ paymentId: baseUuid.toUpperCase(), seq: 71 }),
          { 'x-test-signature': 'bad-71' },
        ),
        { params: { provider: 'tpay' } },
      )
      expect(blockedVariant.status).toBe(429)
      expect(blockedVariant.headers.get('x-ratelimit-limit')).toBe('10')
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()
    })

    test('bounds repeated invented references pre-DB and avoids existence oracles across existing vs non-existing targets (#14974)', async () => {
      const counts = installStatefulRateLimiter(0)
      const handler = jest.fn().mockRejectedValue(new Error('bad signature'))
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint: (payload: Record<string, unknown> | null) =>
          typeof payload?.session === 'string' ? payload.session : null,
      })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { providerSessionId?: string }) => {
          if (where.providerSessionId === 'sess_existing') {
            return [{
              id: 'txn_existing',
              paymentId: '11111111-1111-4111-8111-111111111111',
              providerSessionId: 'sess_existing',
              amount: '10.0000',
              currencyCode: 'USD',
              organizationId: 'org_1',
              tenantId: 'tenant_1',
            }]
          }
          return []
        },
      )

      const probe71 = async (session: string) => {
        for (let i = 0; i < 70; i += 1) {
          await POST(
            createMockRequest(JSON.stringify({ session, seq: i }), { 'x-test-signature': `bad-${session}-${i}` }),
            { params: { provider: 'stripe' } },
          )
        }
        ;(findWithDecryption as jest.Mock).mockClear()
        const response71 = await POST(
          createMockRequest(JSON.stringify({ session, seq: 71 }), { 'x-test-signature': `bad-${session}-71` }),
          { params: { provider: 'stripe' } },
        )
        return {
          status: response71.status,
          limitHeader: response71.headers.get('x-ratelimit-limit'),
          dbCalled: (findWithDecryption as jest.Mock).mock.calls.length,
        }
      }

      const inventedResult = await probe71('sess_invented_repeat')
      const existingResult = await probe71('sess_existing')

      expect(inventedResult).toEqual({ status: 429, limitHeader: '10', dbCalled: 0 })
      expect(existingResult).toEqual(inventedResult)

      // Post-provider-window-reset parity: clearing only the provider bucket keeps both targets 429.
      counts.delete('payment_gateways:webhook:unverified:stripe:provider')
      const inventedAfterReset = await POST(
        createMockRequest(JSON.stringify({ session: 'sess_invented_repeat', seq: 72 }), { 'x-test-signature': 'bad-72' }),
        { params: { provider: 'stripe' } },
      )
      const existingAfterReset = await POST(
        createMockRequest(JSON.stringify({ session: 'sess_existing', seq: 72 }), { 'x-test-signature': 'bad-72' }),
        { params: { provider: 'stripe' } },
      )
      expect(inventedAfterReset.status).toBe(429)
      expect(existingAfterReset.status).toBe(429)
      expect(inventedAfterReset.headers.get('x-ratelimit-limit')).toBe(
        existingAfterReset.headers.get('x-ratelimit-limit'),
      )
    })

    test('caps concurrent in-flight verification work at trustProxyDepth=0 and releases capacity for valid callbacks', async () => {
      installStatefulRateLimiter(0)
      for (let idx = 0; idx < 8; idx += 1) {
        await markEstablishedWebhookReference('payment_gateways', buildWebhookReferenceKey('stripe', [`concurrent_${idx}`, null]))
      }
      await markEstablishedWebhookReference('payment_gateways', buildWebhookReferenceKey('stripe', ['concurrent_overflow', null]))
      await markEstablishedWebhookReference('payment_gateways', buildWebhookReferenceKey('stripe', ['sess_valid', null]))
      const resolvers: Array<() => void> = []
      const handler = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') throw new Error('bad signature')
        return acceptedEvent
      })
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint: (payload: Record<string, unknown> | null) =>
          typeof payload?.session === 'string' ? payload.session : null,
      })
      ;(findWithDecryption as jest.Mock).mockImplementation(async () => new Promise((resolve) => {
        resolvers.push(() => resolve([{
          id: 'txn_valid',
          paymentId: '11111111-1111-4111-8111-111111111111',
          providerSessionId: 'sess_valid',
          amount: '10.0000',
          currencyCode: 'USD',
          organizationId: 'org_1',
          tenantId: 'tenant_1',
        }]))
      }))

      // Launch 8 in-flight requests (the per-provider concurrency cap).
      const inflight = Array.from({ length: 8 }, (_, idx) =>
        POST(createMockRequest(JSON.stringify({ session: `concurrent_${idx}` })), { params: { provider: 'stripe' } }),
      )
      await new Promise((resolve) => setImmediate(resolve))
      expect(findWithDecryption).toHaveBeenCalledTimes(8)

      // 9th concurrent request is rejected immediately with 429 BEFORE hitting DB or verification.
      const overflow = await POST(
        createMockRequest(JSON.stringify({ session: 'concurrent_overflow' })),
        { params: { provider: 'stripe' } },
      )
      expect(overflow.status).toBe(429)
      expect(overflow.headers.get('retry-after')).toBe('1')
      expect(findWithDecryption).toHaveBeenCalledTimes(8)

      // Release all in-flight lookups and confirm a valid signed callback succeeds.
      while (resolvers.length > 0) resolvers.shift()?.()
      const inflightResponses = await Promise.all(inflight)
      expect(inflightResponses.every((res) => res.status === 401)).toBe(true)

      ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([{
        id: 'txn_valid',
        paymentId: '11111111-1111-4111-8111-111111111111',
        providerSessionId: 'sess_valid',
        amount: '10.0000',
        currencyCode: 'USD',
        organizationId: 'org_1',
        tenantId: 'tenant_1',
      }])
      const validAfterBurst = await POST(
        createMockRequest('{"session":"sess_valid"}', { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'stripe' } },
      )
      expect(validAfterBurst.status).toBe(202)
    })

    test('bounds concurrent rotating unrecognized references before DB lookup while keeping genuine established callbacks accepted (#14974)', async () => {
      installStatefulRateLimiter(0)
      await markPaymentWebhookReferencesEstablished('stripe', 'sess_genuine_a', '11111111-1111-4111-8111-111111111111')
      await markPaymentWebhookReferencesEstablished('stripe', 'sess_genuine_b', '22222222-2222-4222-8222-222222222222')
      const unrecognizedResolvers: Array<() => void> = []
      const handler = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') throw new Error('bad signature')
        return acceptedEvent
      })
      ;(getWebhookHandler as jest.Mock).mockReturnValue({
        handler,
        readSessionIdHint: (payload: Record<string, unknown> | null) =>
          typeof payload?.session === 'string' ? payload.session : null,
      })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { providerSessionId?: string }) => {
          if (where.providerSessionId === 'sess_genuine_a') {
            return [{
              id: 'txn_a',
              paymentId: '11111111-1111-4111-8111-111111111111',
              providerSessionId: 'sess_genuine_a',
              amount: '10.0000',
              currencyCode: 'USD',
              organizationId: 'org_a',
              tenantId: 'tenant_a',
            }]
          }
          if (where.providerSessionId === 'sess_genuine_b') {
            return [{
              id: 'txn_b',
              paymentId: '22222222-2222-4222-8222-222222222222',
              providerSessionId: 'sess_genuine_b',
              amount: '20.0000',
              currencyCode: 'USD',
              organizationId: 'org_b',
              tenantId: 'tenant_b',
            }]
          }
          return new Promise((resolve) => {
            unrecognizedResolvers.push(() => resolve([]))
          })
        },
      )

      // Launch 10 concurrent rotating fresh unrecognized references: at most 2 reach DB, 8 are rejected pre-DB.
      const rotating = Array.from({ length: 10 }, (_, idx) =>
        POST(createMockRequest(JSON.stringify({ session: `rotating_fresh_${idx}` })), { params: { provider: 'stripe' } }),
      )
      for (let tick = 0; tick < 20 && unrecognizedResolvers.length < 2; tick += 1) {
        await new Promise((resolve) => setImmediate(resolve))
      }
      expect(unrecognizedResolvers).toHaveLength(2)
      expect(findWithDecryption).toHaveBeenCalledTimes(2)

      // While both unrecognized slots are occupied, genuine established callbacks across tenants STILL pass immediately.
      const [genuineA, genuineB] = await Promise.all([
        POST(
          createMockRequest('{"session":"sess_genuine_a"}', { 'x-test-signature': 'valid-sig' }),
          { params: { provider: 'stripe' } },
        ),
        POST(
          createMockRequest('{"session":"sess_genuine_b"}', { 'x-test-signature': 'valid-sig' }),
          { params: { provider: 'stripe' } },
        ),
      ])
      expect(genuineA.status).toBe(202)
      expect(genuineB.status).toBe(202)

      while (unrecognizedResolvers.length > 0) unrecognizedResolvers.shift()?.()
      const rotatingResponses = await Promise.all(rotating)
      expect(rotatingResponses.filter((res) => res.status === 401)).toHaveLength(2)
      expect(rotatingResponses.filter((res) => res.status === 429)).toHaveLength(8)
    })
  })
})
