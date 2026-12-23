/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { TEST_RATE_LIMIT_HEADER } from '@open-mercato/shared/lib/ratelimit/helpers'

const mockCreateRequestContainer = jest.fn()
const mockEmitWebhooksEvent = jest.fn(async () => undefined)
const mockGetWebhookEndpointAdapter = jest.fn()
const mockIsWebhookIntegrationEnabled = jest.fn(async () => true)

const mockPersisted: Record<string, unknown>[] = []
const mockEm = {
  fork: () => mockEm,
  create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'receipt-1', ...data })),
  persist: jest.fn((entity: Record<string, unknown>) => {
    mockPersisted.push(entity)
    return mockEm
  }),
  flush: jest.fn(async () => undefined),
  findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => (
    mockPersisted.find((record) => Object.entries(where).every(([key, value]) => record[key] === value)) ?? null
  )),
  transactional: async <T>(op: (trx: typeof mockEm) => Promise<T>): Promise<T> => op(mockEm),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (manager: typeof mockEm, entity: unknown, where: Record<string, unknown>) =>
    manager.findOne(entity, where),
}))
jest.mock('../../../../events', () => ({
  emitWebhooksEvent: (...args: unknown[]) => mockEmitWebhooksEvent(...args),
}))
jest.mock('../../../../lib/adapter-registry', () => ({
  getWebhookEndpointAdapter: (...args: unknown[]) => mockGetWebhookEndpointAdapter(...args),
}))
jest.mock('../../../../lib/integration-state', () => ({
  isWebhookIntegrationEnabled: (...args: unknown[]) => mockIsWebhookIntegrationEnabled(...args),
}))

import { POST } from '../route'

describe('POST /api/webhooks/inbound/[endpointId] real RateLimiterService + DI integration', () => {
  const ORIGINAL_ENV = { ...process.env }
  let limiter: RateLimiterService | null = null

  beforeEach(() => {
    jest.clearAllMocks()
    mockPersisted.length = 0
    process.env = {
      ...ORIGINAL_ENV,
      NODE_ENV: 'test',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_STRATEGY: 'memory',
      RATE_LIMIT_TRUST_PROXY_DEPTH: '1',
    }
    delete process.env.OM_INTEGRATION_TEST
    delete process.env.OM_TEST_MODE
    delete process.env.OM_TEST_RATE_LIMIT_MODE
    delete process.env.OM_TEST_IP_RATE_LIMIT_MODE

    mockGetWebhookEndpointAdapter.mockReturnValue({
      id: 'inbound_rl_test',
      providerKey: 'inbound_rl_test',
      verifyWebhook: jest.fn(async () => ({
        eventType: 'mock.inbound.received',
        payload: { ok: true },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })),
    })
  })

  afterEach(async () => {
    if (limiter) {
      await limiter.destroy()
      limiter = null
    }
    process.env = ORIGINAL_ENV
  })

  function buildReq(ip: string, seq: number, extraHeaders: Record<string, string> = {}): Request {
    return new Request('http://localhost/api/webhooks/inbound/inbound_rl_test', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
        'webhook-id': `msg-${ip}-${seq}`,
        ...extraHeaders,
      },
      body: JSON.stringify({ seq }),
    })
  }

  it('enforces real 429 rate-limit headers via Awilix DI container and isolates separate caller IPs', async () => {
    limiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'webhooks-int-test',
      trustProxyDepth: 1,
    })
    const container = createContainer()
    container.register({
      em: asValue(mockEm),
      rateLimiterService: asValue(limiter),
    })
    mockCreateRequestContainer.mockResolvedValue(container)

    const routeContext = { params: Promise.resolve({ endpointId: 'inbound_rl_test' }) }
    for (let i = 0; i < 60; i += 1) {
      const res = await POST(buildReq('203.0.113.80', i), routeContext)
      expect(res.status).toBe(200)
    }

    const limited = await POST(buildReq('203.0.113.80', 60), routeContext)
    expect(limited.status).toBe(429)
    expect(limited.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/)
    expect(limited.headers.get('X-RateLimit-Limit')).toBe('60')
    expect(limited.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(limited.headers.get('X-RateLimit-Reset')).toMatch(/^[1-9]\d*$/)

    // Fresh IP stays allowed.
    const fresh = await POST(buildReq('203.0.113.81', 0), routeContext)
    expect(fresh.status).toBe(200)
  })

  it('fails open when rateLimiterService is missing from DI or throws during consume', async () => {
    const routeContext = { params: Promise.resolve({ endpointId: 'inbound_rl_test' }) }
    const missingContainer = createContainer()
    missingContainer.register({ em: asValue(mockEm) })
    mockCreateRequestContainer.mockResolvedValueOnce(missingContainer)

    const missingRes = await POST(buildReq('203.0.113.82', 0), routeContext)
    expect(missingRes.status).toBe(200)

    const throwingContainer = createContainer()
    throwingContainer.register({
      em: asValue(mockEm),
      rateLimiterService: asValue({
        trustProxyDepth: 1,
        consume: jest.fn(async () => {
          throw new Error('redis down')
        }),
      }),
    })
    mockCreateRequestContainer.mockResolvedValueOnce(throwingContainer)

    const throwingRes = await POST(buildReq('203.0.113.82', 1), routeContext)
    expect(throwingRes.status).toBe(200)
  })

  it('honors OM_TEST_RATE_LIMIT_MODE=enabled with OM_TEST_IP_RATE_LIMIT_MODE=opt-in', async () => {
    const routeContext = { params: Promise.resolve({ endpointId: 'inbound_rl_test' }) }
    process.env.OM_INTEGRATION_TEST = 'true'
    process.env.OM_TEST_MODE = '1'
    process.env.OM_TEST_RATE_LIMIT_MODE = 'enabled'
    process.env.OM_TEST_IP_RATE_LIMIT_MODE = 'opt-in'

    limiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'webhooks-opt-in-test',
      trustProxyDepth: 1,
    })
    const container = createContainer()
    container.register({
      em: asValue(mockEm),
      rateLimiterService: asValue(limiter),
    })
    mockCreateRequestContainer.mockResolvedValue(container)

    // Without opt-in header: bypassed even past 60 calls.
    for (let i = 0; i < 62; i += 1) {
      const res = await POST(buildReq('203.0.113.83', i), routeContext)
      expect(res.status).toBe(200)
    }

    // With opt-in header: enforced after 60 calls.
    for (let i = 0; i < 60; i += 1) {
      const res = await POST(
        buildReq('203.0.113.84', i, { [TEST_RATE_LIMIT_HEADER]: 'on' }),
        routeContext,
      )
      expect(res.status).toBe(200)
    }
    const limited = await POST(
      buildReq('203.0.113.84', 60, { [TEST_RATE_LIMIT_HEADER]: 'on' }),
      routeContext,
    )
    expect(limited.status).toBe(429)
    expect(limited.headers.get('X-RateLimit-Limit')).toBe('60')
  })
})
