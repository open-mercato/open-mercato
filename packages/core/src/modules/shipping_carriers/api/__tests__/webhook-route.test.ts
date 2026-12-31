/** @jest-environment node */
import { createHmac } from 'node:crypto'
import { POST } from '@open-mercato/core/modules/shipping_carriers/api/webhook/[provider]/route'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { getShippingAdapter } from '@open-mercato/core/modules/shipping_carriers/lib/adapter-registry'
import { getShippingCarrierQueue } from '@open-mercato/core/modules/shipping_carriers/lib/queue'
import {
  createCredentialsService,
  CredentialsEncryptionUnavailableError,
} from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  buildWebhookReferenceKey,
  markEstablishedWebhookReference,
  resetUntrustedAdmissionState,
} from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import { markShippingWebhookReferenceEstablished } from '@open-mercato/core/modules/shipping_carriers/lib/webhook-reference'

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
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/shipping_carriers/lib/adapter-registry', () => ({
  getShippingAdapter: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(() => null),
}))

jest.mock('@open-mercato/core/modules/shipping_carriers/lib/queue', () => ({
  getShippingCarrierQueue: jest.fn(),
}))

function createMockRequest(body: string, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/api/shipping_carriers/webhook/shippo', {
    method: 'POST',
    headers,
    body,
  })
}

describe('shipping carrier webhook route security', () => {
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
      if (token === 'integrationCredentialsService') return mockCredentialsService
      throw new Error(`Unexpected token: ${token}`)
    })
    ;(getShippingCarrierQueue as jest.Mock).mockReturnValue(mockQueue)
  })

  test('rate limits unauthenticated provider webhooks before parsing the body', async () => {
    const request = createMockRequest('{"shipmentId":"ship_1"}', { 'x-forwarded-for': '203.0.113.10' })
    const getReaderSpy = jest.spyOn(request.body!, 'getReader')
    ;(getShippingAdapter as jest.Mock).mockReturnValue({
      verifyWebhook: jest.fn(),
    })
    mockRateLimiterService.consume.mockResolvedValueOnce({
      allowed: false,
      remainingPoints: 0,
      msBeforeNext: 30_000,
      consumedPoints: 61,
    })

    const response = await POST(request, { params: { provider: 'shippo' } })

    expect(response.status).toBe(429)
    expect(mockRateLimiterService.consume).toHaveBeenCalledWith('shippo:203.0.113.10', {
      points: 60,
      duration: 60,
      keyPrefix: 'shipping_carriers:webhook',
    })
    expect(getReaderSpy).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  test('fails open when the rate limiter throws during carrier webhook ingestion', async () => {
    const request = createMockRequest('{"shipmentId":"ship_1"}', { 'x-forwarded-for': '203.0.113.10' })
    ;(getShippingAdapter as jest.Mock).mockReturnValue({
      verifyWebhook: jest.fn(),
    })
    mockRateLimiterService.consume.mockRejectedValueOnce(new Error('redis down'))
    ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([])

    const response = await POST(request, { params: { provider: 'shippo' } })

    expect(response.status).toBe(401)
    expect(findWithDecryption).toHaveBeenCalled()
  })

  test('rejects an oversized declared body before adapter verification', async () => {
    const verifyWebhook = jest.fn()
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
    const request = createMockRequest('{}', {
      'content-length': String(1024 * 1024 + 1),
    })

    const response = await POST(request, { params: { provider: 'shippo' } })

    expect(response.status).toBe(413)
    expect(verifyWebhook).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  test('does not reflect verifier exception details to unauthenticated callers', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    ;(getShippingAdapter as jest.Mock).mockReturnValue({
      verifyWebhook: jest.fn().mockRejectedValue(new Error('carrier verifier internals')),
    })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([{
      id: 'shipment_1',
      organizationId: 'org_1',
      tenantId: 'tenant_1',
    }])

    const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })
    const body = await response.json()

    expect(response.status).toBe(401)
    expect(body).toEqual({ error: 'Webhook verification failed' })
    expect(JSON.stringify(body)).not.toContain('carrier verifier internals')
    expect(mockQueue.enqueue).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })
  test('enqueues the job payload the webhook worker reads, without an extra envelope', async () => {
    const event = {
      eventType: 'shipment.delivered',
      eventId: 'evt_1',
      idempotencyKey: 'evt_1',
      data: { shipmentId: 'ship_1', status: 'delivered' },
      timestamp: new Date('2026-01-01T00:00:00Z'),
    }
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook: jest.fn().mockResolvedValue(event) })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([{
      id: 'shipment_1',
      organizationId: 'org_1',
      tenantId: 'tenant_1',
    }])

    const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

    expect(response.status).toBe(202)
    expect(mockQueue.enqueue).toHaveBeenCalledTimes(1)
    expect(mockQueue.enqueue).toHaveBeenCalledWith({
      providerKey: 'shippo',
      event,
      shipmentId: 'shipment_1',
      scope: { organizationId: 'org_1', tenantId: 'tenant_1' },
    })
  })

  test('locates the shipment through the adapter extractor when the carrier nests its shipment id', async () => {
    const event = { eventType: 'delivered', eventId: 'e1', idempotencyKey: 'e1', data: {}, timestamp: new Date() }
    const verifyWebhook = jest.fn().mockResolvedValue(event)
    const extractWebhookShipmentId = jest.fn().mockReturnValue('709709700')
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook, extractWebhookShipmentId })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([{
      id: 'shipment_1',
      organizationId: 'org_1',
      tenantId: 'tenant_1',
    }])
    const rawBody = JSON.stringify({ event: 'shipment_status_changed', payload: { shipment_id: 709709700, status: 'delivered' } })

    const response = await POST(createMockRequest(rawBody), { params: { provider: 'inpost' } })

    expect(response.status).toBe(202)
    expect(extractWebhookShipmentId).toHaveBeenCalledWith(JSON.parse(rawBody))
    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ providerKey: 'inpost', carrierShipmentId: '709709700' }),
      expect.anything(),
    )
    expect(mockQueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      providerKey: 'inpost',
      shipmentId: 'shipment_1',
      scope: { organizationId: 'org_1', tenantId: 'tenant_1' },
    }))
  })

  test('falls back to the generic shipmentId lookup when the adapter extractor finds nothing', async () => {
    const verifyWebhook = jest.fn().mockRejectedValue(new Error('bad signature'))
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook, extractWebhookShipmentId: () => null })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])

    const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

    expect(response.status).toBe(401)
    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ carrierShipmentId: 'ship_1' }),
      expect.anything(),
    )
  })

  test.each([
    ['org_2', 'tenant_1'],
    ['org_2', 'tenant_2'],
    ['org_1', 'tenant_1'],
  ])('rejects multiple verified shipments, including scope %s / %s', async (organizationId, tenantId) => {
    const event = { eventType: 'delivered', eventId: 'e1', idempotencyKey: 'e1', data: {}, timestamp: new Date() }
    const rawBody = '{"shipmentId":"ship_1"}'
    const signature = createHmac('sha256', 'shared-test-secret').update(rawBody).digest('hex')
    const verifyWebhook = jest.fn(async (input: {
      rawBody: string; headers: Record<string, string>; credentials: { webhookSecret: string }
    }) => {
      const expected = createHmac('sha256', input.credentials.webhookSecret).update(input.rawBody).digest('hex')
      if (input.headers['x-signature'] !== expected) throw new Error('[internal] Invalid test signature')
      return event
    })
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
    mockCredentialsService.resolve.mockResolvedValue({ webhookSecret: 'shared-test-secret' })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      { id: 'shipment_1', organizationId: 'org_1', tenantId: 'tenant_1' },
      { id: 'shipment_2', organizationId, tenantId },
    ])

    const response = await POST(createMockRequest(rawBody, { 'x-signature': signature }), { params: { provider: 'shippo' } })

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Webhook verification failed' })
    expect(verifyWebhook).toHaveBeenCalledTimes(2)
    expect(mockCredentialsService.resolve).toHaveBeenNthCalledWith(2, 'carrier_shippo', { organizationId, tenantId })
    expect(mockQueue.enqueue).not.toHaveBeenCalled()
  })

  test.each([true, false])('enqueues only the unique verified match, with matching candidate first: %s', async (matchingFirst) => {
    const event = { eventType: 'delivered', eventId: 'e1', idempotencyKey: 'e1', data: {}, timestamp: new Date() }
    const verifyWebhook = jest.fn(async ({ credentials }: { credentials: Record<string, unknown> }) => {
      if (credentials.webhookSecret !== 'matching-test-secret') throw new Error('[internal] Invalid test signature')
      return event
    })
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
    mockCredentialsService.resolve.mockImplementation(async (_key: string, scope: { tenantId: string }) => ({
      webhookSecret: scope.tenantId === 'tenant_1' ? 'matching-test-secret' : 'different-test-secret',
    }))
    const candidates = [
      { id: 'shipment_1', organizationId: 'org_1', tenantId: 'tenant_1' },
      { id: 'shipment_2', organizationId: 'org_2', tenantId: 'tenant_2' },
    ]
    ;(findWithDecryption as jest.Mock).mockResolvedValue(matchingFirst ? candidates : [...candidates].reverse())

    const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

    expect(response.status).toBe(202)
    expect(verifyWebhook).toHaveBeenCalledTimes(2)
    expect(mockQueue.enqueue).toHaveBeenCalledTimes(1)
    expect(mockQueue.enqueue).toHaveBeenCalledWith({
      providerKey: 'shippo', event, shipmentId: 'shipment_1',
      scope: { organizationId: 'org_1', tenantId: 'tenant_1' },
    })
  })

  test('rejects a truncated candidate search instead of assuming a unique match', async () => {
    const verifyWebhook = jest.fn().mockResolvedValue({ eventId: 'e1' })
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
    ;(findWithDecryption as jest.Mock).mockResolvedValue(Array.from({ length: 11 }, (_, index) => ({
      id: `shipment_${index}`, organizationId: `org_${index}`, tenantId: `tenant_${index}`,
    })))

    const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

    expect(response.status).toBe(401)
    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(), expect.anything(),
      { providerKey: 'shippo', carrierShipmentId: 'ship_1', deletedAt: null },
      { limit: 11, orderBy: { createdAt: 'desc' } },
    )
    expect(verifyWebhook).not.toHaveBeenCalled()
    expect(mockQueue.enqueue).not.toHaveBeenCalled()
  })

  test('fails closed when credentials for a later candidate cannot be resolved', async () => {
    const verifyWebhook = jest.fn().mockResolvedValue({ eventId: 'e1' })
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
    mockCredentialsService.resolve.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('[internal] Credential lookup failed'))
    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      { id: 'shipment_1', organizationId: 'org_1', tenantId: 'tenant_1' },
      { id: 'shipment_2', organizationId: 'org_2', tenantId: 'tenant_2' },
    ])

    const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

    expect(response.status).toBe(401)
    expect(mockQueue.enqueue).not.toHaveBeenCalled()
  })

  test.each([
    ['undecryptable', new CredentialsEncryptionUnavailableError('tenant_1', 'undecryptable')],
    ['no-dek', new CredentialsEncryptionUnavailableError('tenant_1', 'no-dek')],
    ['no-dek', new EncryptionUnavailableError()],
  ] as const)(
    'skips a candidate whose credentials no key opens (%s), reports its tenant and verifies the others (D17)',
    async (reason, error) => {
      const reportError = jest.fn()
      ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError })
      const event = { eventType: 'delivered', eventId: 'e1', idempotencyKey: 'e1', data: {}, timestamp: new Date() }
      const verifyWebhook = jest.fn().mockResolvedValue(event)
      ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
      mockCredentialsService.resolve.mockImplementation(async (_key: string, scope: { tenantId: string }) => {
        if (scope.tenantId === 'tenant_1') throw error
        return { webhookSecret: 'tenant-2-secret' }
      })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([
        { id: 'shipment_1', organizationId: 'org_1', tenantId: 'tenant_1' },
        { id: 'shipment_2', organizationId: 'org_2', tenantId: 'tenant_2' },
      ])

      const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

      expect(response.status).toBe(202)
      expect(verifyWebhook).toHaveBeenCalledTimes(1)
      expect(mockQueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
        shipmentId: 'shipment_2',
        scope: { organizationId: 'org_2', tenantId: 'tenant_2' },
      }))
      expect(reportError).toHaveBeenCalledWith(
        error,
        expect.objectContaining({
          code: 'shipping_carriers.webhook_credentials_unavailable',
          attributes: expect.objectContaining({ tenantId: 'tenant_1', reason }),
        }),
      )
    },
  )

  it.each([
    new CredentialsEncryptionUnavailableError('tenant_1', 'no-dek'),
    new EncryptionUnavailableError(),
  ])('answers 503 with Retry-After when nothing verifies after a key outage ($name)', async (error) => {
    const verifyWebhook = jest.fn()
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
    mockCredentialsService.resolve.mockRejectedValue(error)
    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      { id: 'shipment_1', organizationId: 'org_1', tenantId: 'tenant_1' },
    ])

    const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(verifyWebhook).not.toHaveBeenCalled()
    expect(mockQueue.enqueue).not.toHaveBeenCalled()
  })

  it('answers 503 with Retry-After when the credentials row itself cannot be decrypted during a key outage (QA F3)', async () => {
    const verifyWebhook = jest.fn()
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
    const credentialsService = createCredentialsService({} as never)
    mockResolve.mockImplementation((token: string) => {
      if (token === 'rateLimiterService') return mockRateLimiterService
      if (token === 'em') return {}
      if (token === 'integrationCredentialsService') return credentialsService
      throw new Error(`Unexpected token: ${token}`)
    })
    ;(findOneWithDecryption as jest.Mock).mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 5 }))
    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      { id: 'shipment_1', organizationId: 'org_1', tenantId: 'tenant_1' },
    ])

    const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(findOneWithDecryption).toHaveBeenCalled()
    expect(verifyWebhook).not.toHaveBeenCalled()
    expect(mockQueue.enqueue).not.toHaveBeenCalled()
  })

  it('keeps answering 401 when the only candidate has credentials no key opens', async () => {
    const verifyWebhook = jest.fn()
    ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
    mockCredentialsService.resolve.mockRejectedValue(new CredentialsEncryptionUnavailableError('tenant_1', 'undecryptable'))
    ;(findWithDecryption as jest.Mock).mockResolvedValue([
      { id: 'shipment_1', organizationId: 'org_1', tenantId: 'tenant_1' },
    ])

    const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

    expect(response.status).toBe(401)
    expect(mockQueue.enqueue).not.toHaveBeenCalled()
  })

  describe('rate-limit isolation when no trusted client IP exists (#13897)', () => {
    const acceptedEvent = {
      eventType: 'shipment.delivered',
      eventId: 'evt_1',
      idempotencyKey: 'evt_1',
      data: { shipmentId: 'ship_valid', status: 'delivered' },
      timestamp: new Date('2026-01-01T00:00:00Z'),
    }
    let warnSpy: jest.SpyInstance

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
      warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    })

    afterEach(() => {
      mockRateLimiterService.trustProxyDepth = 1
      warnSpy.mockRestore()
    })

    test('accepts a valid webhook at trustProxyDepth=0 after 60+ unsigned requests and isolates other carriers', async () => {
      const counts = installStatefulRateLimiter(0)
      const verifyWebhook = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') {
          throw new Error('bad signature')
        }
        return acceptedEvent
      })
      ;(getShippingAdapter as jest.Mock).mockImplementation((provider: string) => {
        if (provider === 'shippo' || provider === 'inpost') {
          return { verifyWebhook }
        }
        return undefined
      })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { carrierShipmentId?: string }) => {
          if (where.carrierShipmentId === 'ship_valid') {
            return [{ id: 'shipment_valid', organizationId: 'org_1', tenantId: 'tenant_1' }]
          }
          return []
        },
      )

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await POST(
          createMockRequest('{"shipmentId":"ship_valid"}', {
            'x-forwarded-for': `198.51.100.${(attempt % 200) + 1}`,
          }),
          { params: { provider: 'shippo' } },
        )
        expect(res.status).toBe(401)
      }

      ;(findWithDecryption as jest.Mock).mockClear()
      mockCredentialsService.resolve.mockClear()
      verifyWebhook.mockClear()
      const throttledUnsigned = await POST(
        createMockRequest('{"shipmentId":"ship_valid"}'),
        { params: { provider: 'shippo' } },
      )
      expect(throttledUnsigned.status).toBe(429)
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(verifyWebhook).not.toHaveBeenCalled()

      const otherCarrier = await POST(
        createMockRequest('{"shipmentId":"ship_missing"}'),
        { params: { provider: 'inpost' } },
      )
      expect(otherCarrier.status).toBe(401)

      const validRes = await POST(
        createMockRequest('{"shipmentId":"ship_valid"}', { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'shippo' } },
      )
      expect(validRes.status).toBe(202)
      expect(mockQueue.enqueue).toHaveBeenCalledTimes(1)
      expect(counts.has('shipping_carriers:webhook:shippo:unknown')).toBe(false)
    })

    test('isolates verified shipment buckets across tenants at trustProxyDepth=0', async () => {
      installStatefulRateLimiter(0)
      ;(getShippingAdapter as jest.Mock).mockReturnValue({
        verifyWebhook: jest.fn().mockResolvedValue(acceptedEvent),
      })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { carrierShipmentId?: string }) => {
          if (where.carrierShipmentId === 'ship_a') {
            return [{ id: 'shipment_a', organizationId: 'org_a', tenantId: 'tenant_a' }]
          }
          if (where.carrierShipmentId === 'ship_b') {
            return [{ id: 'shipment_b', organizationId: 'org_b', tenantId: 'tenant_b' }]
          }
          return []
        },
      )

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await POST(createMockRequest('{"shipmentId":"ship_a"}'), { params: { provider: 'shippo' } })
        expect(res.status).toBe(202)
      }

      const throttledA = await POST(createMockRequest('{"shipmentId":"ship_a"}'), { params: { provider: 'shippo' } })
      expect(throttledA.status).toBe(429)
      expect(mockQueue.enqueue).toHaveBeenCalledTimes(60)

      const tenantB = await POST(createMockRequest('{"shipmentId":"ship_b"}'), { params: { provider: 'shippo' } })
      expect(tenantB.status).toBe(202)
      expect(mockQueue.enqueue).toHaveBeenCalledTimes(61)
    })

    test('still enforces pre-body IP rate limiting when trustProxyDepth=1 and client IP is present', async () => {
      installStatefulRateLimiter(1)
      ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook: jest.fn() })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([])

      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await POST(
          createMockRequest('{"shipmentId":"ship_1"}', { 'x-forwarded-for': '203.0.113.10' }),
          { params: { provider: 'shippo' } },
        )
        expect(res.status).toBe(401)
      }

      ;(findWithDecryption as jest.Mock).mockClear()
      const limited = await POST(
        createMockRequest('{"shipmentId":"ship_1"}', { 'x-forwarded-for': '203.0.113.10' }),
        { params: { provider: 'shippo' } },
      )
      expect(limited.status).toBe(429)
      expect(findWithDecryption).not.toHaveBeenCalled()

      const otherIp = await POST(
        createMockRequest('{"shipmentId":"ship_1"}', { 'x-forwarded-for': '203.0.113.11' }),
        { params: { provider: 'shippo' } },
      )
      expect(otherIp.status).toBe(401)
    })

    test('does not charge the unverified bucket during a 503 key outage at trustProxyDepth=0', async () => {
      const counts = installStatefulRateLimiter(0)
      ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook: jest.fn() })
      mockCredentialsService.resolve.mockRejectedValue(new CredentialsEncryptionUnavailableError('tenant_1', 'no-dek'))
      ;(findWithDecryption as jest.Mock).mockResolvedValue([
        { id: 'shipment_1', organizationId: 'org_1', tenantId: 'tenant_1' },
      ])

      const response = await POST(createMockRequest('{"shipmentId":"ship_1"}'), { params: { provider: 'shippo' } })

      expect(response.status).toBe(503)
      expect(counts.size).toBe(0)
    })

    test('bounds pre-verification DB and credential work under distinct invalid floods while keeping genuine carrier callbacks admitted (#14974)', async () => {
      const counts = installStatefulRateLimiter(0)
      await markShippingWebhookReferenceEstablished('shippo', 'ship_valid')
      await markShippingWebhookReferenceEstablished('shippo', 'ship_flooded')
      const verifyWebhook = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') throw new Error('bad signature')
        return acceptedEvent
      })
      ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { carrierShipmentId?: string }) => {
          if (where.carrierShipmentId === 'ship_valid') {
            return [{ id: 'shipment_valid', organizationId: 'org_1', tenantId: 'tenant_1' }]
          }
          if (where.carrierShipmentId === 'ship_flooded') {
            return [{ id: 'shipment_flooded', organizationId: 'org_2', tenantId: 'tenant_2' }]
          }
          return []
        },
      )

      // 1. Exhaust provider unverified bucket with 60 distinct unknown shipment IDs.
      for (let i = 0; i < 60; i += 1) {
        const res = await POST(createMockRequest(JSON.stringify({ shipmentId: `unknown_${i}` })), { params: { provider: 'shippo' } })
        expect(res.status).toBe(401)
      }

      // 2. Replayed unknown probe is rejected BEFORE DB lookup.
      ;(findWithDecryption as jest.Mock).mockClear()
      mockCredentialsService.resolve.mockClear()
      verifyWebhook.mockClear()
      const replayedUnknown = await POST(
        createMockRequest(JSON.stringify({ shipmentId: 'unknown_0' }), { 'x-forwarded-for': '203.0.113.99' }),
        { params: { provider: 'shippo' } },
      )
      expect(replayedUnknown.status).toBe(429)
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(verifyWebhook).not.toHaveBeenCalled()

      // 3. Steady flow of 20 novel unknown shipment IDs bounds aggregate DB lookups to at most 10
      //    per 10s window, rejects the rest pre-DB, performs zero credential/verification work,
      //    creates zero per-reference keys, and NEVER starves genuine established carrier callbacks.
      ;(findWithDecryption as jest.Mock).mockClear()
      for (let i = 0; i < 20; i += 1) {
        const res = await POST(
          createMockRequest(JSON.stringify({ shipmentId: `novel_unknown_${i}` })),
          { params: { provider: 'shippo' } },
        )
        expect(res.status).toBe(429)
      }
      expect(findWithDecryption).toHaveBeenCalledTimes(10)
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(verifyWebhook).not.toHaveBeenCalled()
      expect(Array.from(counts.keys()).some((key) => key.includes(':ref:'))).toBe(false)

      ;(findWithDecryption as jest.Mock).mockClear()
      for (let i = 0; i < 10; i += 1) {
        const noise = await POST(
          createMockRequest(JSON.stringify({ shipmentId: `steady_noise_${i}` })),
          { params: { provider: 'shippo' } },
        )
        expect(noise.status).toBe(429)
        const genuine = await POST(
          createMockRequest(JSON.stringify({ shipmentId: 'ship_valid', seq: i }), { 'x-test-signature': 'valid-sig' }),
          { params: { provider: 'shippo' } },
        )
        expect(genuine.status).toBe(202)
      }
      expect(findWithDecryption).toHaveBeenCalledTimes(10)

      // No 401-vs-429 or rate-limit-header existence oracle: both initial and replayed
      // bad-signature probes on an established existing shipment return the exact same 429 status
      // and rate-limit headers as an unrecognized non-existing shipment once provider admission is
      // drained.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const unrecognizedBadSig = await POST(
          createMockRequest(JSON.stringify({ shipmentId: 'ship_unknown_oracle_probe', probe: 'bad' }), { 'x-test-signature': 'wrong' }),
          { params: { provider: 'shippo' } },
        )
        const existingBadSig = await POST(
          createMockRequest(JSON.stringify({ shipmentId: 'ship_valid', probe: 'bad' }), { 'x-test-signature': 'wrong' }),
          { params: { provider: 'shippo' } },
        )
        expect(existingBadSig.status).toBe(429)
        expect(existingBadSig.status).toBe(unrecognizedBadSig.status)
        expect(existingBadSig.headers.get('x-ratelimit-limit')).toBe(unrecognizedBadSig.headers.get('x-ratelimit-limit'))
        expect(existingBadSig.headers.get('x-ratelimit-remaining')).toBe(unrecognizedBadSig.headers.get('x-ratelimit-remaining'))
        expect(existingBadSig.headers.get('retry-after')).toBe(unrecognizedBadSig.headers.get('retry-after'))
        expect(existingBadSig.headers.get('x-ratelimit-reset')).toBe(unrecognizedBadSig.headers.get('x-ratelimit-reset'))
      }

      // 4. Flooding a known shipment (ship_flooded) bounds further ship_flooded probes BEFORE DB
      //    lookup, credentials, or verification while keeping ship_valid completely isolated.
      for (let i = 0; i < 60; i += 1) {
        const res = await POST(
          createMockRequest(JSON.stringify({ shipmentId: 'ship_flooded', bad: i }), { 'x-test-signature': `bad-${i}` }),
          { params: { provider: 'shippo' } },
        )
        expect(res.status).toBe(429)
      }
      for (let i = 0; i < 10; i += 1) {
        const res = await POST(
          createMockRequest(JSON.stringify({ shipmentId: 'ship_flooded', novel: i }), { 'x-test-signature': `novel-${i}` }),
          { params: { provider: 'shippo' } },
        )
        expect(res.status).toBe(429)
      }

      ;(findWithDecryption as jest.Mock).mockClear()
      mockCredentialsService.resolve.mockClear()
      verifyWebhook.mockClear()
      for (let i = 0; i < 5; i += 1) {
        const blocked = await POST(
          createMockRequest(JSON.stringify({ shipmentId: 'ship_flooded', after: i }), { 'x-test-signature': `after-${i}` }),
          { params: { provider: 'shippo' } },
        )
        expect(blocked.status).toBe(429)
      }
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(mockCredentialsService.resolve).not.toHaveBeenCalled()
      expect(verifyWebhook).not.toHaveBeenCalled()

      const validOtherTenant = await POST(
        createMockRequest(JSON.stringify({ shipmentId: 'ship_valid', afterFlood: true }), { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'shippo' } },
      )
      expect(validOtherTenant.status).toBe(202)
    })

    test('isolates missing-shipmentId floods from genuine carrier callbacks (#14974)', async () => {
      installStatefulRateLimiter(0)
      ;(getShippingAdapter as jest.Mock).mockReturnValue({
        verifyWebhook: jest.fn(async (input: { headers: Record<string, string> }) => {
          if (input.headers['x-test-signature'] !== 'valid-sig') throw new Error('bad signature')
          return acceptedEvent
        }),
      })
      ;(findWithDecryption as jest.Mock).mockResolvedValue([
        { id: 'shipment_valid', organizationId: 'org_1', tenantId: 'tenant_1' },
      ])

      for (let i = 0; i < 65; i += 1) {
        const res = await POST(createMockRequest(JSON.stringify({ noise: i })), { params: { provider: 'shippo' } })
        expect(res.status).toBe(i < 60 ? 401 : 429)
      }

      const validRes = await POST(
        createMockRequest('{"shipmentId":"ship_valid"}', { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'shippo' } },
      )
      expect(validRes.status).toBe(202)
    })

    test('bounds repeated invented shipments pre-DB symmetrically with existing shipments and keeps 503 key outages unaffected (#14974)', async () => {
      installStatefulRateLimiter(0)
      await markShippingWebhookReferenceEstablished('shippo', 'ship_key_outage')
      const verifyWebhook = jest.fn().mockRejectedValue(new Error('bad signature'))
      ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { carrierShipmentId?: string }) => {
          if (where.carrierShipmentId === 'ship_existing') {
            return [{ id: 'shipment_existing', organizationId: 'org_1', tenantId: 'tenant_1' }]
          }
          if (where.carrierShipmentId === 'ship_key_outage') {
            return [{ id: 'shipment_outage', organizationId: 'org_2', tenantId: 'tenant_2' }]
          }
          return []
        },
      )

      const probe71 = async (shipmentId: string) => {
        for (let i = 0; i < 70; i += 1) {
          await POST(
            createMockRequest(JSON.stringify({ shipmentId, seq: i }), { 'x-test-signature': `bad-${shipmentId}-${i}` }),
            { params: { provider: 'shippo' } },
          )
        }
        ;(findWithDecryption as jest.Mock).mockClear()
        const response71 = await POST(
          createMockRequest(JSON.stringify({ shipmentId, seq: 71 }), { 'x-test-signature': `bad-${shipmentId}-71` }),
          { params: { provider: 'shippo' } },
        )
        return {
          status: response71.status,
          limitHeader: response71.headers.get('x-ratelimit-limit'),
          dbCalled: (findWithDecryption as jest.Mock).mock.calls.length,
        }
      }

      const inventedResult = await probe71('ship_invented_repeat')
      const existingResult = await probe71('ship_existing')

      expect(inventedResult).toEqual({ status: 429, limitHeader: '10', dbCalled: 0 })
      expect(existingResult).toEqual(inventedResult)

      // A 503 key outage on another shipment while providerUnverifiedScope is exhausted stays 503.
      mockCredentialsService.resolve.mockRejectedValueOnce(new CredentialsEncryptionUnavailableError('tenant_2', 'no-dek'))
      const outageRes = await POST(
        createMockRequest('{"shipmentId":"ship_key_outage"}'),
        { params: { provider: 'shippo' } },
      )
      expect(outageRes.status).toBe(503)
      expect(outageRes.headers.get('retry-after')).toBe('30')
    })

    test('caps concurrent in-flight carrier verification work at trustProxyDepth=0', async () => {
      installStatefulRateLimiter(0)
      for (let idx = 0; idx < 8; idx += 1) {
        await markEstablishedWebhookReference('shipping_carriers', buildWebhookReferenceKey('shippo', [`concurrent_${idx}`]))
      }
      await markEstablishedWebhookReference('shipping_carriers', buildWebhookReferenceKey('shippo', ['concurrent_overflow']))
      await markEstablishedWebhookReference('shipping_carriers', buildWebhookReferenceKey('shippo', ['ship_valid']))
      const resolvers: Array<() => void> = []
      const verifyWebhook = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') throw new Error('bad signature')
        return acceptedEvent
      })
      ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
      ;(findWithDecryption as jest.Mock).mockImplementation(async () => new Promise((resolve) => {
        resolvers.push(() => resolve([]))
      }))

      const inflight = Array.from({ length: 8 }, (_, idx) =>
        POST(createMockRequest(JSON.stringify({ shipmentId: `concurrent_${idx}` })), { params: { provider: 'shippo' } }),
      )
      await new Promise((resolve) => setImmediate(resolve))
      expect(findWithDecryption).toHaveBeenCalledTimes(8)

      const overflow = await POST(
        createMockRequest(JSON.stringify({ shipmentId: 'concurrent_overflow' })),
        { params: { provider: 'shippo' } },
      )
      expect(overflow.status).toBe(429)
      expect(overflow.headers.get('retry-after')).toBe('1')
      expect(findWithDecryption).toHaveBeenCalledTimes(8)

      while (resolvers.length > 0) resolvers.shift()?.()
      const responses = await Promise.all(inflight)
      expect(responses.every((res) => res.status === 401)).toBe(true)

      ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([
        { id: 'shipment_valid', organizationId: 'org_1', tenantId: 'tenant_1' },
      ])
      const validAfterBurst = await POST(
        createMockRequest('{"shipmentId":"ship_valid"}', { 'x-test-signature': 'valid-sig' }),
        { params: { provider: 'shippo' } },
      )
      expect(validAfterBurst.status).toBe(202)
    })

    test('bounds concurrent rotating unrecognized shipment references before DB lookup while keeping genuine established callbacks accepted (#14974)', async () => {
      installStatefulRateLimiter(0)
      await markShippingWebhookReferenceEstablished('shippo', 'ship_genuine_a')
      await markShippingWebhookReferenceEstablished('shippo', 'ship_genuine_b')
      const unrecognizedResolvers: Array<() => void> = []
      const verifyWebhook = jest.fn(async (input: { headers: Record<string, string> }) => {
        if (input.headers['x-test-signature'] !== 'valid-sig') throw new Error('bad signature')
        return acceptedEvent
      })
      ;(getShippingAdapter as jest.Mock).mockReturnValue({ verifyWebhook })
      ;(findWithDecryption as jest.Mock).mockImplementation(
        async (_em: unknown, _entity: unknown, where: { carrierShipmentId?: string }) => {
          if (where.carrierShipmentId === 'ship_genuine_a') {
            return [{ id: 'shipment_a', carrierShipmentId: 'ship_genuine_a', organizationId: 'org_a', tenantId: 'tenant_a' }]
          }
          if (where.carrierShipmentId === 'ship_genuine_b') {
            return [{ id: 'shipment_b', carrierShipmentId: 'ship_genuine_b', organizationId: 'org_b', tenantId: 'tenant_b' }]
          }
          return new Promise((resolve) => {
            unrecognizedResolvers.push(() => resolve([]))
          })
        },
      )

      const rotating = Array.from({ length: 10 }, (_, idx) =>
        POST(createMockRequest(JSON.stringify({ shipmentId: `rotating_fresh_${idx}` })), { params: { provider: 'shippo' } }),
      )
      for (let tick = 0; tick < 20 && unrecognizedResolvers.length < 2; tick += 1) {
        await new Promise((resolve) => setImmediate(resolve))
      }
      expect(unrecognizedResolvers).toHaveLength(2)
      expect(findWithDecryption).toHaveBeenCalledTimes(2)

      const [genuineA, genuineB] = await Promise.all([
        POST(
          createMockRequest('{"shipmentId":"ship_genuine_a"}', { 'x-test-signature': 'valid-sig' }),
          { params: { provider: 'shippo' } },
        ),
        POST(
          createMockRequest('{"shipmentId":"ship_genuine_b"}', { 'x-test-signature': 'valid-sig' }),
          { params: { provider: 'shippo' } },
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
