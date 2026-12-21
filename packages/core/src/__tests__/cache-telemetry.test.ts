jest.mock('@open-mercato/shared/lib/logger', () => {
  const stubLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: () => stubLogger,
  }
  return { createLogger: () => stubLogger, registerLoggerExtension: () => () => {} }
})
jest.mock('@open-mercato/events/index', () => jest.requireActual('../../../events/src/index'), { virtual: true })
jest.mock('@open-mercato/shared/lib/ratelimit/service', () => ({
  RateLimiterService: class {
    initialize() { return Promise.resolve() }
    destroy() { return Promise.resolve() }
  },
}))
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
jest.mock('@open-mercato/shared/lib/modules/registry', () => ({ getModules: () => [] }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ getModules: () => [] }))
jest.mock('@open-mercato/shared/modules/search', () => ({ getSearchModuleConfigs: () => [] }))
jest.mock('@open-mercato/search/di', () => ({ registerScopedSearchModule: jest.fn() }), { virtual: true })
jest.mock('@open-mercato/search', () => ({
  registerSearchModule: jest.fn(),
  searchDeleteMetadata: { event: 'search.delete_record', persistent: false },
  createSearchDeleteSubscriber: jest.fn(),
}), { virtual: true })

import { asValue, createContainer } from 'awilix'
import type { CacheStrategy } from '@open-mercato/cache'
import { CacheDependencyUnavailableError } from '@open-mercato/cache/errors'
import * as memoryStrategyModule from '@open-mercato/cache-provider-memory'
import * as redisStrategyModule from '@open-mercato/cache-provider-redis-legacy'
import * as sqliteStrategyModule from '@open-mercato/cache-provider-sqlite'
import {
  collectTelemetryMetrics,
  getTelemetryRuntime,
  registerTelemetryMetricObserver,
  registerTelemetryRuntime,
  resetTelemetryMetricCollectors,
  resetTelemetryObserversForTests,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { initTelemetry, shutdownTelemetry } from '../../../telemetry/src/init'
import { ConsoleProvider } from '../../../telemetry/src/provider/console-provider'
import { bootstrap, bootstrapProcessRoot, createCacheTelemetryObserver, getCachedCacheService } from '../bootstrap'

const CACHE_GLOBAL_KEY = '__openMercatoCacheService__'
const CACHE_SHUTDOWN_KEY = '__openMercatoCacheShutdown__'
const CACHE_FALLBACK_STATE_KEY = Symbol.for('@open-mercato/core.cacheFallbackTelemetryState')

function registerStubTelemetryRuntime(options?: {
  reportError?: TelemetryRuntime['reportError']
}) {
  const recorded: TelemetryMetricPoint[] = []
  const reportError = jest.fn(options?.reportError ?? (() => {}))
  const runtime: TelemetryRuntime = {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordMetric: (point) => {
      recorded.push(point)
    },
    recordHttpDuration: () => {},
    reportError,
    shutdown: async () => {},
  }
  const unregister = registerTelemetryRuntime(runtime)
  return { recorded, reportError, unregister }
}

describe('core bootstrap cache telemetry wiring', () => {
  const originalSingletonEnv = process.env.OM_CACHE_SINGLETON
  const originalStrategyEnv = process.env.CACHE_STRATEGY

  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)[CACHE_GLOBAL_KEY]
    delete (globalThis as Record<string, unknown>)[CACHE_SHUTDOWN_KEY]
    delete (globalThis as unknown as Record<symbol, unknown>)[CACHE_FALLBACK_STATE_KEY]
    delete process.env.OM_CACHE_SINGLETON
    delete process.env.CACHE_STRATEGY
    resetTelemetryRuntime()
    resetTelemetryMetricCollectors()
  })

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[CACHE_GLOBAL_KEY]
    delete (globalThis as Record<string, unknown>)[CACHE_SHUTDOWN_KEY]
    delete (globalThis as unknown as Record<symbol, unknown>)[CACHE_FALLBACK_STATE_KEY]
    if (originalSingletonEnv === undefined) delete process.env.OM_CACHE_SINGLETON
    else process.env.OM_CACHE_SINGLETON = originalSingletonEnv
    if (originalStrategyEnv === undefined) delete process.env.CACHE_STRATEGY
    else process.env.CACHE_STRATEGY = originalStrategyEnv
    resetTelemetryRuntime()
    resetTelemetryMetricCollectors()
    jest.restoreAllMocks()
  })

  it('maps observer events to om.cache.operations, om.cache.duration (s), and om.cache.fallback_active', () => {
    const { recorded } = registerStubTelemetryRuntime()
    const observer = createCacheTelemetryObserver()

    expect(observer.isEnabled?.()).toBe(true)

    observer.onOperation({
      op: 'get',
      outcome: 'hit',
      strategy: 'redis',
      durationMs: 12.5,
    })
    observer.onOperation({
      op: 'delete_by_tags',
      outcome: 'ok',
      strategy: 'provider:acme/valkey',
      durationMs: 250,
    })
    observer.onFallbackChange?.({ strategy: 'redis', active: false })
    observer.onFallbackChange?.({ strategy: 'redis', active: true })
    observer.onOperation({
      op: 'set',
      outcome: 'ok',
      strategy: 'memory',
      durationMs: Number.NaN,
    })

    expect(recorded).toEqual([
      {
        kind: 'counter',
        name: 'om.cache.operations',
        value: 1,
        unit: '{operation}',
        labels: { op: 'get', outcome: 'hit', strategy: 'redis' },
      },
      {
        kind: 'histogram',
        name: 'om.cache.duration',
        value: 0.0125,
        unit: 's',
        labels: { op: 'get', strategy: 'redis' },
      },
      {
        kind: 'counter',
        name: 'om.cache.operations',
        value: 1,
        unit: '{operation}',
        labels: { op: 'delete_by_tags', outcome: 'ok', strategy: 'provider:acme/valkey' },
      },
      {
        kind: 'histogram',
        name: 'om.cache.duration',
        value: 0.25,
        unit: 's',
        labels: { op: 'delete_by_tags', strategy: 'provider:acme/valkey' },
      },
      {
        kind: 'gauge',
        name: 'om.cache.fallback_active',
        value: 0,
        unit: '1',
        labels: { strategy: 'redis' },
      },
      {
        kind: 'gauge',
        name: 'om.cache.fallback_active',
        value: 1,
        unit: '1',
        labels: { strategy: 'redis' },
      },
      {
        kind: 'counter',
        name: 'om.cache.operations',
        value: 1,
        unit: '{operation}',
        labels: { op: 'set', outcome: 'ok', strategy: 'memory' },
      },
      {
        kind: 'histogram',
        name: 'om.cache.duration',
        value: 0,
        unit: 's',
        labels: { op: 'set', strategy: 'memory' },
      },
    ])
  })

  it('wires getCachedCacheService end-to-end without leaking keys, tags, or tenant ids', async () => {
    process.env.CACHE_STRATEGY = 'memory'
    const { recorded } = registerStubTelemetryRuntime()

    const cache = getCachedCacheService()
    expect(cache).not.toBeNull()

    const secretKey = 'tenant-secret-123:customers:alice@example.com'
    const secretTag = 'tenant-secret-123:tag-customers'
    await cache!.set(secretKey, { email: 'alice@example.com' }, { tags: [secretTag] })
    await expect(cache!.get(secretKey)).resolves.toEqual({ email: 'alice@example.com' })
    await expect(cache!.get('missing-key')).resolves.toBeNull()
    await expect(cache!.delete(secretKey)).resolves.toBe(true)
    await expect(cache!.deleteByTags([secretTag])).resolves.toBe(0)

    const serialized = JSON.stringify(recorded)
    expect(serialized).not.toContain('tenant-secret-123')
    expect(serialized).not.toContain('alice@example.com')
    expect(serialized).not.toContain('missing-key')
    expect(serialized).not.toContain('tag-customers')

    const fallbackPoints = recorded.filter((point) => point.name === 'om.cache.fallback_active')
    expect(fallbackPoints).toEqual([
      {
        kind: 'gauge',
        name: 'om.cache.fallback_active',
        value: 0,
        unit: '1',
        labels: { strategy: 'memory' },
      },
    ])

    const opPoints = recorded.filter((point) => point.name === 'om.cache.operations')
    expect(opPoints).toEqual([
      { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'set', outcome: 'ok', strategy: 'memory' } },
      { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'get', outcome: 'hit', strategy: 'memory' } },
      { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'get', outcome: 'miss', strategy: 'memory' } },
      { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'delete', outcome: 'ok', strategy: 'memory' } },
      { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'delete_by_tags', outcome: 'ok', strategy: 'memory' } },
    ])

    const durationPoints = recorded.filter((point) => point.name === 'om.cache.duration')
    expect(durationPoints).toHaveLength(5)
    for (const point of durationPoints) {
      expect(point.kind).toBe('histogram')
      expect(point.unit).toBe('s')
      expect(point.value).toBeGreaterThanOrEqual(0)
      expect(point.labels?.strategy).toBe('memory')
    }
  })

  it('re-emits singleton om.cache.fallback_active on periodic collection even when cache initializes before telemetry', () => {
    process.env.CACHE_STRATEGY = 'memory'
    const cache = getCachedCacheService()
    expect(cache).not.toBeNull()

    const { recorded } = registerStubTelemetryRuntime()
    expect(recorded).toEqual([])

    collectTelemetryMetrics()
    expect(recorded).toEqual([
      {
        kind: 'gauge',
        name: 'om.cache.fallback_active',
        value: 0,
        unit: '1',
        labels: { strategy: 'memory' },
      },
    ])
  })

  it('keeps configured strategy label and avoids spurious memory=0 gauge on synchronous init fallback', async () => {
    process.env.CACHE_STRATEGY = 'redis'
    jest.spyOn(redisStrategyModule, 'createRedisStrategy').mockImplementation(() => {
      throw new Error('redis driver failed during init')
    })
    const { recorded } = registerStubTelemetryRuntime()

    const cache = getCachedCacheService()
    expect(cache).not.toBeNull()

    await cache!.set('k', 'v')
    await expect(cache!.get('k')).resolves.toBe('v')

    const fallbackPoints = recorded.filter((point) => point.name === 'om.cache.fallback_active')
    expect(fallbackPoints).toEqual([
      {
        kind: 'gauge',
        name: 'om.cache.fallback_active',
        value: 1,
        unit: '1',
        labels: { strategy: 'redis' },
      },
    ])

    const opPoints = recorded.filter((point) => point.name === 'om.cache.operations')
    expect(opPoints).toEqual([
      { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'set', outcome: 'ok', strategy: 'redis' } },
      { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'get', outcome: 'hit', strategy: 'redis' } },
    ])

    recorded.length = 0
    collectTelemetryMetrics()
    expect(recorded).toEqual([
      {
        kind: 'gauge',
        name: 'om.cache.fallback_active',
        value: 1,
        unit: '1',
        labels: { strategy: 'redis' },
      },
    ])
  })

  it('updates the singleton collector from 0 to 1 when a stock strategy falls back at runtime', async () => {
    process.env.CACHE_STRATEGY = 'sqlite'
    const base = memoryStrategyModule.createMemoryStrategy()
    jest.spyOn(base, 'set').mockRejectedValue(new CacheDependencyUnavailableError('sqlite', 'better-sqlite3'))
    jest.spyOn(sqliteStrategyModule, 'createSqliteStrategy').mockReturnValue(base)
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    const { recorded } = registerStubTelemetryRuntime()

    const cache = getCachedCacheService()
    expect(cache).not.toBeNull()

    recorded.length = 0
    collectTelemetryMetrics()
    expect(recorded).toEqual([
      {
        kind: 'gauge',
        name: 'om.cache.fallback_active',
        value: 0,
        unit: '1',
        labels: { strategy: 'sqlite' },
      },
    ])

    recorded.length = 0
    await cache!.set('runtime-fallback-key', 'value')
    expect(recorded.filter((point) => point.name === 'om.cache.fallback_active')).toEqual([
      {
        kind: 'gauge',
        name: 'om.cache.fallback_active',
        value: 1,
        unit: '1',
        labels: { strategy: 'sqlite' },
      },
    ])

    recorded.length = 0
    collectTelemetryMetrics()
    expect(recorded).toEqual([
      {
        kind: 'gauge',
        name: 'om.cache.fallback_active',
        value: 1,
        unit: '1',
        labels: { strategy: 'sqlite' },
      },
    ])
  })

  it('skips performance.now timing when telemetry is off', async () => {
    process.env.CACHE_STRATEGY = 'memory'
    const perfSpy = jest.spyOn(performance, 'now')

    const cache = getCachedCacheService()
    expect(cache).not.toBeNull()
    await cache!.set('k', 'v')
    await expect(cache!.get('k')).resolves.toBe('v')
    await expect(cache!.delete('k')).resolves.toBe(true)
    await expect(cache!.deleteByTags(['t'])).resolves.toBe(0)

    expect(perfSpy).not.toHaveBeenCalled()
  })

  it.each(['console', 'noop'] as const)('uses the shipped %s telemetry configuration for bootstrap cache operations', async (backend) => {
    const originalBackend = process.env.TELEMETRY_BACKEND
    process.env.TELEMETRY_BACKEND = backend
    process.env.CACHE_STRATEGY = 'memory'
    const metrics = jest.spyOn(ConsoleProvider.prototype, 'recordMetric')
    try {
      await initTelemetry()
      const perfSpy = jest.spyOn(performance, 'now')
      const cache = getCachedCacheService()
      if (!cache) throw new Error('[internal] Expected the bootstrap cache singleton')

      await cache.set('private-key', 'private-value', { tags: ['private-tag'] })
      await expect(cache.get('private-key')).resolves.toBe('private-value')
      const cacheMetrics = metrics.mock.calls.map(([point]) => point).filter((point) => point.name.startsWith('om.cache.'))

      if (backend === 'noop') {
        expect(getTelemetryRuntime()).toBeUndefined()
        expect(perfSpy).not.toHaveBeenCalled()
        expect(cacheMetrics).toEqual([])
        return
      }

      expect(cacheMetrics).toEqual([
        { kind: 'gauge', name: 'om.cache.fallback_active', value: 0, unit: '1', labels: { strategy: 'memory' } },
        { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'set', outcome: 'ok', strategy: 'memory' } },
        { kind: 'histogram', name: 'om.cache.duration', value: expect.any(Number), unit: 's', labels: { op: 'set', strategy: 'memory' } },
        { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'get', outcome: 'hit', strategy: 'memory' } },
        { kind: 'histogram', name: 'om.cache.duration', value: expect.any(Number), unit: 's', labels: { op: 'get', strategy: 'memory' } },
      ])
    } finally {
      if (originalBackend === undefined) delete process.env.TELEMETRY_BACKEND
      else process.env.TELEMETRY_BACKEND = originalBackend
      await shutdownTelemetry()
    }
  })

  it('reports core.cache_init_failed on synchronous init fallback and survives a throwing reportError', async () => {
    process.env.CACHE_STRATEGY = 'redis'
    const initError = new Error('redis client failed to initialize')
    jest.spyOn(redisStrategyModule, 'createRedisStrategy').mockImplementation(() => {
      throw initError
    })
    const { reportError } = registerStubTelemetryRuntime({
      reportError: () => {
        throw new Error('telemetry sink exploded')
      },
    })

    const cache = getCachedCacheService()
    expect(cache).not.toBeNull()
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(initError, {
      module: 'core',
      code: 'core.cache_init_failed',
    })

    await cache!.set('resilient-key', 'resilient-value')
    await expect(cache!.get('resilient-key')).resolves.toBe('resilient-value')
  })

  it('wires bootstrapProcessRoot with the instrumented singleton cache', async () => {
    process.env.CACHE_STRATEGY = 'memory'
    const { recorded } = registerStubTelemetryRuntime()
    const root = createContainer()

    await bootstrapProcessRoot(root)
    const cache = root.resolve<CacheStrategy>('cache')

    await cache.set('root-key', 'root-value')
    await expect(cache.get('root-key')).resolves.toBe('root-value')

    expect(recorded.filter((point) => point.name === 'om.cache.fallback_active')).toEqual([
      { kind: 'gauge', name: 'om.cache.fallback_active', value: 0, unit: '1', labels: { strategy: 'memory' } },
    ])
    expect(recorded.filter((point) => point.name === 'om.cache.operations')).toEqual([
      { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'set', outcome: 'ok', strategy: 'memory' } },
      { kind: 'counter', name: 'om.cache.operations', value: 1, unit: '{operation}', labels: { op: 'get', outcome: 'hit', strategy: 'memory' } },
    ])
    await root.dispose()
  })

  it('emits baseline 0 only once and registers one collector across repeated bootstrap() calls under OM_CACHE_SINGLETON=off', async () => {
    process.env.OM_CACHE_SINGLETON = 'off'
    process.env.CACHE_STRATEGY = 'memory'
    const { recorded } = registerStubTelemetryRuntime()

    const first = createContainer().register({ em: asValue({}) })
    const second = createContainer().register({ em: asValue({}) })
    await bootstrap(first)
    await bootstrap(second)

    const cache = first.resolve<CacheStrategy>('cache')
    await cache.set('req-key', 'req-val')
    await expect(cache.get('req-key')).resolves.toBe('req-val')

    expect(recorded.filter((point) => point.name === 'om.cache.operations')).toHaveLength(2)
    expect(recorded.filter((point) => point.name === 'om.cache.fallback_active')).toEqual([
      { kind: 'gauge', name: 'om.cache.fallback_active', value: 0, unit: '1', labels: { strategy: 'memory' } },
    ])

    recorded.length = 0
    collectTelemetryMetrics()
    expect(recorded).toEqual([
      { kind: 'gauge', name: 'om.cache.fallback_active', value: 0, unit: '1', labels: { strategy: 'memory' } },
    ])

    await first.dispose()
    await second.dispose()
  })

  it('retains a pre-telemetry fallback (1) across a fresh request-local cache baseline and emits 1 on periodic collection', async () => {
    process.env.OM_CACHE_SINGLETON = 'off'
    process.env.CACHE_STRATEGY = 'sqlite'
    jest.spyOn(console, 'warn').mockImplementation(() => {})

    const failingBase = memoryStrategyModule.createMemoryStrategy()
    jest.spyOn(failingBase, 'set').mockRejectedValue(new CacheDependencyUnavailableError('sqlite', 'better-sqlite3'))
    const healthyBase = memoryStrategyModule.createMemoryStrategy()
    jest.spyOn(sqliteStrategyModule, 'createSqliteStrategy')
      .mockReturnValueOnce(failingBase)
      .mockReturnValueOnce(healthyBase)

    const first = createContainer().register({ em: asValue({}) })
    await bootstrap(first)
    await first.resolve<CacheStrategy>('cache').set('k', 'v')

    const { recorded } = registerStubTelemetryRuntime()
    const second = createContainer().register({ em: asValue({}) })
    await bootstrap(second)

    // Fresh request-local cache baseline must not clear latched 1 or emit a 0 gauge.
    expect(recorded.filter((point) => point.name === 'om.cache.fallback_active')).toEqual([])

    collectTelemetryMetrics()
    expect(recorded).toEqual([
      { kind: 'gauge', name: 'om.cache.fallback_active', value: 1, unit: '1', labels: { strategy: 'sqlite' } },
    ])

    await first.dispose()
    await second.dispose()
  })

  it('never clears an already-latched 1 when a subsequent baseline arrives and re-registers the collector after resetTelemetryMetricCollectors()', async () => {
    const { recorded } = registerStubTelemetryRuntime()
    const observer = createCacheTelemetryObserver()

    observer.onFallbackChange?.({ strategy: 'redis', active: false })
    observer.onFallbackChange?.({ strategy: 'redis', active: true })
    observer.onFallbackChange?.({ strategy: 'redis', active: true })
    observer.onFallbackChange?.({ strategy: 'redis', active: false })

    expect(recorded).toEqual([
      { kind: 'gauge', name: 'om.cache.fallback_active', value: 0, unit: '1', labels: { strategy: 'redis' } },
      { kind: 'gauge', name: 'om.cache.fallback_active', value: 1, unit: '1', labels: { strategy: 'redis' } },
    ])

    resetTelemetryMetricCollectors()
    recorded.length = 0
    collectTelemetryMetrics()
    expect(recorded).toEqual([])

    // Any subsequent onFallbackChange re-registers the single collector without emitting a duplicate transition or clearing latched 1.
    observer.onFallbackChange?.({ strategy: 'redis', active: false })
    expect(recorded).toEqual([])

    collectTelemetryMetrics()
    expect(recorded).toEqual([
      { kind: 'gauge', name: 'om.cache.fallback_active', value: 1, unit: '1', labels: { strategy: 'redis' } },
    ])
  })

  it('emits om.cache.* metrics in APM-only mode when only metricObserver is registered without double-counting in dual mode', async () => {
    process.env.CACHE_STRATEGY = 'memory'
    const observerPoints: TelemetryMetricPoint[] = []
    const disposeObserver = registerTelemetryMetricObserver((point) => observerPoints.push(point))
    try {
      const observer = createCacheTelemetryObserver()
      expect(observer.isEnabled()).toBe(true)

      const cache = getCachedCacheService()
      expect(cache).not.toBeNull()
      await cache!.set('apm-key', 'apm-val')
      await expect(cache!.get('apm-key')).resolves.toBe('apm-val')

      expect(observerPoints.map((p) => p.name)).toEqual(expect.arrayContaining([
        'om.cache.fallback_active',
        'om.cache.operations',
        'om.cache.duration',
      ]))

      // Dual mode: registering OTel runtime sends each operation once to OTel and once to observer
      const { recorded: otelPoints } = registerStubTelemetryRuntime()
      observerPoints.length = 0
      await cache!.get('apm-key')
      expect(otelPoints.filter((p) => p.name === 'om.cache.operations')).toHaveLength(1)
      expect(observerPoints.filter((p) => p.name === 'om.cache.operations')).toHaveLength(1)
    } finally {
      disposeObserver()
      resetTelemetryObserversForTests()
    }
  })
})
