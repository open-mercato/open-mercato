import fs from 'node:fs'
import path from 'node:path'
import { RateLimiterRes } from '@open-mercato/rate-limit-provider-memory'
import { runInOwnedRequestScope } from '../../di/request-scope'
import {
  registerLoggerExtension,
  resetLoggerExtension,
  type LoggerExtensionRecord,
} from '../../logger'
import {
  hasTelemetryRateLimitObserver,
  recordTelemetryRateLimitEvent,
  registerTelemetryMetricObserver,
  registerTelemetryRateLimitObserver,
  registerTelemetryRuntime,
  resetTelemetryObserversForTests,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
  type TelemetryRateLimitEvent,
  type TelemetryRuntime,
} from '../../telemetry/runtime'
import {
  readRateLimitTrustProxyDepth,
} from '../config'
import {
  evaluateRateLimitAdmissionGuard,
  type RateLimitAdmissionProvider,
} from '../admission'
import {
  checkRateLimit,
  enforceIpRateLimit,
  RATE_LIMIT_FALLBACK_KEY,
  rateLimitUnavailableResponse,
} from '../helpers'
import type { RateLimitStore } from '../provider'
import { RateLimiterService } from '../service'
import {
  getRateLimitRequestTelemetryContext,
  markRateLimitRequestObserved,
  markRateLimitUnavailableObserved,
  setRateLimitRequestTelemetryContext,
} from '../telemetryContext'

function createStubRuntime(overrides: Partial<TelemetryRuntime> = {}): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: jest.fn(),
    reportError: jest.fn(),
    shutdown: async () => {},
    ...overrides,
  }
}

function createMemoryService(overrides: Partial<{ trustProxyDepth: number; enabled: boolean }> = {}): RateLimiterService {
  return new RateLimiterService({
    enabled: overrides.enabled ?? true,
    strategy: 'memory',
    keyPrefix: 'rl-test',
    trustProxyDepth: overrides.trustProxyDepth ?? 1,
  })
}

describe('OSS rate-limit telemetry observer seam', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env = { ...originalEnv, RATE_LIMIT_ENABLED: 'true' }
    delete process.env.OM_INTEGRATION_TEST
    delete process.env.OM_TEST_MODE
    resetTelemetryObserversForTests()
    resetTelemetryRuntime()
  })

  afterEach(() => {
    resetLoggerExtension()
    resetTelemetryObserversForTests()
    resetTelemetryRuntime()
    process.env = originalEnv
    jest.restoreAllMocks()
  })

  describe('browser-safe runtime seam and isolation', () => {
    it('keeps packages/shared/src/lib/telemetry/runtime.ts free of node:* imports', () => {
      const runtimePath = path.join(__dirname, '../../telemetry/runtime.ts')
      const source = fs.readFileSync(runtimePath, 'utf8')
      expect(source).not.toMatch(/from\s+['"]node:/)
      expect(source).not.toMatch(/require\(['"]node:/)
    })

    it('short-circuits cleanly when no observer or metric consumer is registered', () => {
      expect(hasTelemetryRateLimitObserver()).toBe(false)
      expect(recordTelemetryRateLimitEvent({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'login',
        route: '/auth/login',
        method: 'POST',
      })).toBe(false)
    })

    it('supports single-slot registration, reference-checked disposer, and resetTelemetryObserversForTests', () => {
      const firstEvents: TelemetryRateLimitEvent[] = []
      const secondEvents: TelemetryRateLimitEvent[] = []
      const disposeFirst = registerTelemetryRateLimitObserver((event) => firstEvents.push(event))
      expect(hasTelemetryRateLimitObserver()).toBe(true)

      const disposeSecond = registerTelemetryRateLimitObserver((event) => secondEvents.push(event))
      // Disposing an overwritten observer must not remove the active replacement.
      disposeFirst()
      expect(hasTelemetryRateLimitObserver()).toBe(true)

      recordTelemetryRateLimitEvent({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'login',
        route: '/auth/login',
        method: 'POST',
      })
      expect(firstEvents).toHaveLength(0)
      expect(secondEvents).toHaveLength(1)

      disposeSecond()
      expect(hasTelemetryRateLimitObserver()).toBe(false)

      registerTelemetryRateLimitObserver((event) => firstEvents.push(event))
      expect(hasTelemetryRateLimitObserver()).toBe(true)
      resetTelemetryObserversForTests()
      expect(hasTelemetryRateLimitObserver()).toBe(false)
    })

    it('emits strictly closed-enum om.ratelimit.overruns{outcome, source} counter with zero PII/tenant labels', () => {
      const metrics: TelemetryMetricPoint[] = []
      const events: TelemetryRateLimitEvent[] = []
      const recordMetric = jest.fn((point: TelemetryMetricPoint) => metrics.push(point))
      registerTelemetryRuntime(createStubRuntime({ recordMetric }))
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const emitted = recordTelemetryRateLimitEvent({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'login-ip',
        providerId: 'redis',
        route: '/auth/login',
        method: 'POST',
        moduleId: 'auth',
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        clientKindHint: 'ip',
        clientKey: '203.0.113.42',
        retryAfterSec: 60,
      })

      expect(emitted).toBe(true)
      expect(events).toHaveLength(1)
      expect(metrics).toEqual([
        {
          kind: 'counter',
          name: 'om.ratelimit.overruns',
          unit: '{overrun}',
          value: 1,
          labels: {
            outcome: 'limited_429',
            source: 'store',
          },
        },
      ])
      expect(Object.keys(metrics[0].labels ?? {}).sort()).toEqual(['outcome', 'source'])
    })

    it('isolates a throwing OTel recordMetric sink so checkRateLimit still returns 429 and observer still fires without reportError', async () => {
      const reportError = jest.fn()
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRuntime(createStubRuntime({
        recordMetric: () => {
          throw new Error('otel sink exploded')
        },
        reportError,
      }))
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const service = createMemoryService()
      const config = { points: 1, duration: 60, keyPrefix: 'login' }
      expect(await checkRateLimit(service, config, '203.0.113.10', 'Too many')).toBeNull()

      const limited = await checkRateLimit(service, config, '203.0.113.10', 'Too many')
      expect(limited?.status).toBe(429)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'login',
        providerId: 'memory',
        clientKey: '203.0.113.10',
      })
      expect(reportError).not.toHaveBeenCalled()
    })

    it('isolates throwing sync and rejecting async observers without breaking 429 responses or calling reportError', async () => {
      const reportError = jest.fn()
      const metrics: TelemetryMetricPoint[] = []
      const unhandledRejections: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandledRejections.push(reason)
      process.on('unhandledRejection', onUnhandled)

      try {
        registerTelemetryRuntime(createStubRuntime({
          recordMetric: (point) => metrics.push(point),
          reportError,
        }))
        const service = createMemoryService()
        const config = { points: 1, duration: 60, keyPrefix: 'sync-throw' }
        await checkRateLimit(service, config, '203.0.113.11', 'Too many')

        registerTelemetryRateLimitObserver(() => {
          throw new Error('sync observer failure')
        })
        const resSync = await checkRateLimit(service, config, '203.0.113.11', 'Too many')
        expect(resSync?.status).toBe(429)
        expect(metrics).toHaveLength(1)
        expect(reportError).not.toHaveBeenCalled()

        registerTelemetryRateLimitObserver(async () => {
          throw new Error('async observer failure')
        })
        const resAsync = await checkRateLimit(service, config, '203.0.113.11', 'Too many')
        expect(resAsync?.status).toBe(429)
        await new Promise((resolve) => setImmediate(resolve))
        expect(unhandledRejections).toEqual([])
        expect(metrics).toHaveLength(2)
        expect(reportError).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })

    it('emits only bounded fixed warnings without raw error or event data when observers throw or reject', async () => {
      const logRecords: LoggerExtensionRecord[] = []
      registerLoggerExtension({
        emit(record) {
          logRecords.push(record)
        },
      })

      const sensitiveClientKey = '203.0.113.249'
      const sensitiveApiKey = 'api_key:omk_deadbeef'
      const sensitiveRoute = '/internal/secret-tenant-route'

      registerTelemetryRateLimitObserver((event) => {
        throw new Error(`sync boom leaking ${event.clientKey} on ${event.route}`)
      })
      recordTelemetryRateLimitEvent({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'login-ip',
        route: sensitiveRoute,
        method: 'POST',
        clientKey: sensitiveClientKey,
        clientKindHint: 'ip',
      })

      registerTelemetryRateLimitObserver(async (event) => {
        throw new Error(`async boom leaking ${event.clientKey} on ${event.route}`)
      })
      recordTelemetryRateLimitEvent({
        outcome: 'fail_closed_503',
        source: 'admission',
        policyKey: 'api.write',
        route: sensitiveRoute,
        method: 'POST',
        clientKey: sensitiveApiKey,
        clientKindHint: 'api_key',
      })

      await new Promise((resolve) => setImmediate(resolve))

      const warnRecords = logRecords.filter((record) => record.level === 'warn')
      const throwRecord = warnRecords.find((record) => record.message === 'Telemetry rate-limit observer threw')
      const rejectRecord = warnRecords.find((record) => record.message === 'Telemetry rate-limit observer rejected')

      expect(throwRecord).toBeDefined()
      expect(rejectRecord).toBeDefined()
      expect(throwRecord?.fields).toEqual({ component: 'telemetry', outcome: 'limited_429', source: 'store' })
      expect(rejectRecord?.fields).toEqual({ component: 'telemetry', outcome: 'fail_closed_503', source: 'admission' })

      const serialized = JSON.stringify(warnRecords)
      expect(serialized).not.toContain(sensitiveClientKey)
      expect(serialized).not.toContain(sensitiveApiKey)
      expect(serialized).not.toContain(sensitiveRoute)
      expect(serialized).not.toContain('sync boom')
      expect(serialized).not.toContain('async boom')
      expect(serialized).not.toContain('"err"')
    })
  })

  describe('helpers.ts emitters and unscoped 503 deduplication', () => {
    it('emits exactly one fail_closed_503 for unscoped checkRateLimit and marks observed inside request scope', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const degradedService = {
        strategyLabel: 'redis',
        trustProxyDepth: 1,
        sharedEnabled: false,
        consume: jest.fn(async () => ({
          allowed: true,
          remainingPoints: 5,
          msBeforeNext: 0,
          consumedPoints: 0,
          degraded: true,
        })),
      } as unknown as RateLimiterService

      // Outside runInOwnedRequestScope: private buildRateLimitUnavailableResponse prevents double-emission
      const unscopedRes = await checkRateLimit(
        degradedService,
        { points: 5, duration: 60, keyPrefix: 'checkout' },
        '203.0.113.12',
        'Too many',
        { failClosed: true },
      )
      expect(unscopedRes?.status).toBe(503)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_closed_503',
        source: 'store',
        policyKey: 'checkout',
        providerId: 'redis',
        route: '<unscoped>',
        method: 'UNKNOWN',
        clientKey: '203.0.113.12',
      })

      // Fail-open degraded emits fail_open_degraded and does NOT mark rateLimitObserved
      events.length = 0
      await runInOwnedRequestScope(async () => {
        setRateLimitRequestTelemetryContext({
          method: 'POST',
          route: '/orders',
          moduleId: 'sales',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          skipApm: false,
          rateLimitObserved: false,
        })
        const openRes = await checkRateLimit(
          degradedService,
          { points: 5, duration: 60 },
          '203.0.113.12',
          'Too many',
          { failClosed: false },
        )
        expect(openRes).toBeNull()
        expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(false)
      })
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_open_degraded',
        source: 'store',
        policyKey: 'default',
        route: '/orders',
        method: 'POST',
        moduleId: 'sales',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
    })

    it('emits exactly one fail_closed_503 for missing or throwing limiter in enforceIpRateLimit (both unscoped and scoped)', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const req = new Request('http://localhost/api/auth/reset', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.7' },
      })

      const missingRes = await enforceIpRateLimit(
        req,
        { points: 5, duration: 60, keyPrefix: 'reset-ip' },
        { rateLimiterService: null, failClosed: true },
      )
      expect(missingRes?.status).toBe(503)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_closed_503',
        source: 'store',
        policyKey: 'reset-ip',
        reason: 'missing_rate_limiter',
      })

      events.length = 0
      const throwingService = {
        strategyLabel: 'provider:acme/edge',
        trustProxyDepth: 1,
        sharedEnabled: true,
        consume: jest.fn(async () => {
          throw new Error('socket closed')
        }),
      } as unknown as RateLimiterService

      const errorRes = await enforceIpRateLimit(
        req,
        { points: 5, duration: 60, keyPrefix: 'reset-ip' },
        { rateLimiterService: throwingService, failClosed: true },
      )
      expect(errorRes?.status).toBe(503)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_closed_503',
        source: 'store',
        policyKey: 'reset-ip',
        providerId: 'provider:acme/edge',
        clientKey: '198.51.100.7',
        clientKindHint: 'ip',
        reason: 'rate_limiter_error',
      })
    })

    it('preserves canonical clientIp and clientKindHint=ip when enforceIpRateLimit uses prefixed keys', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const service = createMemoryService({ trustProxyDepth: 1 })
      const req = new Request('http://localhost/api/webhooks/inbound', {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.88' },
      })
      const config = { points: 1, duration: 60, keyPrefix: 'webhook-ip' }
      expect(await enforceIpRateLimit(req, config, { rateLimiterService: service, keyPrefix: 'ep-1:ip' })).toBeNull()

      const limited = await enforceIpRateLimit(req, config, { rateLimiterService: service, keyPrefix: 'ep-1:ip' })
      expect(limited?.status).toBe(429)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'webhook-ip',
        clientKey: '203.0.113.88',
        clientKindHint: 'ip',
      })
    })

    it('deduplicates rateLimitUnavailableResponse inside request scope and honors skipApm', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      await runInOwnedRequestScope(async () => {
        setRateLimitRequestTelemetryContext({
          method: 'POST',
          route: '/sales/quotes/accept',
          moduleId: 'sales',
          tenantId: 'tenant-9',
          skipApm: false,
          rateLimitObserved: false,
        })
        const first = rateLimitUnavailableResponse('Unavailable')
        expect(first.status).toBe(503)
        expect(getRateLimitRequestTelemetryContext()?.rateLimitUnavailableObserved).toBe(true)
        expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(false)

        // Second call in same scope is deduplicated
        const second = rateLimitUnavailableResponse('Unavailable again')
        expect(second.status).toBe(503)
      })
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_closed_503',
        source: 'store',
        policyKey: 'rate_limit_unavailable',
        route: '/sales/quotes/accept',
        method: 'POST',
        moduleId: 'sales',
        tenantId: 'tenant-9',
      })

      // skipApm suppresses emission
      events.length = 0
      await runInOwnedRequestScope(async () => {
        setRateLimitRequestTelemetryContext({
          method: 'GET',
          route: '/apm/health',
          moduleId: 'apm',
          skipApm: true,
          rateLimitObserved: false,
        })
        rateLimitUnavailableResponse('Unavailable')
      })
      expect(events).toHaveLength(0)
    })

    it('tracks fail_closed_503 deduplication separately from limited_429 observation', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const degradedService = {
        strategyLabel: 'redis',
        trustProxyDepth: 1,
        sharedEnabled: false,
        consume: jest.fn(async () => ({
          allowed: true,
          remainingPoints: 5,
          msBeforeNext: 0,
          consumedPoints: 0,
          degraded: true,
        })),
      } as unknown as RateLimiterService

      await runInOwnedRequestScope(async () => {
        setRateLimitRequestTelemetryContext({
          method: 'POST',
          route: '/sales/orders',
          moduleId: 'sales',
          skipApm: false,
          rateLimitObserved: false,
          rateLimitUnavailableObserved: false,
        })

        const unavailableRes = await checkRateLimit(
          degradedService,
          { points: 5, duration: 60, keyPrefix: 'orders-create' },
          '203.0.113.15',
          'Too many',
          { failClosed: true },
        )
        expect(unavailableRes?.status).toBe(503)
        expect(getRateLimitRequestTelemetryContext()?.rateLimitUnavailableObserved).toBe(true)
        expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(false)

        // A follow-up rateLimitUnavailableResponse is deduplicated, while rateLimitObserved remains false.
        rateLimitUnavailableResponse('Unavailable')
        expect(events).toHaveLength(1)
        expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(false)

        markRateLimitUnavailableObserved()
        expect(getRateLimitRequestTelemetryContext()?.rateLimitUnavailableObserved).toBe(true)
        expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(false)
      })
    })

    it('reads trustProxyDepth from environment without initializing a rate-limiter service', () => {
      expect(readRateLimitTrustProxyDepth({})).toBe(0)
      expect(readRateLimitTrustProxyDepth({ RATE_LIMIT_TRUST_PROXY_DEPTH: '2' })).toBe(2)
      expect(readRateLimitTrustProxyDepth({ RATE_LIMIT_TRUST_PROXY_DEPTH: '-1' })).toBe(0)
      expect(readRateLimitTrustProxyDepth({ RATE_LIMIT_TRUST_PROXY_DEPTH: 'invalid' })).toBe(0)
    })
  })

  describe('RateLimiterService strategyLabel and fail_open_degraded fallbacks', () => {
    it('formats strategyLabel without double-prefixing provider:custom', () => {
      const mem = createMemoryService()
      expect(mem.strategyLabel).toBe('memory')

      const redis = new RateLimiterService({ enabled: true, strategy: 'redis', keyPrefix: 'rl' })
      expect(redis.strategyLabel).toBe('redis')

      const stubStore: RateLimitStore = {
        consume: jest.fn(),
        get: jest.fn(),
        delete: jest.fn(),
        penalty: jest.fn(),
        reward: jest.fn(),
        block: jest.fn(),
        healthcheck: jest.fn(async () => ({ ok: true })),
        close: jest.fn(async () => undefined),
      }
      const defaultExternal = new RateLimiterService(
        { enabled: true, strategy: 'memory', keyPrefix: 'rl' },
        { store: stubStore },
      )
      expect(defaultExternal.strategyLabel).toBe('provider:custom')

      const namedExternal = new RateLimiterService(
        { enabled: true, strategy: 'memory', keyPrefix: 'rl' },
        { store: stubStore, providerId: 'open-mercato/aws-elasticache' },
      )
      expect(namedExternal.strategyLabel).toBe('provider:open-mercato/aws-elasticache')
    })

    it('emits fail_open_degraded once on externalStore fallback to local insurance without double-counting', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const failingStore: RateLimitStore = {
        consume: jest.fn(async () => {
          throw new Error('elasticache timeout')
        }),
        get: jest.fn(async () => null),
        delete: jest.fn(async () => undefined),
        penalty: jest.fn(),
        reward: jest.fn(),
        block: jest.fn(),
        healthcheck: jest.fn(async () => ({ ok: false })),
        close: jest.fn(async () => undefined),
      }
      const service = new RateLimiterService(
        { enabled: true, strategy: 'memory', keyPrefix: 'rl' },
        { store: failingStore, providerId: 'open-mercato/aws-elasticache' },
      )

      const config = { points: 1, duration: 60, keyPrefix: 'api-public' }
      await runInOwnedRequestScope(async () => {
        setRateLimitRequestTelemetryContext({
          method: 'GET',
          route: '/catalog/products',
          moduleId: 'catalog',
          skipApm: false,
          rateLimitObserved: false,
        })
        const res = await checkRateLimit(service, config, '203.0.113.55', 'Too many')
        expect(res).toBeNull()
        // fail_open_degraded must NOT set rateLimitObserved
        expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(false)
      })

      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_open_degraded',
        source: 'store',
        policyKey: 'api-public',
        providerId: 'provider:open-mercato/aws-elasticache',
        route: '/catalog/products',
        method: 'GET',
        moduleId: 'catalog',
        clientKey: '203.0.113.55',
        reason: 'external_store_fallback',
      })
    })

    it('emits fail_open_degraded when built-in redis insuranceLimiter handles fallback (allow and 429)', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const service = new RateLimiterService({
        enabled: true,
        strategy: 'redis',
        redisUrl: 'redis://127.0.0.1:6379',
        keyPrefix: 'rl',
      })
      // Inject a failing redis client so RateLimiterRedis delegates to its real monkey-patched insuranceLimiter
      const fakeRedisClient = {
        disconnect: jest.fn(),
        eval: jest.fn((...args: unknown[]) => {
          const cb = args[args.length - 1]
          if (typeof cb === 'function') cb(new Error('redis down'))
          return Promise.reject(new Error('redis down'))
        }),
        defineCommand: jest.fn(),
        rlflxIncr: jest.fn((...args: unknown[]) => {
          const cb = args[args.length - 1]
          if (typeof cb === 'function') cb(new Error('redis down'))
          return Promise.reject(new Error('redis down'))
        }),
      }
      ;(service as unknown as { redisClient: unknown }).redisClient = fakeRedisClient

      const config = { points: 1, duration: 60, keyPrefix: 'redis-fallback' }
      const first = await checkRateLimit(service, config, '203.0.113.99', 'Too many')
      expect(first).toBeNull()
      expect(events).toEqual([
        expect.objectContaining({
          outcome: 'fail_open_degraded',
          source: 'store',
          policyKey: 'redis-fallback',
          providerId: 'redis',
          clientKey: '203.0.113.99',
          reason: 'redis_insurance_fallback',
        }),
      ])

      // Second call hits insurance limiter limit -> emits fail_open_degraded + limited_429
      events.length = 0
      const second = await checkRateLimit(service, config, '203.0.113.99', 'Too many')
      expect(second?.status).toBe(429)
      expect(events.map((e) => e.outcome)).toEqual(['fail_open_degraded', 'limited_429'])
      expect(events[0].reason).toBe('redis_insurance_fallback')

      // Verify RateLimiterRes prototype check still works cleanly
      expect(new RateLimiterRes(0, 1000, 1, true)).toBeInstanceOf(RateLimiterRes)
    })
  })

  describe('evaluateRateLimitAdmissionGuard emitters and subject mapping', () => {
    function createProvider(
      decision: Awaited<ReturnType<RateLimitAdmissionProvider['check']>>,
      policyOverrides: Partial<{ identityScope: 'tenant' | 'user' | 'api_key'; failClosed: boolean }> = {},
    ): RateLimitAdmissionProvider {
      return {
        id: 'open-mercato/vercel-firewall',
        capabilities: {
          consistency: 'regional',
          supportsReset: false,
          supportsDynamicThreshold: false,
          supportsWeightedConsume: false,
          supportsRequireShared: false,
        },
        getPolicy: (policyId) =>
          policyId === 'api.test'
            ? {
                policyId: 'api.test',
                identityScope: policyOverrides.identityScope ?? 'tenant',
                failClosed: policyOverrides.failClosed ?? true,
              }
            : null,
        matchRoutePolicy: () => null,
        check: jest.fn(async () => decision),
      }
    }

    it.each([
      {
        scope: 'api_key' as const,
        auth: { sub: 'key-sub', tenantId: 't-1', orgId: 'o-1', isApiKey: true, keyId: 'k-123' },
        expectedKey: 'api_key:k-123',
        expectedHint: 'api_key',
      },
      {
        scope: 'user' as const,
        auth: { sub: 'u-456', userId: 'u-456', tenantId: 't-1', orgId: 'o-1' },
        expectedKey: 'actor:t-1:u-456',
        expectedHint: 'user',
      },
      {
        scope: 'tenant' as const,
        auth: { sub: 'u-456', tenantId: 't-1', orgId: 'o-1' },
        expectedKey: 'tenant:t-1',
        expectedHint: 'tenant',
      },
    ])('maps $scope subject deterministically on limited_429 and marks observed', async ({ scope, auth, expectedKey, expectedHint }) => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const provider = createProvider(
        { status: 'limited', providerId: 'open-mercato/vercel-firewall', policyId: 'api.test' },
        { identityScope: scope },
      )
      const req = new Request('http://localhost/api/customers/people', { method: 'POST' })

      await runInOwnedRequestScope(async () => {
        setRateLimitRequestTelemetryContext({
          method: 'POST',
          route: '/customers/people',
          moduleId: 'customers',
          tenantId: 't-1',
          organizationId: 'o-1',
          skipApm: false,
          rateLimitObserved: false,
        })
        const outcome = await evaluateRateLimitAdmissionGuard(req, {
          policyId: 'api.test',
          auth,
          provider,
          translate: (_k, f) => f,
        })
        expect(outcome.action).toBe('reject')
        expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(true)
      })

      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'admission',
        policyKey: 'api.test',
        providerId: 'open-mercato/vercel-firewall',
        route: '/customers/people',
        method: 'POST',
        moduleId: 'customers',
        tenantId: 't-1',
        organizationId: 'o-1',
        clientKey: expectedKey,
        clientKindHint: expectedHint,
      })
    })

    it('maps absent subject on not_configured/missing_identity to fallback and deduplicates fail_open_degraded', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const provider = createProvider(
        {
          status: 'unavailable',
          providerId: 'open-mercato/vercel-firewall',
          policyId: 'api.test',
          reason: 'timeout',
        },
        { identityScope: 'tenant', failClosed: false },
      )
      const req = new Request('http://localhost/api/customers/people', { method: 'POST' })

      // 1. not_configured -> fail_closed_503 with fallback clientKey
      const notConfigured = await evaluateRateLimitAdmissionGuard(req, {
        policyId: 'api.missing',
        auth: { sub: 'u-1', tenantId: 't-1', orgId: null },
        provider,
        translate: (_k, f) => f,
      })
      expect(notConfigured.action).toBe('reject')
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_closed_503',
        source: 'admission',
        policyKey: 'api.missing',
        clientKey: RATE_LIMIT_FALLBACK_KEY,
        clientKindHint: 'fallback',
        reason: 'not_configured',
      })

      // 2. fail_open_degraded deduplicated across repeated (req, policyId) calls and never marks observed
      events.length = 0
      await runInOwnedRequestScope(async () => {
        setRateLimitRequestTelemetryContext({
          method: 'POST',
          route: '/customers/people',
          skipApm: false,
          rateLimitObserved: false,
        })
        const first = await evaluateRateLimitAdmissionGuard(req, {
          policyId: 'api.test',
          auth: { sub: 'u-1', tenantId: 't-1', orgId: null },
          provider,
          translate: (_k, f) => f,
        })
        const second = await evaluateRateLimitAdmissionGuard(req, {
          policyId: 'api.test',
          auth: { sub: 'u-1', tenantId: 't-1', orgId: null },
          provider,
          translate: (_k, f) => f,
        })
        expect(first.action).toBe('allow')
        expect(second.action).toBe('allow')
        expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(false)
      })
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_open_degraded',
        source: 'admission',
        policyKey: 'api.test',
        reason: 'timeout',
      })
    })

    it('uses canonical policy route pattern or <unscoped> fallback instead of raw dynamic pathname outside dispatcher', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const wildcardProvider: RateLimitAdmissionProvider = {
        id: 'open-mercato/vercel-firewall',
        capabilities: {
          consistency: 'regional',
          supportsReset: false,
          supportsDynamicThreshold: false,
          supportsWeightedConsume: false,
          supportsRequireShared: false,
        },
        getPolicy: (policyId) =>
          policyId === 'orders.explicit'
            ? {
                policyId: 'orders.explicit',
                identityScope: 'tenant',
                failClosed: true,
              }
            : null,
        matchRoutePolicy: ({ pathname }) =>
          pathname.startsWith('/api/orders/')
            ? {
                policyId: 'orders.dynamic',
                identityScope: 'tenant',
                routes: [{ path: '/orders/*', methods: ['GET'] }],
                failClosed: true,
              }
            : null,
        check: jest.fn(async ({ policyId }) => ({
          status: 'limited' as const,
          providerId: 'open-mercato/vercel-firewall',
          policyId,
        })),
      }

      // 1. Route-matched dynamic path uses canonical matcher pattern, never the concrete ID segment.
      const matchedReq = new Request('http://localhost/api/orders/ord_secret_12345/download', { method: 'GET' })
      const matchedOutcome = await evaluateRateLimitAdmissionGuard(matchedReq, {
        auth: { sub: 'u-1', tenantId: 't-1', orgId: 'o-1' },
        provider: wildcardProvider,
        translate: (_k, f) => f,
      })
      expect(matchedOutcome.action).toBe('reject')
      expect(events).toHaveLength(1)
      expect(events[0].route).toBe('/orders/*')
      expect(events[0].route).not.toContain('ord_secret_12345')

      // 2. Explicit policyId without matching route pattern falls back to <unscoped>, never concrete UUID.
      events.length = 0
      const explicitReq = new Request('http://localhost/api/customers/99999999-9999-4999-8999-999999999999/notes', {
        method: 'POST',
      })
      const explicitOutcome = await evaluateRateLimitAdmissionGuard(explicitReq, {
        policyId: 'orders.explicit',
        auth: { sub: 'u-1', tenantId: 't-1', orgId: 'o-1' },
        provider: wildcardProvider,
        translate: (_k, f) => f,
      })
      expect(explicitOutcome.action).toBe('reject')
      expect(events).toHaveLength(1)
      expect(events[0].route).toBe('<unscoped>')
      expect(events[0].route).not.toContain('99999999-9999-4999-8999-999999999999')

      // 3. Unknown policyId on a dynamic path also falls back to <unscoped>.
      events.length = 0
      const missingReq = new Request('http://localhost/api/invoices/inv_private_777', { method: 'GET' })
      const missingOutcome = await evaluateRateLimitAdmissionGuard(missingReq, {
        policyId: 'invoices.missing',
        auth: { sub: 'u-1', tenantId: 't-1', orgId: 'o-1' },
        provider: wildcardProvider,
        translate: (_k, f) => f,
      })
      expect(missingOutcome.action).toBe('reject')
      expect(events).toHaveLength(1)
      expect(events[0].route).toBe('<unscoped>')
      expect(events[0].route).not.toContain('inv_private_777')
    })
  })

  describe('AsyncLocalStorage concurrency and partial-mock safety', () => {
    it('keeps concurrent request telemetry contexts strictly isolated across interleaved async calls', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const service = createMemoryService()
      const configA = { points: 0, duration: 60, keyPrefix: 'policy-a' }
      const configB = { points: 0, duration: 60, keyPrefix: 'policy-b' }

      await Promise.all([
        runInOwnedRequestScope(async () => {
          setRateLimitRequestTelemetryContext({
            method: 'POST',
            route: '/auth/login',
            moduleId: 'auth',
            tenantId: 'tenant-a',
            organizationId: 'org-a',
            skipApm: false,
            rateLimitObserved: false,
          })
          await new Promise((resolve) => setTimeout(resolve, 15))
          await checkRateLimit(service, configA, '198.51.100.1', 'Too many')
          expect(getRateLimitRequestTelemetryContext()?.route).toBe('/auth/login')
          expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(true)
        }),
        runInOwnedRequestScope(async () => {
          setRateLimitRequestTelemetryContext({
            method: 'GET',
            route: '/customers/people',
            moduleId: 'customers',
            tenantId: 'tenant-b',
            organizationId: 'org-b',
            skipApm: false,
            rateLimitObserved: false,
          })
          await new Promise((resolve) => setTimeout(resolve, 5))
          await checkRateLimit(service, configB, '198.51.100.2', 'Too many')
          expect(getRateLimitRequestTelemetryContext()?.route).toBe('/customers/people')
          expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(true)
        }),
      ])

      expect(events).toHaveLength(2)
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            route: '/auth/login',
            method: 'POST',
            moduleId: 'auth',
            tenantId: 'tenant-a',
            organizationId: 'org-a',
            policyKey: 'policy-a',
            clientKey: '198.51.100.1',
          }),
          expect.objectContaining({
            route: '/customers/people',
            method: 'GET',
            moduleId: 'customers',
            tenantId: 'tenant-b',
            organizationId: 'org-b',
            policyKey: 'policy-b',
            clientKey: '198.51.100.2',
          }),
        ]),
      )
    })

    it('survives partial telemetry/runtime mocks where new rate-limit observer exports are absent', async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../telemetry/runtime', () => ({
          getTelemetryRuntime: () => null,
          reportTelemetryError: jest.fn(),
        }))
        const isolatedHelpers = await import('../helpers')
        const isolatedService = await import('../service')
        const isolatedAdmission = await import('../admission')

        const service = new isolatedService.RateLimiterService({
          enabled: true,
          strategy: 'memory',
          keyPrefix: 'rl-partial',
          trustProxyDepth: 1,
        })
        const config = { points: 1, duration: 60, keyPrefix: 'partial-mock' }
        expect(await isolatedHelpers.checkRateLimit(service, config, '203.0.113.77', 'Too many')).toBeNull()
        const limited = await isolatedHelpers.checkRateLimit(service, config, '203.0.113.77', 'Too many')
        expect(limited?.status).toBe(429)

        const unavailable = isolatedHelpers.rateLimitUnavailableResponse('Unavailable')
        expect(unavailable.status).toBe(503)

        const missingLimiter = await isolatedHelpers.enforceIpRateLimit(
          new Request('http://localhost/api/test', { method: 'POST' }),
          config,
          { rateLimiterService: null, failClosed: true },
        )
        expect(missingLimiter?.status).toBe(503)

        const admissionOutcome = await isolatedAdmission.evaluateRateLimitAdmissionGuard(
          new Request('http://localhost/api/test', { method: 'POST' }),
          {
            policyId: 'missing.policy',
            auth: { sub: 'u-1', tenantId: 't-1', orgId: null },
            provider: {
              id: 'acme/test',
              capabilities: {
                consistency: 'regional',
                supportsReset: false,
                supportsDynamicThreshold: false,
                supportsWeightedConsume: false,
                supportsRequireShared: false,
              },
              getPolicy: () => null,
              matchRoutePolicy: () => null,
              check: jest.fn(),
            },
            translate: (_k, f) => f,
          },
        )
        expect(admissionOutcome.action).toBe('reject')
      })
    })

    it('emits om.ratelimit.overruns to metricObserver in APM-only mode without OTel runtime', () => {
      const observedMetrics: TelemetryMetricPoint[] = []
      registerTelemetryMetricObserver((point) => observedMetrics.push(point))

      const emitted = recordTelemetryRateLimitEvent({
        outcome: 'fail_closed_503',
        source: 'admission',
        policyKey: 'api.write',
        route: '/sales/orders',
        method: 'POST',
      })
      expect(emitted).toBe(true)
      expect(observedMetrics).toEqual([
        {
          kind: 'counter',
          name: 'om.ratelimit.overruns',
          unit: '{overrun}',
          value: 1,
          labels: {
            outcome: 'fail_closed_503',
            source: 'admission',
          },
        },
      ])
    })

    it('records markRateLimitRequestObserved even before setRateLimitRequestTelemetryContext is called', async () => {
      await runInOwnedRequestScope(async () => {
        expect(getRateLimitRequestTelemetryContext()).toBeNull()
        markRateLimitRequestObserved()
        expect(getRateLimitRequestTelemetryContext()?.rateLimitObserved).toBe(true)
        setRateLimitRequestTelemetryContext({ route: '/orders', method: 'POST' })
        expect(getRateLimitRequestTelemetryContext()).toMatchObject({
          route: '/orders',
          method: 'POST',
          rateLimitObserved: true,
        })
      })
    })
  })
})
