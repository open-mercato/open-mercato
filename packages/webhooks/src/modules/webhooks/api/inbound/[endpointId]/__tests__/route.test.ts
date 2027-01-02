/** @jest-environment node */

import { readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { buildWebhookHeaders, verifyWebhookSignature } from '@open-mercato/shared/lib/webhooks'

const mockCreateRequestContainer = jest.fn()
const mockResolveTranslations = jest.fn()
const mockEmitWebhooksEvent = jest.fn()
const mockGetWebhookEndpointAdapter = jest.fn()
const mockIsWebhookIntegrationEnabled = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    error: (...args: unknown[]) => mockLoggerError(...args),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    info: jest.fn(),
    debug: jest.fn(),
    child: function child() { return this },
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({
    reportError: (...args: unknown[]) => mockReportError(...args),
  }),
}))

type MockRecord = Record<string, unknown>
type MockEntityManager = {
  fork: () => MockEntityManager
  create: (entity: unknown, data: MockRecord) => MockRecord
  persist: (entity: MockRecord) => MockEntityManager
  flush: () => Promise<void>
  findOne: (entity: unknown, where: MockRecord) => Promise<MockRecord | null>
  transactional: <Result>(operation: (transaction: MockEntityManager) => Promise<Result>) => Promise<Result>
}

const mockPersistedEntities: MockRecord[] = []

const mockRouteEm: MockEntityManager = {
  fork: () => mockRouteEm,
  create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'receipt-1', ...data })),
  persist: jest.fn((entity: MockRecord) => {
    if (entity.endpointId && mockPersistedEntities.some((record) => (
      record.endpointId === entity.endpointId && record.messageId === entity.messageId
      && (record.tenantId ?? null) === (entity.tenantId ?? null)
      && (record.organizationId ?? null) === (entity.organizationId ?? null)
    ))) {
      throw { code: '23505' }
    }
    mockPersistedEntities.push(entity)
    return mockRouteEm
  }),
  flush: jest.fn(async () => undefined),
  findOne: jest.fn(async (_entity: unknown, where: MockRecord) => (
    mockPersistedEntities.find((record) => Object.entries(where).every(([key, value]) => record[key] === value)) ?? null
  )),
  transactional: async (operation) => {
    const snapshot = structuredClone(mockPersistedEntities)
    try {
      const result = await operation(mockRouteEm)
      await mockRouteEm.flush()
      return result
    } catch (error) {
      mockPersistedEntities.splice(0, mockPersistedEntities.length, ...snapshot)
      throw error
    }
  },
}

const mockRootEm = {
  fork: jest.fn(() => mockRouteEm),
}

const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return mockRootEm
    throw new Error(`Unexpected dependency: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => mockResolveTranslations(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (manager: MockEntityManager, entity: unknown, where: MockRecord) => manager.findOne(entity, where),
}))

jest.mock('../../../../events', () => ({
  emitWebhooksEvent: (...args: unknown[]) => mockEmitWebhooksEvent(...args),
}))

jest.mock('../../../../lib/queue', () => ({
  enqueueInboundDispatch: jest.fn(async () => 'job-1'),
  ensureLocalInboundQueueWorkerStarted: jest.fn(async () => undefined),
}))

jest.mock('../../../../lib/adapter-registry', () => ({
  getWebhookEndpointAdapter: (...args: unknown[]) => mockGetWebhookEndpointAdapter(...args),
}))

jest.mock('../../../../lib/integration-state', () => ({
  isWebhookIntegrationEnabled: (...args: unknown[]) => mockIsWebhookIntegrationEnabled(...args),
  WEBHOOK_INTEGRATION_DISABLED_MESSAGE: 'Custom Webhooks integration is disabled',
}))

jest.mock('../../../helpers', () => ({
  json: (payload: unknown, init: ResponseInit = { status: 200 }) =>
    new Response(JSON.stringify(payload), {
      ...init,
      headers: { 'content-type': 'application/json' },
    }),
}))

import type { WebhookEndpointAdapter } from '../../../../lib/adapter-registry'
import { POST, buildInboundRateLimitKey, resetMissingRateLimiterDiagnostic, resolveInboundReceiptMessageId } from '../route'

const routeContext = { params: Promise.resolve({ endpointId: 'mock_inbound' }) }

function createRequest(body: string = '{"ok":true}', headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/webhooks/inbound/mock_inbound', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': 'msg-1',
      ...headers,
    },
    body,
  })
}

function createAdapter(
  verified: Awaited<ReturnType<WebhookEndpointAdapter['verifyWebhook']>>,
  overrides: Partial<WebhookEndpointAdapter> = {},
): WebhookEndpointAdapter {
  return {
    providerKey: 'mock_inbound',
    subscribedEvents: ['*'],
    verifyWebhook: jest.fn(async () => verified),
    processInbound: jest.fn(async () => undefined),
    ...overrides,
  }
}

function signedLegacyWebhook() {
  const body = '{"ok":true}'
  const secret = `whsec_${Buffer.from('inbound-receipt-test-secret').toString('base64')}`
  const headers = buildWebhookHeaders('msg-signed-retry', Math.floor(Date.now() / 1000), body, secret)
  const adapter = createAdapter({
    eventType: 'mock.inbound.received',
    payload: { ok: true },
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  })
  adapter.verifyWebhook = jest.fn(async (request) => {
    const verification = verifyWebhookSignature(
      request.headers['webhook-id'],
      request.headers['webhook-timestamp'],
      request.body,
      request.headers['webhook-signature'],
      [secret],
    )
    if (!verification.valid) throw new Error('[internal] Invalid test signature')
    return {
      eventType: 'mock.inbound.received',
      payload: { ok: true },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }
  })
  mockGetWebhookEndpointAdapter.mockReturnValue(adapter)
  return { adapter, request: () => createRequest(body, headers) }
}

describe('POST', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmitWebhooksEvent.mockReset()
    mockEmitWebhooksEvent.mockResolvedValue(undefined)
    mockPersistedEntities.length = 0
    mockCreateRequestContainer.mockResolvedValue(mockContainer)
    mockResolveTranslations.mockResolvedValue({
      translate: (_key: string, fallback?: string) => fallback ?? '',
    })
    mockIsWebhookIntegrationEnabled.mockResolvedValue(true)
    mockGetWebhookEndpointAdapter.mockReturnValue(createAdapter(
      {
        eventType: 'mock.inbound.received',
        payload: { ok: true },
      },
      { allowUnscopedInbound: true },
    ))
  })

  describe('inbound rate limit configuration', () => {
    const configDefaults = {
      points: 60,
      duration: 60,
      keyPrefix: 'webhooks:inbound:mock_inbound',
    }

    beforeEach(() => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        RATE_LIMIT_WEBHOOKS_INBOUND_POINTS: undefined,
        RATE_LIMIT_WEBHOOKS_INBOUND_DURATION: undefined,
        RATE_LIMIT_WEBHOOKS_INBOUND_BLOCK_DURATION: undefined,
      })
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    function mockInboundLimiter(trustProxyDepth: number) {
      const consume = jest.fn().mockResolvedValue({
        allowed: false,
        remainingPoints: 0,
        msBeforeNext: 1_500,
      })
      mockCreateRequestContainer.mockResolvedValueOnce({
        resolve: (name: string) => name === 'rateLimiterService'
          ? { consume, trustProxyDepth }
          : mockContainer.resolve(name),
      })
      return consume
    }

    it('uses the existing defaults and endpoint fallback bucket when settings are unset', async () => {
      const consume = mockInboundLimiter(0)
      const adapter = createAdapter({ eventType: 'mock.inbound.received', payload: {} })
      mockGetWebhookEndpointAdapter.mockReturnValue(adapter)
      const request = createRequest(undefined, { 'x-forwarded-for': '192.0.2.10' })

      const response = await POST(request, routeContext)

      expect(consume).toHaveBeenCalledWith('mock_inbound:global', configDefaults)
      expect(response.status).toBe(429)
      expect(response.headers.get('X-RateLimit-Limit')).toBe('60')
      expect(request.bodyUsed).toBe(false)
      expect(adapter.verifyWebhook).not.toHaveBeenCalled()
    })

    it('uses the configured points, window, and block duration with a trusted proxy', async () => {
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_POINTS = '180'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_DURATION = '90'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_BLOCK_DURATION = '30'
      const consume = mockInboundLimiter(1)

      const response = await POST(createRequest(undefined, { 'x-forwarded-for': '192.0.2.10' }), routeContext)

      expect(consume).toHaveBeenCalledWith('mock_inbound:ip:192.0.2.10', {
        ...configDefaults,
        points: 180,
        duration: 90,
        blockDuration: 30,
      })
      expect(response.status).toBe(429)
      expect(response.headers.get('X-RateLimit-Limit')).toBe('180')
      expect(response.headers.get('Retry-After')).toBe('2')
    })

    it('uses the corresponding defaults when an override is invalid', async () => {
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_POINTS = 'invalid'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_DURATION = '-1'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_BLOCK_DURATION = 'Infinity'
      const consume = mockInboundLimiter(1)

      await POST(createRequest(), routeContext)

      expect(consume).toHaveBeenCalledWith('mock_inbound:global', configDefaults)
    })

    it('honors the global switch when inbound overrides are present', async () => {
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_POINTS = '180'
      const rateLimiter = new RateLimiterService(readRateLimitConfig({ RATE_LIMIT_ENABLED: 'false' }))
      const consume = jest.spyOn(rateLimiter, 'consume')
      mockCreateRequestContainer.mockResolvedValueOnce({
        resolve: (name: string) => name === 'rateLimiterService' ? rateLimiter : mockContainer.resolve(name),
      })

      const response = await POST(createRequest(), routeContext)

      expect(consume).toHaveBeenCalledWith('mock_inbound:global', { ...configDefaults, points: 180 })
      expect(response.status).toBe(200)
    })
  })

  it('rejects stale Standard Webhooks timestamps before persisting a fresh message id', async () => {
    const staleTimestamp = String(Math.floor(Date.now() / 1000) - 10 * 60)

    const response = await POST(createRequest('{"ok":true}', {
      'webhook-id': 'fresh-message-id',
      'webhook-timestamp': staleTimestamp,
      'webhook-signature': 'v1,mock',
    }), routeContext)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Webhook timestamp is outside the allowed replay window' })
    expect(mockRouteEm.persist).not.toHaveBeenCalled()
    expect(mockRouteEm.flush).not.toHaveBeenCalled()
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalled()
  })

  it('rejects when any present Standard or Svix timestamp header is stale', async () => {
    const now = Math.floor(Date.now() / 1000)

    const response = await POST(createRequest('{"ok":true}', {
      'webhook-id': 'fresh-message-id',
      'webhook-timestamp': String(now),
      'webhook-signature': 'v1,mock',
      'svix-timestamp': String(now - 10 * 60),
    }), routeContext)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Webhook timestamp is outside the allowed replay window' })
    expect(mockRouteEm.persist).not.toHaveBeenCalled()
    expect(mockRouteEm.flush).not.toHaveBeenCalled()
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalled()
  })

  it.each(['', 'not-a-number'])('rejects malformed Standard Webhooks timestamps: %j', async (timestamp) => {
    const response = await POST(createRequest('{"ok":true}', {
      'webhook-id': 'fresh-message-id',
      'webhook-timestamp': timestamp,
      'webhook-signature': 'v1,mock',
    }), routeContext)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Webhook timestamp is outside the allowed replay window' })
    expect(mockRouteEm.persist).not.toHaveBeenCalled()
    expect(mockRouteEm.flush).not.toHaveBeenCalled()
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalled()
  })

  it('accepts fresh Standard Webhooks timestamps', async () => {
    mockGetWebhookEndpointAdapter.mockReturnValue(createAdapter(
      {
        eventType: 'mock.inbound.received',
        payload: { ok: true },
      },
      { allowUnscopedInbound: true },
    ))
    const freshTimestamp = String(Math.floor(Date.now() / 1000))

    const response = await POST(createRequest('{"ok":true}', {
      'webhook-id': 'fresh-message-id',
      'webhook-timestamp': freshTimestamp,
      'webhook-signature': 'v1,mock',
    }), routeContext)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(mockRouteEm.persist).toHaveBeenCalledTimes(1)
    expect(mockPersistedEntities[0]).toEqual(expect.objectContaining({ receivedEventPublished: true }))
    expect(mockEmitWebhooksEvent).toHaveBeenCalledTimes(1)
  })

  it('rejects an oversized declared body before adapter verification', async () => {
    const adapter = createAdapter({
      eventType: 'mock.inbound.received',
      payload: { ok: true },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    mockGetWebhookEndpointAdapter.mockReturnValue(adapter)
    const request = new Request('http://localhost/api/webhooks/inbound/mock_inbound', {
      method: 'POST',
      headers: { 'content-length': String(1024 * 1024 + 1) },
      body: '{}',
    })

    const response = await POST(request, routeContext)

    expect(response.status).toBe(413)
    expect(adapter.verifyWebhook).not.toHaveBeenCalled()
  })

  it('rejects verified inbound webhooks without tenant and organization scope before side effects', async () => {
    mockGetWebhookEndpointAdapter.mockReturnValue(createAdapter({
      eventType: 'mock.inbound.received',
      payload: { ok: true },
    }))

    const response = await POST(createRequest(), routeContext)

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({
      error: 'Custom Webhooks integration is disabled',
    })
    expect(mockIsWebhookIntegrationEnabled).not.toHaveBeenCalled()
    expect(mockRouteEm.persist).not.toHaveBeenCalled()
    expect(mockRouteEm.flush).not.toHaveBeenCalled()
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['tenant only', { tenantId: 'tenant-1' }],
    ['organization only', { organizationId: 'org-1' }],
  ] as const)('rejects verified inbound webhooks with partial scope before side effects: %s', async (_label, partialScope) => {
    mockGetWebhookEndpointAdapter.mockReturnValue(createAdapter({
      eventType: 'mock.inbound.received',
      payload: { ok: true },
      ...partialScope,
    }))

    const response = await POST(createRequest(), routeContext)

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({
      error: 'Custom Webhooks integration is disabled',
    })
    expect(mockIsWebhookIntegrationEnabled).not.toHaveBeenCalled()
    expect(mockRouteEm.persist).not.toHaveBeenCalled()
    expect(mockRouteEm.flush).not.toHaveBeenCalled()
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalled()
  })

  it('allows adapters that explicitly opt in to unscoped inbound events', async () => {
    mockGetWebhookEndpointAdapter.mockReturnValue(createAdapter(
      {
        eventType: 'mock.inbound.received',
        payload: { ok: true },
      },
      { allowUnscopedInbound: true },
    ))

    const response = await POST(createRequest(), routeContext)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(mockIsWebhookIntegrationEnabled).not.toHaveBeenCalled()
    expect(mockPersistedEntities).toEqual([
      expect.objectContaining({
        endpointId: 'mock_inbound',
        messageId: 'msg-1',
        providerKey: 'mock_inbound',
        eventType: 'mock.inbound.received',
        tenantId: null,
        organizationId: null,
      }),
    ])
    expect(mockEmitWebhooksEvent).toHaveBeenCalledWith(
      'webhooks.inbound.received',
      expect.objectContaining({
        providerKey: 'mock_inbound',
        endpointId: 'mock_inbound',
        messageId: 'msg-1',
        eventType: 'mock.inbound.received',
        tenantId: null,
        organizationId: null,
      }),
      { persistent: true, tenantId: null, organizationId: null, enqueue: { jobId: expect.stringMatching(/^webhook-receipt-.+-received_event$/), timeoutMs: expect.any(Number) } },
    )
  })

  it('rejects scoped inbound webhooks before side effects when the integration is disabled', async () => {
    mockIsWebhookIntegrationEnabled.mockResolvedValue(false)
    mockGetWebhookEndpointAdapter.mockReturnValue(createAdapter({
      eventType: 'mock.inbound.received',
      payload: { ok: true },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }))

    const response = await POST(createRequest(), routeContext)

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({
      error: 'Custom Webhooks integration is disabled',
    })
    expect(mockIsWebhookIntegrationEnabled).toHaveBeenCalledWith(mockRouteEm, {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(mockRouteEm.persist).not.toHaveBeenCalled()
    expect(mockRouteEm.flush).not.toHaveBeenCalled()
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalled()
  })

  it('persists and emits scoped inbound webhooks when the integration is enabled', async () => {
    mockGetWebhookEndpointAdapter.mockReturnValue(createAdapter({
      eventType: 'mock.inbound.received',
      payload: { ok: true },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }))

    const response = await POST(createRequest(), routeContext)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(mockIsWebhookIntegrationEnabled).toHaveBeenCalledWith(mockRouteEm, {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(mockPersistedEntities).toEqual([
      expect.objectContaining({
        endpointId: 'mock_inbound',
        messageId: 'msg-1',
        providerKey: 'mock_inbound',
        eventType: 'mock.inbound.received',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
    ])
    expect(mockEmitWebhooksEvent).toHaveBeenCalledWith(
      'webhooks.inbound.received',
      expect.objectContaining({
        providerKey: 'mock_inbound',
        endpointId: 'mock_inbound',
        messageId: 'msg-1',
        eventType: 'mock.inbound.received',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1', enqueue: { jobId: expect.stringMatching(/^webhook-receipt-.+-received_event$/), timeoutMs: expect.any(Number) } },
    )
  })

  it('retries persistent publication for the same signed legacy message after failure', async () => {
    const signed = signedLegacyWebhook()
    mockEmitWebhooksEvent.mockRejectedValueOnce(new Error('[internal] Event queue unavailable'))

    await expect(POST(signed.request(), routeContext)).rejects.toThrow('Event queue unavailable')

    expect(mockPersistedEntities).toHaveLength(1)
    const pendingReceipt = structuredClone(mockPersistedEntities[0])
    const retried = await POST(signed.request(), routeContext)

    await expect(retried.json()).resolves.toEqual({ ok: true })
    expect(pendingReceipt).toEqual(expect.objectContaining({ receivedEventPublished: false }))
    expect(mockEmitWebhooksEvent).toHaveBeenCalledTimes(2)
    expect(mockEmitWebhooksEvent.mock.calls[1]).toEqual([
    ...mockEmitWebhooksEvent.mock.calls[0].slice(0, 2),
    { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1', enqueue: { jobId: 'webhook-receipt-receipt-1-received_event', timeoutMs: expect.any(Number) } },
  ])
    expect(signed.adapter.verifyWebhook).toHaveBeenCalledTimes(2)
    expect(mockPersistedEntities).toHaveLength(1)
    expect(mockPersistedEntities[0]).toEqual(expect.objectContaining({ receivedEventPublished: true }))

    const duplicate = await POST(signed.request(), routeContext)
    await expect(duplicate.json()).resolves.toEqual({ ok: true, duplicate: true })
    expect(mockEmitWebhooksEvent).toHaveBeenCalledTimes(2)
  })

  it('keeps a historical completed legacy receipt as a successful duplicate', async () => {
    mockPersistedEntities.push({
      endpointId: 'mock_inbound',
      messageId: 'msg-1',
      providerKey: 'mock_inbound',
      eventType: 'mock.inbound.received',
      tenantId: null,
      organizationId: null,
      ingestionId: null,
      dispatchQueued: true,
      receivedEventPublished: true,
    })

    const response = await POST(createRequest(), routeContext)

    await expect(response.json()).resolves.toEqual({ ok: true, duplicate: true })
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalled()
    expect(mockRouteEm.persist).not.toHaveBeenCalled()
  })

  it('accepts the same message in another verified scope without completing its pending receipt', async () => {
    const signed = signedLegacyWebhook()
    mockPersistedEntities.push({
      endpointId: 'mock_inbound',
      messageId: 'msg-signed-retry',
      providerKey: 'mock_inbound',
      eventType: 'mock.inbound.received',
      tenantId: 'another-tenant',
      organizationId: 'another-org',
      ingestionId: null,
      dispatchQueued: true,
      receivedEventPublished: false,
    })

    const response = await POST(signed.request(), routeContext)
    await expect(response.json()).resolves.toEqual({ ok: true })

    expect(mockEmitWebhooksEvent).toHaveBeenCalledTimes(1)
    expect(mockPersistedEntities).toHaveLength(2)
    expect(mockPersistedEntities[0]).toEqual(expect.objectContaining({
      tenantId: 'another-tenant',
      receivedEventPublished: false,
    }))
    const duplicate = await POST(signed.request(), routeContext)
    await expect(duplicate.json()).resolves.toEqual({ ok: true, duplicate: true })
    expect(mockEmitWebhooksEvent).toHaveBeenCalledTimes(1)
  })
})

describe('POST rate-limit failure posture', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetMissingRateLimiterDiagnostic()
    mockEmitWebhooksEvent.mockReset()
    mockEmitWebhooksEvent.mockResolvedValue(undefined)
    mockPersistedEntities.length = 0
    mockResolveTranslations.mockResolvedValue({
      translate: (_key: string, fallback?: string) => fallback ?? '',
    })
    mockIsWebhookIntegrationEnabled.mockResolvedValue(true)
    mockGetWebhookEndpointAdapter.mockReturnValue(createAdapter(
      {
        eventType: 'mock.inbound.received',
        payload: { ok: true },
      },
      { allowUnscopedInbound: true },
    ))
  })

  it('allows the webhook through (fail-open) when the rate limiter returns degraded', async () => {
    const rateLimiterService = {
      trustProxyDepth: 0,
      consume: jest.fn(async () => ({
        allowed: true,
        degraded: true,
        remainingPoints: 60,
        consumedPoints: 0,
        msBeforeNext: 0,
      })),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return mockRootEm
        if (name === 'rateLimiterService') return rateLimiterService
        throw new Error(`Unexpected dependency: ${name}`)
      },
    })

    const response = await POST(createRequest('{"ok":true}'), routeContext)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(rateLimiterService.consume).toHaveBeenCalledTimes(1)
  })

  it('fails open and reports telemetry when the rate limiter throws unexpectedly', async () => {
    const rateLimiterError = new Error('redis down')
    const rateLimiterService = {
      trustProxyDepth: 0,
      consume: jest.fn(async () => {
        throw rateLimiterError
      }),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return mockRootEm
        if (name === 'rateLimiterService') return rateLimiterService
        throw new Error(`Unexpected dependency: ${name}`)
      },
    })

    const response = await POST(createRequest('{"ok":true}'), routeContext)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('fail-open'),
      expect.objectContaining({ endpointId: 'mock_inbound', err: rateLimiterError }),
    )
    expect(mockReportError).toHaveBeenCalledWith(
      rateLimiterError,
      expect.objectContaining({ module: 'webhooks', code: 'webhooks.inbound_rate_limit_failed' }),
    )
  })

  it('stays fail-open even when telemetry reporting throws after a limiter error', async () => {
    const rateLimiterError = new Error('redis down')
    const rateLimiterService = {
      trustProxyDepth: 0,
      consume: jest.fn(async () => {
        throw rateLimiterError
      }),
    }
    mockReportError.mockImplementationOnce(() => {
      throw new Error('telemetry down')
    })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return mockRootEm
        if (name === 'rateLimiterService') return rateLimiterService
        throw new Error(`Unexpected dependency: ${name}`)
      },
    })

    const response = await POST(createRequest('{"ok":true}'), routeContext)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('could not be reported'),
      expect.objectContaining({ endpointId: 'mock_inbound' }),
    )
  })

  it('logs the misconfiguration once per process and skips rate limiting instead of returning 503 when no limiter is registered', async () => {
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const firstResponse = await POST(createRequest('{"ok":true}', { 'webhook-id': 'msg-missing-1' }), routeContext)
    const secondResponse = await POST(createRequest('{"ok":true}', { 'webhook-id': 'msg-missing-2' }), routeContext)

    expect(firstResponse.status).toBe(200)
    await expect(firstResponse.json()).resolves.toEqual({ ok: true })
    expect(secondResponse.status).toBe(200)
    await expect(secondResponse.json()).resolves.toEqual({ ok: true })
    expect(mockLoggerError).toHaveBeenCalledTimes(1)
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.stringContaining('Rate limiter service is not registered'),
      expect.objectContaining({ endpointId: 'mock_inbound' }),
    )
  })
})

describe('buildInboundRateLimitKey', () => {
  it('uses an endpoint-global bucket when proxy headers are untrusted', () => {
    const request = new Request('http://localhost/api/webhooks/inbound/mock', {
      headers: {
        'x-forwarded-for': '203.0.113.1',
        'x-real-ip': '198.51.100.10',
      },
    })

    expect(buildInboundRateLimitKey('mock_inbound', request, 0)).toBe('mock_inbound:global')
  })

  it('uses a trusted proxy-derived IP when trust depth is configured', () => {
    const request = new Request('http://localhost/api/webhooks/inbound/mock', {
      headers: {
        'x-forwarded-for': '203.0.113.1, 198.51.100.10',
        'x-real-ip': '192.0.2.5',
      },
    })

    expect(buildInboundRateLimitKey('mock_inbound', request, 1)).toBe('mock_inbound:ip:198.51.100.10')
  })
})

describe('resolveInboundReceiptMessageId', () => {
  it('prefers explicit webhook ids when present', () => {
    expect(
      resolveInboundReceiptMessageId({
        endpointId: 'mock_inbound',
        providerKey: 'mock',
        headers: {
          'webhook-id': 'msg-123',
          'webhook-timestamp': '1700000000',
        },
        body: '{"ok":true}',
      })
    ).toBe('msg-123')
  })

  it('derives a stable fallback id from provider, endpoint, timestamp, and body', () => {
    const first = resolveInboundReceiptMessageId({
      endpointId: 'mock_inbound',
      providerKey: 'mock',
      headers: {
        'webhook-timestamp': '1700000000',
      },
      body: '{"ok":true}',
    })

    const second = resolveInboundReceiptMessageId({
      endpointId: 'mock_inbound',
      providerKey: 'mock',
      headers: {
        'webhook-timestamp': '1700000000',
      },
      body: '{"ok":true}',
    })

    expect(first).toBe(second)
    expect(first).toMatch(/^derived:1700000000:/)
  })

  it('changes when timestamp changes', () => {
    const first = resolveInboundReceiptMessageId({
      endpointId: 'mock_inbound',
      providerKey: 'mock',
      headers: {
        'webhook-timestamp': '1700000000',
      },
      body: '{"ok":true}',
    })

    const second = resolveInboundReceiptMessageId({
      endpointId: 'mock_inbound',
      providerKey: 'mock',
      headers: {
        'webhook-timestamp': '1700000001',
      },
      body: '{"ok":true}',
    })

    expect(first).not.toBe(second)
  })
})

describe('POST rate limit fail-open', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmitWebhooksEvent.mockReset()
    mockEmitWebhooksEvent.mockResolvedValue(undefined)
    mockPersistedEntities.length = 0
    mockResolveTranslations.mockResolvedValue({
      translate: (_key: string, fallback?: string) => fallback ?? '',
    })
    mockIsWebhookIntegrationEnabled.mockResolvedValue(true)
    mockGetWebhookEndpointAdapter.mockReturnValue(createAdapter({
      eventType: 'mock.inbound.received',
      payload: { ok: true },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }))
  })

  it('allows the webhook through when the rate limiter throws', async () => {
    const throwingLimiter = {
      trustProxyDepth: 1,
      consume: jest.fn().mockRejectedValue(new Error('redis down')),
    }
    mockCreateRequestContainer.mockResolvedValueOnce({
      hasRegistration: (name: string) => name === 'em' || name === 'rateLimiterService',
      resolve: (name: string) => {
        if (name === 'em') return mockRootEm
        if (name === 'rateLimiterService') return throwingLimiter
        throw new Error(`Unexpected dependency: ${name}`)
      },
    })

    const res = await POST(createRequest('{"ok":true}', { 'x-forwarded-for': '203.0.113.10' }), routeContext)
    expect(res.status).toBe(200)
    expect(throwingLimiter.consume).toHaveBeenCalledWith(
      'mock_inbound:ip:203.0.113.10',
      { points: 60, duration: 60, keyPrefix: 'webhooks:inbound:mock_inbound' },
    )
  })
})
