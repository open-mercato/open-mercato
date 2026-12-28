/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import {
  enforceIpRateLimit,
  resolveRateLimiterService,
  setRateLimiterResolver,
  TEST_RATE_LIMIT_HEADER,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { RateLimitStore } from '@open-mercato/shared/lib/ratelimit/provider'
import { clearWebhookHandlers, registerWebhookHandler } from '@open-mercato/shared/modules/payment_gateways/types'
import {
  clearShippingAdapters,
  registerShippingAdapter,
} from '@open-mercato/core/modules/shipping_carriers/lib/adapter-registry'

// Stub only unrelated sibling workspace packages that bootstrap.ts imports so we can
// execute the real bootstrap.ts, real setRateLimiterResolver wiring, real RateLimiterService,
// real Awilix DI container, and real route handlers end-to-end.
jest.mock('@open-mercato/events/index', () => jest.requireActual('../../../events/src/index'), { virtual: true })
jest.mock('@open-mercato/cache', () => ({
  createCacheService: () => ({ close: jest.fn().mockResolvedValue(undefined) }),
  runWithCacheTenant: (_tenant: string | null, run: () => unknown) => run(),
}), { virtual: true })
jest.mock('@open-mercato/search/fulltext/provider', () => ({
  prepareFulltextProvider: jest.fn(async () => null),
  prepareLegacyFulltextProvider: jest.fn(async () => null),
  registerFulltextProviderLifecycle: jest.fn(),
}), { virtual: true })
jest.mock('@open-mercato/search', () => ({
  registerSearchModule: jest.fn(),
  createSearchDeleteSubscriber: jest.fn(),
  searchDeleteMetadata: { event: 'search.delete_record', persistent: false },
}), { virtual: true })
jest.mock('@open-mercato/search/di', () => ({ registerScopedSearchModule: jest.fn() }), { virtual: true })
jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  createKmsService: jest.fn(() => ({ isHealthy: () => true })),
  writeKmsBootBanner: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/encryption/tenantDataEncryptionService', () => ({
  TenantDataEncryptionService: class {
    constructor(readonly em: unknown, readonly options: unknown) {}
  },
}))
jest.mock('@open-mercato/shared/lib/encryption/subscriber', () => ({ registerTenantEncryptionSubscriber: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({ isTenantDataEncryptionEnabled: () => false }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  getModules: () => [],
  resolveTranslations: async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? '',
    translate: (_key: string, fallback?: string) => fallback ?? '',
  }),
}))
jest.mock('@open-mercato/shared/lib/modules/registry', () => ({ getModules: () => [] }))
jest.mock('@open-mercato/shared/modules/search', () => ({ getSearchModuleConfigs: () => [] }))
jest.mock('@open-mercato/shared/lib/search/tokenKey', () => ({ assertSearchTokenKeyConfigured: jest.fn() }))
jest.mock('@open-mercato/shared/lib/search/tokenProvider', () => ({
  prepareSearchTokenProvider: jest.fn(async () => ({ id: 'open-mercato/postgres' })),
}))

const mockEmFlush = jest.fn(async () => undefined)
const mockEmPersist = jest.fn()
const mockEmFindOne = jest.fn(async () => null)
const mockCommandBusExecute = jest.fn(async () => ({ orderId: 'order-1' }))
const mockResolveAll = jest.fn(async () => [])
const mockFindOneWithDecryption = jest.fn(async () => null)
const mockFindWithDecryption = jest.fn(async () => [])
const mockCreateRequestContainer = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => null,
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))
jest.mock('@open-mercato/core/modules/sales/lib/statusHelpers', () => ({
  resolveStatusEntryIdByValue: async () => 'status-confirmed',
}))
jest.mock('@open-mercato/core/modules/directory/lib/resolvePortalOrganization', () => ({
  resolvePortalOrganization: jest.fn(async () => null),
}))
jest.mock('@open-mercato/core/modules/shipping_carriers/lib/queue', () => ({
  getShippingCarrierQueue: () => ({ enqueue: jest.fn() }),
}))
jest.mock('@open-mercato/core/modules/payment_gateways/lib/queue', () => ({
  getPaymentGatewayQueue: () => ({ enqueue: jest.fn() }),
}))
jest.mock('@open-mercato/core/modules/payment_gateways/lib/webhook-processor', () => ({
  processPaymentGatewayWebhookJob: jest.fn(),
}))

// Set small per-endpoint quotas BEFORE importing the route modules so
// `readEndpointRateLimitConfig(...)` picks them up at module initialization time.
const ORIGINAL_ENV = { ...process.env }
process.env.RATE_LIMIT_ENABLED = 'true'
process.env.RATE_LIMIT_STRATEGY = 'memory'
process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = '1'
process.env.RATE_LIMIT_DIRECTORY_TENANT_LOOKUP_POINTS = '2'
process.env.RATE_LIMIT_DIRECTORY_ORG_LOOKUP_POINTS = '2'
process.env.RATE_LIMIT_DOMAIN_RESOLVE_ALL_IP_POINTS = '2'
process.env.RATE_LIMIT_SALES_QUOTES_ACCEPT_POINTS = '2'
process.env.DOMAIN_RESOLVE_SECRET = 'integration-test-secret'
delete process.env.OM_INTEGRATION_TEST
delete process.env.OM_TEST_MODE
delete process.env.OM_TEST_RATE_LIMIT_MODE
delete process.env.OM_TEST_IP_RATE_LIMIT_MODE
delete process.env.OM_TEST_AUTH_RATE_LIMIT_MODE

// Importing real core/bootstrap executes `setRateLimiterResolver(getCachedRateLimiterService)`.
import { bootstrap, getCachedRateLimiterService } from '../bootstrap'
import { GET as tenantLookupGet } from '../modules/directory/api/get/tenants/lookup'
import { GET as orgLookupGet } from '../modules/directory/api/get/organizations/lookup'
import { GET as domainResolveAllGet } from '../modules/customer_accounts/api/domain-resolve/all'
import { POST as quoteAcceptPost } from '../modules/sales/api/quotes/accept/route'
import { POST as shippingWebhookPost } from '../modules/shipping_carriers/api/webhook/[provider]/route'
import { POST as paymentWebhookPost } from '../modules/payment_gateways/api/webhook/[provider]/route'
import { checkAuthRateLimit } from '../modules/auth/lib/rateLimitCheck'

const RL_GLOBAL_KEY = '__openMercatoRateLimiterService__'
const RL_SHUTDOWN_KEY = '__openMercatoRateLimiterShutdown__'

function createTransactionalEm() {
  const em = {
    fork: () => em,
    findOne: mockEmFindOne,
    persist: mockEmPersist,
    flush: mockEmFlush,
    transactional: async <T>(operation: (trx: unknown) => Promise<T>): Promise<T> => operation({
      persist: mockEmPersist,
      flush: mockEmFlush,
    }),
  }
  return em
}

async function resetGlobalRateLimiter(restoreBootstrapResolver = true): Promise<void> {
  const globals = globalThis as Record<string, unknown>
  const existing = globals[RL_GLOBAL_KEY] as RateLimiterService | undefined
  delete globals[RL_GLOBAL_KEY]
  delete globals[RL_SHUTDOWN_KEY]
  if (existing && typeof existing.destroy === 'function') {
    await existing.destroy().catch(() => undefined)
  }
  if (restoreBootstrapResolver) {
    setRateLimiterResolver(getCachedRateLimiterService)
  }
}

function assert429Headers(res: Response, expectedLimit: string): void {
  expect(res.status).toBe(429)
  expect(res.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/)
  expect(res.headers.get('X-RateLimit-Limit')).toBe(expectedLimit)
  expect(res.headers.get('X-RateLimit-Remaining')).toBe('0')
  expect(res.headers.get('X-RateLimit-Reset')).toMatch(/^[1-9]\d*$/)
}

describe('shared IP rate-limit bootstrap / request-scope / DI integration', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    process.env.RATE_LIMIT_ENABLED = 'true'
    process.env.RATE_LIMIT_STRATEGY = 'memory'
    process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = '1'
    process.env.DOMAIN_RESOLVE_SECRET = 'integration-test-secret'
    process.env.NODE_ENV = 'test'
    delete process.env.OM_INTEGRATION_TEST
    delete process.env.OM_TEST_MODE
    delete process.env.OM_TEST_RATE_LIMIT_MODE
    delete process.env.OM_TEST_IP_RATE_LIMIT_MODE
    delete process.env.OM_TEST_AUTH_RATE_LIMIT_MODE
    delete process.env.OM_RATE_LIMIT_PROVIDER
    delete process.env.OM_RATE_LIMIT_ADMISSION_PROVIDER
    delete process.env.CACHE_PROVIDER
    await resetGlobalRateLimiter(true)

    mockFindOneWithDecryption.mockResolvedValue(null)
    mockFindWithDecryption.mockResolvedValue([])
    mockResolveAll.mockResolvedValue([])
    mockEmFindOne.mockResolvedValue(null)

    const em = createTransactionalEm()
    mockCreateRequestContainer.mockImplementation(async () => {
      const container = createContainer()
      container.register({
        em: asValue(em),
        commandBus: asValue({ execute: mockCommandBusExecute }),
        domainMappingService: asValue({ resolveAll: mockResolveAll }),
        integrationCredentialsService: asValue({ resolve: jest.fn(async () => ({})) }),
        paymentGatewayService: asValue({}),
        integrationLogService: asValue({}),
      })
      return container
    })
  })

  afterEach(async () => {
    clearShippingAdapters()
    clearWebhookHandlers()
    await resetGlobalRateLimiter(true)
  })

  afterAll(async () => {
    await resetGlobalRateLimiter(false)
    setRateLimiterResolver(null)
    process.env = ORIGINAL_ENV
  })

  describe('real bootstrap lazy resolver wiring & 429 enforcement', () => {
    it('lazily resolves the singleton via bootstrap.ts and returns 429 with rate-limit headers for directory lookups', async () => {
      // Cold start: global singleton not yet constructed; bootstrap.ts module load wired setRateLimiterResolver.
      expect((globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]).toBeUndefined()

      const ip = '203.0.113.10'
      const req = () => new Request('http://localhost/api/directory/tenants/lookup?tenantId=not-a-uuid', {
        headers: { 'x-forwarded-for': ip },
      })

      expect((await tenantLookupGet(req())).status).toBe(400)
      expect((await tenantLookupGet(req())).status).toBe(400)
      const limited = await tenantLookupGet(req())
      assert429Headers(limited, '2')

      // Bootstrap lazy resolver populated the shared global singleton.
      expect((globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]).toBeInstanceOf(RateLimiterService)

      // Fresh IP gets an independent bucket.
      const otherIp = await tenantLookupGet(new Request('http://localhost/api/directory/tenants/lookup?tenantId=not-a-uuid', {
        headers: { 'x-forwarded-for': '203.0.113.11' },
      }))
      expect(otherIp.status).toBe(400)

      // Organization lookup also shares the real bootstrap resolver and enforces 429.
      const orgReq = (addr: string) => new Request('http://localhost/api/directory/organizations/lookup?slug=', {
        headers: { 'x-forwarded-for': addr },
      })
      expect((await orgLookupGet(orgReq('203.0.113.12'))).status).toBe(400)
      expect((await orgLookupGet(orgReq('203.0.113.12'))).status).toBe(400)
      assert429Headers(await orgLookupGet(orgReq('203.0.113.12')), '2')
      expect((await orgLookupGet(orgReq('203.0.113.13'))).status).toBe(400)
    })

    it('enforces 429 with X-Open-Mercato-Origin header on domain-resolve/all before secret comparison', async () => {
      const makeReq = (ip: string) => new Request('http://localhost/api/customer_accounts/domain-resolve/all', {
        headers: {
          'x-forwarded-for': ip,
          'x-domain-resolve-secret': 'wrong-secret',
        },
      })

      expect((await domainResolveAllGet(makeReq('203.0.113.20'))).status).toBe(403)
      expect((await domainResolveAllGet(makeReq('203.0.113.20'))).status).toBe(403)

      const limited = await domainResolveAllGet(makeReq('203.0.113.20'))
      assert429Headers(limited, '2')
      expect(limited.headers.get('X-Open-Mercato-Origin')).toBe('1')
      expect(mockResolveAll).not.toHaveBeenCalled()

      // Different IP is unaffected and reaches the secret check.
      const fresh = await domainResolveAllGet(new Request('http://localhost/api/customer_accounts/domain-resolve/all', {
        headers: {
          'x-forwarded-for': '203.0.113.21',
          'x-domain-resolve-secret': 'integration-test-secret',
        },
      }))
      expect(fresh.status).toBe(200)
      expect(fresh.headers.get('X-Open-Mercato-Origin')).toBe('1')
    })

    it('resolves rateLimiterService from real bootstrap(container) DI for webhook routes and from request scope ahead of globalThis', async () => {
      const bootstrappedContainer = createContainer()
      bootstrappedContainer.register({
        em: asValue(createTransactionalEm()),
        integrationCredentialsService: asValue({ resolve: jest.fn(async () => ({})) }),
        paymentGatewayService: asValue({}),
        integrationLogService: asValue({}),
      })
      await bootstrap(bootstrappedContainer)

      const diLimiter = bootstrappedContainer.resolve('rateLimiterService') as RateLimiterService
      expect(diLimiter).toBeInstanceOf(RateLimiterService)
      mockCreateRequestContainer.mockResolvedValue(bootstrappedContainer)

      // Prove request-scope container takes precedence over globalThis singleton.
      const scopedLimiter = new RateLimiterService({
        enabled: true,
        strategy: 'memory',
        keyPrefix: 'scoped-override',
        trustProxyDepth: 1,
      })
      const scopedContainer = createContainer()
      scopedContainer.register({ rateLimiterService: asValue(scopedLimiter) })
      try {
        const resolved = runWithRequestScopeContainer(scopedContainer as never, () => resolveRateLimiterService())
        expect(resolved).toBe(scopedLimiter)
      } finally {
        await scopedLimiter.destroy()
      }

      // Shipping carrier webhook uses real DI container limiter (60 pts/min).
      registerShippingAdapter({
        providerKey: 'test_carrier',
        verifyWebhook: jest.fn(async () => {
          throw new Error('invalid signature')
        }),
      } as never)

      const shippingReq = (ip: string) => new Request('http://localhost/api/shipping-carriers/webhook/test_carrier', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ shipmentId: 'ship-1' }),
      })
      for (let i = 0; i < 60; i += 1) {
        const res = await shippingWebhookPost(shippingReq('203.0.113.30'), { params: { provider: 'test_carrier' } })
        expect(res.status).toBe(401)
      }
      assert429Headers(
        await shippingWebhookPost(shippingReq('203.0.113.30'), { params: { provider: 'test_carrier' } }),
        '60',
      )
      expect(
        (await shippingWebhookPost(shippingReq('203.0.113.31'), { params: { provider: 'test_carrier' } })).status,
      ).toBe(401)

      // Payment gateway webhook uses real DI container limiter (60 pts/min).
      registerWebhookHandler('test_gateway', jest.fn(async () => {
        throw new Error('invalid signature')
      }))

      const paymentReq = (ip: string) => new Request('http://localhost/api/payment_gateways/webhook/test_gateway', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ id: 'evt-1' }),
      })
      for (let i = 0; i < 60; i += 1) {
        const res = await paymentWebhookPost(paymentReq('203.0.113.32'), { params: { provider: 'test_gateway' } })
        expect(res.status).toBe(401)
      }
      assert429Headers(
        await paymentWebhookPost(paymentReq('203.0.113.32'), { params: { provider: 'test_gateway' } }),
        '60',
      )
      expect(
        (await paymentWebhookPost(paymentReq('203.0.113.33'), { params: { provider: 'test_gateway' } })).status,
      ).toBe(401)
    })
  })

  describe('fail-closed quote acceptance (429 + 503 outage modes without mutating)', () => {
    const validToken = '00000000-0000-4000-8000-000000000099'
    const sentQuote = {
      id: 'quote-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      quoteNumber: 'SQ-100',
      status: 'sent',
      statusEntryId: null,
      validUntil: null,
      approvalRequirement: null,
      updatedAt: new Date(),
    }

    const acceptRequest = (ip: string, headers: Record<string, string> = {}) => new Request(
      'https://shop.example/api/sales/quotes/accept',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://shop.example',
          'x-forwarded-for': ip,
          ...headers,
        },
        body: JSON.stringify({ token: validToken }),
      },
    )

    it('returns 429 with rate-limit headers once IP bucket is exhausted without mutating the quote', async () => {
      mockFindOneWithDecryption.mockResolvedValue(null)
      expect((await quoteAcceptPost(acceptRequest('203.0.113.40'))).status).toBe(404)
      expect((await quoteAcceptPost(acceptRequest('203.0.113.40'))).status).toBe(404)

      // 3rd call carries a real sent quote — must return 429 before DB lookup or mutation.
      const quote = { ...sentQuote }
      mockFindOneWithDecryption.mockResolvedValue(quote)
      const limited = await quoteAcceptPost(acceptRequest('203.0.113.40'))
      assert429Headers(limited, '2')
      expect(quote.status).toBe('sent')
      expect(mockEmPersist).not.toHaveBeenCalled()
      expect(mockEmFlush).not.toHaveBeenCalled()
      expect(mockCommandBusExecute).not.toHaveBeenCalled()
    })

    it('skips unregistered limiter on quote accept per #5083 while enforceIpRateLimit failClosed rejects missing limiters with 503', async () => {
      await resetGlobalRateLimiter(false)
      setRateLimiterResolver(() => null)

      // Direct failClosed helper callers (e.g. checkout/cart/SCIM) reject unregistered limiters with 503.
      const helperRes = await enforceIpRateLimit(
        acceptRequest('203.0.113.41'),
        { points: 2, duration: 60, keyPrefix: 'fail-closed-missing' },
        { failClosed: true },
      )
      expect(helperRes?.status).toBe(503)
      await expect(helperRes?.json()).resolves.toMatchObject({ error: expect.any(String) })

      // Per #5083, sales/quotes/accept resolves outside the fail-closed guard and skips an absent limiter.
      const quote = { ...sentQuote }
      mockFindOneWithDecryption.mockResolvedValueOnce(quote).mockResolvedValueOnce({ orderNumber: 'SO-099' })
      const res = await quoteAcceptPost(acceptRequest('203.0.113.41'))
      expect(res.status).toBe(200)
      expect(quote.status).toBe('confirmed')
    })

    it('returns 503 without mutating when required-shared enforcement degrades during a backing-store outage', async () => {
      const failingSharedStore: RateLimitStore = {
        consume: jest.fn(async () => {
          throw new Error('redis cluster unreachable')
        }),
        get: jest.fn(async () => null),
        delete: jest.fn(async () => undefined),
        penalty: jest.fn(async () => {
          throw new Error('redis cluster unreachable')
        }),
        reward: jest.fn(async () => {
          throw new Error('redis cluster unreachable')
        }),
        block: jest.fn(async () => undefined),
        healthcheck: jest.fn(async () => ({ ok: false })),
        close: jest.fn(async () => undefined),
      }
      const sharedLimiter = new RateLimiterService(
        { enabled: true, strategy: 'memory', keyPrefix: 'shared-outage', trustProxyDepth: 1 },
        { store: failingSharedStore, placement: 'shared', providerId: 'test/shared-outage', namespace: 'test' },
      )
      expect(sharedLimiter.sharedEnabled).toBe(true)
      ;(globalThis as Record<string, unknown>)[RL_GLOBAL_KEY] = sharedLimiter

      const quote = { ...sentQuote }
      mockFindOneWithDecryption.mockResolvedValue(quote)
      try {
        const res = await quoteAcceptPost(acceptRequest('203.0.113.42'))
        expect(res.status).toBe(503)
        expect(failingSharedStore.consume).toHaveBeenCalledTimes(1)
        expect(quote.status).toBe('sent')
        expect(mockEmPersist).not.toHaveBeenCalled()
        expect(mockEmFlush).not.toHaveBeenCalled()
        expect(mockCommandBusExecute).not.toHaveBeenCalled()
      } finally {
        await sharedLimiter.destroy()
      }
    })

    it('returns 503 without mutating when the limiter resolver or consume() throws', async () => {
      await resetGlobalRateLimiter(false)
      setRateLimiterResolver(() => {
        throw new Error('provider bootstrap failure')
      })
      const quote = { ...sentQuote }
      mockFindOneWithDecryption.mockResolvedValue(quote)

      const resolverThrowRes = await quoteAcceptPost(acceptRequest('203.0.113.43'))
      expect(resolverThrowRes.status).toBe(503)
      expect(quote.status).toBe('sent')
      expect(mockEmFlush).not.toHaveBeenCalled()
      expect(mockCommandBusExecute).not.toHaveBeenCalled()

      // Throwing consume() also fails closed with 503.
      setRateLimiterResolver(() => ({
        trustProxyDepth: 1,
        sharedEnabled: false,
        consume: jest.fn(async () => {
          throw new Error('store timeout')
        }),
      } as unknown as RateLimiterService))

      const consumeThrowRes = await quoteAcceptPost(acceptRequest('203.0.113.44'))
      expect(consumeThrowRes.status).toBe(503)
      expect(quote.status).toBe('sent')
      expect(mockEmFlush).not.toHaveBeenCalled()
      expect(mockCommandBusExecute).not.toHaveBeenCalled()
    })

    it('does not return 503 when rate limiting is intentionally disabled (RATE_LIMIT_ENABLED=false or default OM_INTEGRATION_TEST)', async () => {
      await resetGlobalRateLimiter(false)
      setRateLimiterResolver(() => null)
      process.env.RATE_LIMIT_ENABLED = 'false'

      const quote = { ...sentQuote }
      mockFindOneWithDecryption.mockResolvedValueOnce(quote).mockResolvedValueOnce({ orderNumber: 'SO-100' })
      const disabledRes = await quoteAcceptPost(acceptRequest('203.0.113.45'))
      expect(disabledRes.status).toBe(200)
      expect(quote.status).toBe('confirmed')

      // Default integration mode (OM_INTEGRATION_TEST=true, OM_TEST_RATE_LIMIT_MODE unset) also disables rate limiting without 503.
      process.env.RATE_LIMIT_ENABLED = 'true'
      process.env.OM_INTEGRATION_TEST = 'true'
      process.env.OM_TEST_MODE = '1'
      delete process.env.OM_TEST_RATE_LIMIT_MODE

      const quote2 = { ...sentQuote }
      mockFindOneWithDecryption.mockResolvedValueOnce(quote2).mockResolvedValueOnce({ orderNumber: 'SO-101' })
      const integrationDisabledRes = await quoteAcceptPost(acceptRequest('203.0.113.46'))
      expect(integrationDisabledRes.status).toBe(200)
      expect(quote2.status).toBe('confirmed')
    })
  })

  describe('fail-open consumers continue through outages (missing and throwing limiters)', () => {
    it('allows directory lookups, domain-resolve/all, and provider webhooks to proceed when the limiter is missing or throws', async () => {
      registerShippingAdapter({
        providerKey: 'outage_carrier',
        verifyWebhook: jest.fn(async () => {
          throw new Error('invalid signature')
        }),
      } as never)
      registerWebhookHandler('outage_gateway', jest.fn(async () => {
        throw new Error('invalid signature')
      }))

      const throwingLimiter = {
        trustProxyDepth: 1,
        sharedEnabled: false,
        consume: jest.fn(async () => {
          throw new Error('redis outage')
        }),
      }

      for (const mode of ['missing', 'throwing'] as const) {
        await resetGlobalRateLimiter(false)
        setRateLimiterResolver(() => (mode === 'missing' ? null : (throwingLimiter as unknown as RateLimiterService)))

        const container = createContainer()
        container.register({
          em: asValue(createTransactionalEm()),
          domainMappingService: asValue({ resolveAll: mockResolveAll }),
          integrationCredentialsService: asValue({ resolve: jest.fn(async () => ({})) }),
          paymentGatewayService: asValue({}),
          integrationLogService: asValue({}),
          ...(mode === 'throwing' ? { rateLimiterService: asValue(throwingLimiter) } : {}),
        })
        mockCreateRequestContainer.mockResolvedValue(container)

        const tenantRes = await tenantLookupGet(new Request('http://localhost/api/directory/tenants/lookup?tenantId=not-a-uuid', {
          headers: { 'x-forwarded-for': '203.0.113.50' },
        }))
        expect(tenantRes.status).toBe(400)

        const orgRes = await orgLookupGet(new Request('http://localhost/api/directory/organizations/lookup?slug=', {
          headers: { 'x-forwarded-for': '203.0.113.50' },
        }))
        expect(orgRes.status).toBe(400)

        const domainRes = await domainResolveAllGet(new Request('http://localhost/api/customer_accounts/domain-resolve/all', {
          headers: {
            'x-forwarded-for': '203.0.113.50',
            'x-domain-resolve-secret': 'wrong-secret',
          },
        }))
        expect(domainRes.status).toBe(403)
        expect(domainRes.headers.get('X-Open-Mercato-Origin')).toBe('1')

        const shippingRes = await shippingWebhookPost(
          new Request('http://localhost/api/shipping-carriers/webhook/outage_carrier', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.50' },
            body: JSON.stringify({ shipmentId: 'ship-outage' }),
          }),
          { params: { provider: 'outage_carrier' } },
        )
        expect(shippingRes.status).toBe(401)

        const paymentRes = await paymentWebhookPost(
          new Request('http://localhost/api/payment_gateways/webhook/outage_gateway', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.50' },
            body: JSON.stringify({ id: 'evt-outage' }),
          }),
          { params: { provider: 'outage_gateway' } },
        )
        expect(paymentRes.status).toBe(401)
      }
    })
  })

  describe('test-mode enabled and opt-in isolation (no silent bypass in fixtures)', () => {
    it('keeps non-auth IP consumers enforced under OM_TEST_RATE_LIMIT_MODE=enabled + OM_TEST_AUTH_RATE_LIMIT_MODE=opt-in while auth stays opt-in', async () => {
      process.env.OM_INTEGRATION_TEST = 'true'
      process.env.OM_TEST_MODE = '1'
      process.env.OM_TEST_RATE_LIMIT_MODE = 'enabled'
      process.env.OM_TEST_AUTH_RATE_LIMIT_MODE = 'opt-in'
      delete process.env.OM_TEST_IP_RATE_LIMIT_MODE
      await resetGlobalRateLimiter(true)

      // Non-auth IP consumer stays enforced even WITHOUT x-om-test-rate-limit: on.
      const lookupReq = () => new Request('http://localhost/api/directory/tenants/lookup?tenantId=not-a-uuid', {
        headers: { 'x-forwarded-for': '203.0.113.60' },
      })
      expect((await tenantLookupGet(lookupReq())).status).toBe(400)
      expect((await tenantLookupGet(lookupReq())).status).toBe(400)
      assert429Headers(await tenantLookupGet(lookupReq()), '2')

      // Fail-closed quote consumer also stays enforced without the test header.
      const quoteReq = () => new Request('https://shop.example/api/sales/quotes/accept', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://shop.example',
          'x-forwarded-for': '203.0.113.61',
        },
        body: JSON.stringify({ token: '00000000-0000-4000-8000-000000000077' }),
      })
      expect((await quoteAcceptPost(quoteReq())).status).toBe(404)
      expect((await quoteAcceptPost(quoteReq())).status).toBe(404)
      assert429Headers(await quoteAcceptPost(quoteReq()), '2')

      // Auth consumer bypasses without x-om-test-rate-limit: on, and enforces WITH it.
      const authIpConfig = { points: 2, duration: 60, keyPrefix: 'test-auth-opt-in' }
      const makeAuthReq = (withHeader: boolean) => new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'x-forwarded-for': '203.0.113.62',
          ...(withHeader ? { [TEST_RATE_LIMIT_HEADER]: 'on' } : {}),
        },
      })
      for (let i = 0; i < 4; i += 1) {
        const bypassed = await checkAuthRateLimit({ req: makeAuthReq(false), ipConfig: authIpConfig })
        expect(bypassed.error).toBeNull()
      }
      expect((await checkAuthRateLimit({ req: makeAuthReq(true), ipConfig: authIpConfig })).error).toBeNull()
      expect((await checkAuthRateLimit({ req: makeAuthReq(true), ipConfig: authIpConfig })).error).toBeNull()
      const authLimited = await checkAuthRateLimit({ req: makeAuthReq(true), ipConfig: authIpConfig })
      expect(authLimited.error).not.toBeNull()
      assert429Headers(authLimited.error!, '2')
    })

    it('honors OM_TEST_IP_RATE_LIMIT_MODE=opt-in in non-production and never bypasses in production', async () => {
      process.env.OM_INTEGRATION_TEST = 'true'
      process.env.OM_TEST_MODE = '1'
      process.env.OM_TEST_RATE_LIMIT_MODE = 'enabled'
      process.env.OM_TEST_IP_RATE_LIMIT_MODE = 'opt-in'
      await resetGlobalRateLimiter(true)

      const makeLookup = (ip: string, withHeader: boolean) => new Request(
        'http://localhost/api/directory/tenants/lookup?tenantId=not-a-uuid',
        {
          headers: {
            'x-forwarded-for': ip,
            ...(withHeader ? { [TEST_RATE_LIMIT_HEADER]: 'on' } : {}),
          },
        },
      )

      // Without header under opt-in: bypassed.
      for (let i = 0; i < 4; i += 1) {
        expect((await tenantLookupGet(makeLookup('203.0.113.70', false))).status).toBe(400)
      }
      // With header under opt-in: enforced.
      expect((await tenantLookupGet(makeLookup('203.0.113.70', true))).status).toBe(400)
      expect((await tenantLookupGet(makeLookup('203.0.113.70', true))).status).toBe(400)
      assert429Headers(await tenantLookupGet(makeLookup('203.0.113.70', true)), '2')

      // Under NODE_ENV=production: NEVER bypasses even with all test-mode env vars set.
      process.env.NODE_ENV = 'production'
      await resetGlobalRateLimiter(true)
      const prodConfig = { points: 1, duration: 60, keyPrefix: 'prod-no-bypass' }
      const prodReq = () => new Request('http://localhost/api/directory/tenants/lookup', {
        headers: { 'x-forwarded-for': '203.0.113.71' },
      })
      expect(await enforceIpRateLimit(prodReq(), prodConfig)).toBeNull()
      const prodLimited = await enforceIpRateLimit(prodReq(), prodConfig)
      expect(prodLimited).not.toBeNull()
      assert429Headers(prodLimited!, '1')
    })
  })
})
