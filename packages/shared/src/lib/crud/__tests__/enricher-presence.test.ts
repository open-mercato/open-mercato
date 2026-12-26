import { getCurrentCacheTenant } from '@open-mercato/cache'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricEvent,
  type TelemetryRuntime,
} from '../../telemetry/runtime'
import {
  buildEnricherPresenceCacheKey,
  DEFAULT_PRESENCE_TTL_MS,
  evaluateEnricherPresence,
  invalidateEnricherPresenceInProcess,
  resetEnricherPresenceStateForTests,
  type PresenceCacheLike,
} from '../enricher-presence'
import {
  applyResponseEnrichers,
  applyResponseEnricherToRecord,
} from '../enricher-runner'
import type {
  EnricherContext,
  EnricherRegistryEntry,
  ResponseEnricher,
} from '../response-enricher'

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitForMockCalls(fn: jest.Mock, expectedCalls: number): Promise<void> {
  for (let i = 0; i < 20 && fn.mock.calls.length < expectedCalls; i += 1) {
    await Promise.resolve()
  }
}

function createMemoryCache() {
  const store = new Map<string, { value: unknown; ttl?: number; tags?: string[]; tenant: string | null }>()
  const cache: PresenceCacheLike & {
    get: jest.Mock
    set: jest.Mock
    delete: jest.Mock
    store: typeof store
  } = {
    store,
    get: jest.fn(async (key: string) => {
      const entry = store.get(key)
      return entry ? entry.value : null
    }),
    set: jest.fn(async (key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => {
      store.set(key, {
        value,
        ttl: options?.ttl,
        tags: options?.tags,
        tenant: getCurrentCacheTenant(),
      })
    }),
    delete: jest.fn(async (key: string) => {
      store.delete(key)
    }),
  }
  return cache
}

function createContext(overrides?: {
  tenantId?: string
  organizationId?: string
  cache?: PresenceCacheLike | null
  execute?: jest.Mock
  getConnection?: jest.Mock
}): EnricherContext {
  const execute = overrides?.execute ?? jest.fn(async () => [{ t_0: false }])
  const getConnection = overrides?.getConnection ?? jest.fn(() => ({ execute }))
  const cache = overrides?.cache === undefined ? createMemoryCache() : overrides.cache
  return {
    tenantId: overrides?.tenantId ?? 'tenant-1',
    organizationId: overrides?.organizationId ?? 'org-1',
    userId: 'user-1',
    em: { getConnection },
    container: {
      resolve: (name: string) => {
        if (name === 'cache') return cache
        throw new Error(`Unknown dependency: ${name}`)
      },
    },
  }
}

function makeGuardedEntry(
  overrides: Partial<ResponseEnricher<Record<string, unknown>, Record<string, unknown>>> & { id: string },
): EnricherRegistryEntry {
  const enricher: ResponseEnricher<Record<string, unknown>, Record<string, unknown>> = {
    targetEntity: 'sales.order',
    enrichOne: jest.fn(async (record) => ({ ...record, _mod: { hydrated: true } })),
    enrichMany: jest.fn(async (records) => records.map((r) => ({ ...r, _mod: { hydrated: true } }))),
    ...overrides,
  }
  return { moduleId: 'test', enricher }
}

function installTelemetrySpy() {
  const metrics: TelemetryMetricEvent[] = []
  const errors: Array<{ error: unknown; context: Record<string, unknown> }> = []
  const runtime: TelemetryRuntime = {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHistogram: () => {},
    recordMetric: (event) => {
      metrics.push(event)
    },
    recordHttpDuration: () => {},
    reportError: (error, context) => {
      errors.push({ error, context: context as unknown as Record<string, unknown> })
    },
    shutdown: async () => {},
  }
  registerTelemetryRuntime(runtime)
  return { metrics, errors }
}

beforeEach(() => {
  resetEnricherPresenceStateForTests()
  resetTelemetryRuntime()
})

afterEach(() => {
  jest.useRealTimers()
  resetEnricherPresenceStateForTests()
  resetTelemetryRuntime()
})

describe('enricher-presence evaluator and runner integration', () => {
  it('short-circuits empty scope on cold miss (1 SQL) and warm hit (0 SQL, 0 getConnection) without emptyValue', async () => {
    const cache = createMemoryCache()
    const execute = jest.fn(async () => [{ t_0: false }])
    const getConnection = jest.fn(() => ({ execute }))
    const context = createContext({ cache, execute, getConnection })
    const entry = makeGuardedEntry({
      id: 'shipping_carriers.sales-shipment-carrier',
      presenceGuard: { tables: ['carrier_shipments'] },
    })

    const cold = await applyResponseEnrichers([{ id: 's-1' }], 'sales.shipment', context, [entry])
    expect(cold.items).toEqual([{ id: 's-1' }])
    expect(cold._meta.enrichedBy).toEqual(['shipping_carriers.sales-shipment-carrier'])
    expect(entry.enricher.enrichMany).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledTimes(1)
    expect(getConnection).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(
      'select exists (select 1 from "carrier_shipments" where organization_id = ? and tenant_id = ? and deleted_at is null limit 1) as "t_0"',
      ['org-1', 'tenant-1'],
    )

    const cacheKey = buildEnricherPresenceCacheKey('carrier_shipments', 'tenant-1', 'org-1')
    expect(cache.store.get(cacheKey)).toEqual({
      value: false,
      ttl: DEFAULT_PRESENCE_TTL_MS,
      tags: [
        'umes:presence',
        'umes:presence:carrier_shipments',
        'tenant:tenant-1',
        'organization:org-1',
      ],
      tenant: 'tenant-1',
    })

    const warm = await applyResponseEnrichers([{ id: 's-2' }], 'sales.shipment', context, [entry])
    expect(warm.items).toEqual([{ id: 's-2' }])
    expect(warm._meta.enrichedBy).toEqual(['shipping_carriers.sales-shipment-carrier'])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(getConnection).toHaveBeenCalledTimes(1)
  })

  it('clones static emptyValue per record and invokes factory emptyValue without aliasing', async () => {
    const cache = createMemoryCache()
    const execute = jest.fn(async () => [{ t_0: false }])
    const context = createContext({ cache, execute })

    const staticEntry = makeGuardedEntry({
      id: 'integrations.external-id-mapping',
      presenceGuard: {
        tables: ['sync_external_id_mappings'],
        emptyValue: { _integrations: {} },
      },
    })

    const listResult = await applyResponseEnrichers(
      [{ id: 'c-1' }, { id: 'c-2' }],
      'customers.person',
      context,
      [staticEntry],
    )
    expect(listResult.items).toEqual([
      { id: 'c-1', _integrations: {} },
      { id: 'c-2', _integrations: {} },
    ])
    const firstInt = listResult.items[0]._integrations as Record<string, unknown>
    const secondInt = listResult.items[1]._integrations as Record<string, unknown>
    expect(firstInt).not.toBe(secondInt)
    firstInt.mutated = true
    expect(secondInt.mutated).toBeUndefined()

    const factoryFn = jest.fn(() => ({ _wms: { stockSummary: [] as string[] } }))
    const factoryEntry = makeGuardedEntry({
      id: 'wms.sales-order-inventory',
      presenceGuard: {
        tables: ['sync_external_id_mappings'],
        emptyValue: factoryFn,
      },
    })
    const detailResult = await applyResponseEnricherToRecord(
      { id: 'o-1' },
      'sales.order',
      context,
      [factoryEntry],
    )
    expect(detailResult.record).toEqual({ id: 'o-1', _wms: { stockSummary: [] } })
    expect(detailResult._meta.enrichedBy).toEqual(['wms.sales-order-inventory'])
    expect(factoryFn).toHaveBeenCalledTimes(1)
  })

  it('supports multi-table OR semantics: partial cache hit probes only missed tables and any true runs enricher', async () => {
    const cache = createMemoryCache()
    const keyA = buildEnricherPresenceCacheKey('table_a', 'tenant-1', 'org-1')
    const keyB = buildEnricherPresenceCacheKey('table_b', 'tenant-1', 'org-1')
    const keyC = buildEnricherPresenceCacheKey('table_c', 'tenant-1', 'org-1')

    // Prime table_a = false; table_b and table_c are cache misses.
    await cache.set(keyA, false)
    const execute = jest.fn(async () => [{ t_0: 'f', t_1: 't' }])
    const context = createContext({ cache, execute })
    const entry = makeGuardedEntry({
      id: 'test.multi-table',
      presenceGuard: { tables: ['table_a', 'table_b', 'table_c'], ttlMs: 12_000 },
    })

    const res = await applyResponseEnrichers([{ id: 'r-1' }], 'sales.order', context, [entry])
    expect(res.items).toEqual([{ id: 'r-1', _mod: { hydrated: true } }])
    expect(entry.enricher.enrichMany).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(
      'select exists (select 1 from "table_b" where organization_id = ? and tenant_id = ? and deleted_at is null limit 1) as "t_0", exists (select 1 from "table_c" where organization_id = ? and tenant_id = ? and deleted_at is null limit 1) as "t_1"',
      ['org-1', 'tenant-1', 'org-1', 'tenant-1'],
    )
    expect(cache.store.get(keyB)?.value).toBe(false)
    expect(cache.store.get(keyB)?.ttl).toBe(12_000)
    expect(cache.store.get(keyC)?.value).toBe(true)

    // Subsequent call hits cached true on table_c with 0 DB queries even if table_b is missing.
    cache.store.delete(keyB)
    const res2 = await applyResponseEnrichers([{ id: 'r-2' }], 'sales.order', context, [entry])
    expect(res2.items).toEqual([{ id: 'r-2', _mod: { hydrated: true } }])
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('coalesces concurrent cold probes for the same (table, tenant, org) into one SQL query', async () => {
    const cache = createMemoryCache()
    const deferred = createDeferred<Array<{ t_0: boolean }>>()
    const execute = jest.fn(() => deferred.promise)
    const context = createContext({ cache, execute })
    const entry = makeGuardedEntry({
      id: 'test.coalesce',
      presenceGuard: { tables: ['carrier_shipments'] },
    })

    const p1 = evaluateEnricherPresence(entry.enricher, context, cache)
    const p2 = evaluateEnricherPresence(entry.enricher, context, cache)
    const p3 = evaluateEnricherPresence(entry.enricher, context, cache)

    await waitForMockCalls(execute, 1)
    expect(execute).toHaveBeenCalledTimes(1)

    deferred.resolve([{ t_0: false }])
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1).toEqual({ shouldRun: false, reason: 'miss_empty' })
    expect(r2).toEqual({ shouldRun: false, reason: 'miss_empty' })
    expect(r3).toEqual({ shouldRun: false, reason: 'miss_empty' })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('prevents stale cache writes via monotonic generation guard and evicts in-flight probes on invalidation', async () => {
    const cache = createMemoryCache()
    const firstQuery = createDeferred<Array<{ t_0: boolean }>>()
    const secondQuery = createDeferred<Array<{ t_0: boolean }>>()
    const execute = jest
      .fn()
      .mockImplementationOnce(() => firstQuery.promise)
      .mockImplementationOnce(() => secondQuery.promise)
    const context = createContext({ cache, execute })
    const entry = makeGuardedEntry({
      id: 'test.generation',
      presenceGuard: { tables: ['carrier_shipments'] },
    })

    const coldProbe = evaluateEnricherPresence(entry.enricher, context, cache)
    await waitForMockCalls(execute, 1)
    expect(execute).toHaveBeenCalledTimes(1)

    // In-process commit invalidates before the cold probe resolves.
    invalidateEnricherPresenceInProcess('carrier_shipments', 'tenant-1', 'org-1')

    // A post-commit read starts a fresh probe rather than joining the evicted promise.
    const postCommitProbe = evaluateEnricherPresence(entry.enricher, context, cache)
    await waitForMockCalls(execute, 2)
    expect(execute).toHaveBeenCalledTimes(2)

    firstQuery.resolve([{ t_0: false }])
    secondQuery.resolve([{ t_0: true }])

    const [r1, r2] = await Promise.all([coldProbe, postCommitProbe])
    expect(r1.shouldRun).toBe(false)
    expect(r2).toEqual({ shouldRun: true, reason: 'miss_present' })

    // Only the post-commit true flag is cached; the stale pre-commit false was skipped.
    const key = buildEnricherPresenceCacheKey('carrier_shipments', 'tenant-1', 'org-1')
    expect(cache.store.get(key)?.value).toBe(true)
  })

  it('closes async cache.set sealing race by deleting the key when generation advances mid-set', async () => {
    const cache = createMemoryCache()
    const setGate = createDeferred<void>()
    const key = buildEnricherPresenceCacheKey('carrier_shipments', 'tenant-1', 'org-1')
    cache.set.mockImplementationOnce(async (k: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => {
      await setGate.promise
      cache.store.set(k, { value, ttl: options?.ttl, tags: options?.tags, tenant: getCurrentCacheTenant() })
    })

    const execute = jest.fn(async () => [{ t_0: false }])
    const context = createContext({ cache, execute })
    const entry = makeGuardedEntry({
      id: 'test.async-seal-race',
      presenceGuard: { tables: ['carrier_shipments'] },
    })

    const probePromise = evaluateEnricherPresence(entry.enricher, context, cache)
    // Wait until cache.set has been invoked (after SQL returned false and pre-set check passed).
    while (cache.set.mock.calls.length === 0) {
      await Promise.resolve()
    }

    // Commit happens while cache.set is still awaiting async sealing.
    invalidateEnricherPresenceInProcess('carrier_shipments', 'tenant-1', 'org-1')
    await cache.delete(key)

    // Now cache.set finishes and writes stale false — post-set recheck must immediately delete it.
    setGate.resolve()
    await probePromise

    expect(cache.delete).toHaveBeenCalledTimes(2)
    expect(cache.store.has(key)).toBe(false)
  })

  it('prevents LRU eviction aliasing via monotonic evictionFloor', async () => {
    resetEnricherPresenceStateForTests({ maxGenerationEntries: 2 })
    const cache = createMemoryCache()
    const queryDeferred = createDeferred<Array<{ t_0: boolean }>>()
    const execute = jest.fn(() => queryDeferred.promise)
    const context = createContext({ cache, execute })
    const entry = makeGuardedEntry({
      id: 'test.eviction-floor',
      presenceGuard: { tables: ['carrier_shipments'] },
    })

    // Cold probe snapshots generation 0 for org-1.
    const probe = evaluateEnricherPresence(entry.enricher, context, cache)
    await waitForMockCalls(execute, 1)
    expect(execute).toHaveBeenCalledTimes(1)

    // Invalidate org-1 (gen=1), then evict org-1 by invalidating 2 other scopes (gen=2, gen=3 -> evictionFloor=1).
    invalidateEnricherPresenceInProcess('carrier_shipments', 'tenant-1', 'org-1')
    invalidateEnricherPresenceInProcess('carrier_shipments', 'tenant-1', 'org-2')
    invalidateEnricherPresenceInProcess('carrier_shipments', 'tenant-1', 'org-3')

    queryDeferred.resolve([{ t_0: false }])
    await probe

    // org-1's generation now reads as evictionFloor (1) !== startGen (0), so stale false MUST NOT be cached.
    const key = buildEnricherPresenceCacheKey('carrier_shipments', 'tenant-1', 'org-1')
    expect(cache.set).not.toHaveBeenCalled()
    expect(cache.store.has(key)).toBe(false)
  })

  it('handles when predicate returning false (keeps enrichedBy, skips emptyValue and probe) and throwing', async () => {
    const { metrics, errors } = installTelemetrySpy()
    const cache = createMemoryCache()
    const execute = jest.fn(async () => [{ t_0: false }])
    const context = createContext({ cache, execute })

    const disabledEntry = makeGuardedEntry({
      id: 'wms.sales-order-inventory',
      presenceGuard: {
        tables: ['wms_warehouses'],
        emptyValue: { _wms: { stockSummary: [] } },
        when: async () => false,
      },
    })

    const listRes = await applyResponseEnrichers([{ id: 'o-1' }], 'sales.order', context, [disabledEntry])
    expect(listRes.items).toEqual([{ id: 'o-1' }])
    expect(listRes._meta.enrichedBy).toEqual(['wms.sales-order-inventory'])
    expect(execute).not.toHaveBeenCalled()
    expect(disabledEntry.enricher.enrichMany).not.toHaveBeenCalled()
    expect(metrics).toContainEqual(
      expect.objectContaining({
        name: 'om.enricher.presence_guard',
        labels: { 'enricher.id': 'wms.sales-order-inventory', result: 'when_disabled' },
      }),
    )

    const throwingEntry = makeGuardedEntry({
      id: 'wms.throwing-when',
      fallback: { _wms: { degraded: true } },
      presenceGuard: {
        tables: ['wms_warehouses'],
        when: async () => {
          throw new Error('toggle service unavailable')
        },
      },
    })
    const errRes = await applyResponseEnricherToRecord({ id: 'o-2' }, 'sales.order', context, [throwingEntry])
    expect(errRes.record).toEqual({ id: 'o-2', _wms: { degraded: true } })
    expect(errRes._meta.enricherErrors).toEqual(['wms.throwing-when'])
    expect(errors).toContainEqual(
      expect.objectContaining({
        context: expect.objectContaining({ module: 'umes', code: 'umes.enricher_failed' }),
      }),
    )

    const criticalThrowingEntry = makeGuardedEntry({
      id: 'wms.critical-when',
      critical: true,
      presenceGuard: {
        tables: ['wms_warehouses'],
        when: async () => {
          throw new Error('critical toggle failure')
        },
      },
    })
    await expect(
      applyResponseEnrichers([{ id: 'o-3' }], 'sales.order', context, [criticalThrowingEntry]),
    ).rejects.toThrow('critical toggle failure')
  })

  it('preserves items.length === 0 parity: skips guarded enrichers while still invoking non-guarded enrichers', async () => {
    const cache = createMemoryCache()
    const execute = jest.fn(async () => [{ t_0: true }])
    const whenSpy = jest.fn(() => true)
    const context = createContext({ cache, execute })

    const guarded = makeGuardedEntry({
      id: 'test.guarded',
      presenceGuard: { tables: ['carrier_shipments'], when: whenSpy },
    })
    const unguarded = makeGuardedEntry({
      id: 'test.unguarded',
    })

    const res = await applyResponseEnrichers([], 'sales.order', context, [guarded, unguarded])
    expect(res.items).toEqual([])
    expect(res._meta.enrichedBy).toEqual(['test.guarded', 'test.unguarded'])
    expect(whenSpy).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(guarded.enricher.enrichMany).not.toHaveBeenCalled()
    expect(unguarded.enricher.enrichMany).toHaveBeenCalledTimes(1)
  })

  it('fails open on empty scope sentinels, invalid preFiltered declarations, cache errors, DB errors, and probe timeout', async () => {
    const { metrics, errors } = installTelemetrySpy()
    const baseEnricher = makeGuardedEntry({
      id: 'test.fail-open',
      presenceGuard: { tables: ['carrier_shipments'] },
    }).enricher

    // Empty tenant/org sentinels
    const emptyTenantCtx = createContext({ tenantId: '' })
    expect(await evaluateEnricherPresence(baseEnricher, emptyTenantCtx, createMemoryCache())).toEqual({
      shouldRun: true,
      reason: 'fail_open_scope',
    })
    const emptyOrgCtx = createContext({ organizationId: '' })
    expect(await evaluateEnricherPresence(baseEnricher, emptyOrgCtx, createMemoryCache())).toEqual({
      shouldRun: true,
      reason: 'fail_open_scope',
    })

    // Invalid preFiltered declaration
    const badTableEnricher = makeGuardedEntry({
      id: 'test.bad-table',
      presenceGuard: { tables: ['bad;table'] },
    }).enricher
    expect(await evaluateEnricherPresence(badTableEnricher, createContext(), createMemoryCache())).toEqual({
      shouldRun: true,
      reason: 'fail_open_invalid',
    })

    // Missing cache
    expect(await evaluateEnricherPresence(baseEnricher, createContext({ cache: null }), null)).toEqual({
      shouldRun: true,
      reason: 'fail_open_unavailable',
    })

    // Cache read error
    const failingReadCache = createMemoryCache()
    failingReadCache.get.mockRejectedValueOnce(new Error('redis read failed'))
    expect(await evaluateEnricherPresence(baseEnricher, createContext({ cache: failingReadCache }), failingReadCache)).toEqual({
      shouldRun: true,
      reason: 'fail_open_cache_error',
    })
    expect(errors).toContainEqual(
      expect.objectContaining({
        context: expect.objectContaining({ module: 'umes', code: 'umes.presence_cache_read_failed' }),
      }),
    )

    // SQL query error (e.g. 42P01 undefined table)
    const failingExecute = jest.fn(async () => {
      throw Object.assign(new Error('relation does not exist'), { code: '42P01' })
    })
    expect(
      await evaluateEnricherPresence(baseEnricher, createContext({ execute: failingExecute }), createMemoryCache()),
    ).toEqual({
      shouldRun: true,
      reason: 'fail_open_query_error',
    })
    expect(errors).toContainEqual(
      expect.objectContaining({
        context: expect.objectContaining({ module: 'umes', code: 'umes.presence_query_failed' }),
      }),
    )

    // Cache write error does not fail the read
    const failingWriteCache = createMemoryCache()
    failingWriteCache.set.mockRejectedValueOnce(new Error('redis write failed'))
    const emptyExecute = jest.fn(async () => [{ t_0: false }])
    expect(
      await evaluateEnricherPresence(
        baseEnricher,
        createContext({ cache: failingWriteCache, execute: emptyExecute }),
        failingWriteCache,
      ),
    ).toEqual({
      shouldRun: false,
      reason: 'miss_empty',
    })
    expect(errors).toContainEqual(
      expect.objectContaining({
        context: expect.objectContaining({ module: 'umes', code: 'umes.presence_cache_write_failed' }),
      }),
    )

    // Probe timeout (capped at Math.min(enricher.timeout, 500))
    jest.useFakeTimers()
    const hangingExecute = jest.fn(() => new Promise(() => {}))
    const fastTimeoutEnricher = makeGuardedEntry({
      id: 'test.timeout',
      timeout: 120,
      presenceGuard: { tables: ['carrier_shipments'] },
    })
    const timedPromise = applyResponseEnrichers(
      [{ id: 'r-1' }],
      'sales.order',
      createContext({ execute: hangingExecute }),
      [fastTimeoutEnricher],
    )
    await jest.advanceTimersByTimeAsync(125)
    const timedResult = await timedPromise
    expect(timedResult.items).toEqual([{ id: 'r-1', _mod: { hydrated: true } }])
    expect(errors).toContainEqual(
      expect.objectContaining({
        context: expect.objectContaining({ module: 'umes', code: 'umes.presence_probe_timeout' }),
      }),
    )
    expect(metrics).toContainEqual(
      expect.objectContaining({
        name: 'om.enricher.presence_guard',
        labels: { 'enricher.id': 'test.timeout', result: 'fail_open' },
      }),
    )
    // Verify no metric emits tenantId or organizationId labels.
    for (const metric of metrics) {
      expect(metric.labels).not.toHaveProperty('tenantId')
      expect(metric.labels).not.toHaveProperty('organizationId')
      expect(metric.labels).not.toHaveProperty('tenant.id')
      expect(metric.labels).not.toHaveProperty('organization.id')
    }
  })

  it('remains browser-safe when the cache tenant storage symbol is absent', async () => {
    const cacheTenantKey = Symbol.for('@open-mercato/cache/tenant-context')
    const globals = globalThis as Record<symbol, unknown>
    const previousStorage = globals[cacheTenantKey]
    delete globals[cacheTenantKey]
    try {
      const enricher = makeGuardedEntry({
        id: 'test.browser-safe',
        presenceGuard: { tables: ['carrier_shipments'] },
      }).enricher
      const cache = createMemoryCache()
      const execute = jest.fn(async () => [{ t_0: false }])
      const result = await evaluateEnricherPresence(
        enricher,
        createContext({ cache, execute }),
        cache,
      )
      expect(result).toEqual({ shouldRun: false, reason: 'miss_empty' })
      expect(cache.set).toHaveBeenCalledTimes(1)
    } finally {
      if (previousStorage !== undefined) {
        globals[cacheTenantKey] = previousStorage
      }
    }
  })
})
