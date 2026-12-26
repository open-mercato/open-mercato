import type { ChangeSet, FlushEventArgs } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getCurrentCacheTenant } from '@open-mercato/cache'
import { transactionCommitSubscriber } from '../../db/afterCommit'
import { runWithRequestScopeContainer } from '../../di/request-scope'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricEvent,
  type TelemetryRuntime,
} from '../../telemetry/runtime'
import {
  buildEnricherPresenceCacheKey,
  evaluateEnricherPresence,
  resetEnricherPresenceStateForTests,
  type PresenceCacheLike,
} from '../enricher-presence'
import {
  enricherPresenceSubscriber,
  registerEnricherPresenceSubscriber,
  resetEnricherPresenceSubscriberStateForTests,
  setEnricherPresenceDefaultCache,
} from '../enricher-presence-subscriber'
import { registerResponseEnrichers } from '../enricher-registry'

function createMockCache() {
  const deleted: Array<{ key: string; tenant: string | null }> = []
  const store = new Map<string, unknown>()
  const cache: PresenceCacheLike & {
    get: jest.Mock
    set: jest.Mock
    delete: jest.Mock
    deleted: typeof deleted
    store: typeof store
  } = {
    deleted,
    store,
    get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value)
    }),
    delete: jest.fn(async (key: string) => {
      deleted.push({ key, tenant: getCurrentCacheTenant() })
      store.delete(key)
    }),
  }
  return cache
}

function makeMockEm(options?: {
  transaction?: Record<string, unknown> | null
  eventSubscribers?: Set<unknown>
}) {
  const subscribers = options?.eventSubscribers ?? new Set<unknown>()
  const eventManager = {
    getSubscribers: () => subscribers,
    registerSubscriber: (sub: unknown) => {
      subscribers.add(sub)
    },
  }
  const em = {
    getContext: () => em,
    getTransactionContext: () => options?.transaction ?? null,
    getEventManager: () => eventManager,
  }
  return { em: em as unknown as EntityManager, eventManager, subscribers }
}

function makeFlushArgs(em: EntityManager, changeSets: Array<Partial<ChangeSet<any>>>): FlushEventArgs {
  return {
    em,
    uow: {
      getChangeSets: () => changeSets,
    },
  } as unknown as FlushEventArgs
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
  resetEnricherPresenceSubscriberStateForTests()
  resetTelemetryRuntime()
  registerResponseEnrichers([
    {
      moduleId: 'shipping_carriers',
      enrichers: [
        {
          id: 'shipping_carriers.sales-shipment-carrier',
          targetEntity: 'sales.shipment',
          presenceGuard: { tables: ['carrier_shipments'] },
          enrichOne: async (r) => r,
        },
      ],
    },
  ])
})

afterEach(() => {
  registerResponseEnrichers([])
  resetEnricherPresenceStateForTests()
  resetEnricherPresenceSubscriberStateForTests()
  resetTelemetryRuntime()
})

describe('enricherPresenceSubscriber', () => {
  it('ignores non-watched tables in O(1) without touching cache', async () => {
    const cache = createMockCache()
    setEnricherPresenceDefaultCache(cache)
    const { em } = makeMockEm()

    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(em, [
        {
          type: 'create' as any,
          meta: { tableName: 'sales_orders' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: {},
        },
      ]),
    )

    expect(cache.delete).not.toHaveBeenCalled()
  })

  it('invalidates watched tables on CREATE, DELETE, soft-delete UPDATE, restore UPDATE, and org/tenant move', async () => {
    const cache = createMockCache()
    setEnricherPresenceDefaultCache(cache)
    const { em } = makeMockEm()

    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(em, [
        {
          type: 'create' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: { id: 's-1' },
        },
      ]),
    )
    expect(cache.deleted).toEqual([
      {
        key: buildEnricherPresenceCacheKey('carrier_shipments', 'tenant-1', 'org-1'),
        tenant: 'tenant-1',
      },
    ])

    cache.deleted.length = 0
    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(em, [
        {
          type: 'update' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-2', deletedAt: null },
          originalEntity: { tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
          payload: { organization_id: 'org-2' },
        },
      ]),
    )
    expect(cache.deleted.map((entry) => entry.key).sort()).toEqual([
      buildEnricherPresenceCacheKey('carrier_shipments', 'tenant-1', 'org-1'),
      buildEnricherPresenceCacheKey('carrier_shipments', 'tenant-1', 'org-2'),
    ])

    cache.deleted.length = 0
    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(em, [
        {
          type: 'update' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: new Date() },
          payload: { deleted_at: new Date() },
        },
      ]),
    )
    expect(cache.deleted).toHaveLength(1)

    cache.deleted.length = 0
    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(em, [
        {
          type: 'delete' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: {},
        },
      ]),
    )
    expect(cache.deleted).toHaveLength(1)
  })

  it('ignores non-lifecycle UPDATEs and deduplicates bulk flushes per (table, tenant, org)', async () => {
    const cache = createMockCache()
    setEnricherPresenceDefaultCache(cache)
    const { em } = makeMockEm()

    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(em, [
        {
          type: 'update' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: { unified_status: 'in_transit' },
        },
      ]),
    )
    expect(cache.delete).not.toHaveBeenCalled()

    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(em, [
        {
          type: 'create' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: { id: 's-1' },
        },
        {
          type: 'create' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: { id: 's-2' },
        },
        {
          type: 'create' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-2' },
          payload: { id: 's-3' },
        },
      ]),
    )
    expect(cache.delete).toHaveBeenCalledTimes(2)
  })

  it('defers invalidation until transaction commit and drops it on rollback', async () => {
    const cache = createMockCache()
    setEnricherPresenceDefaultCache(cache)

    // Rollback case
    const rolledBackTx = { id: 'tx-rollback' }
    const { em: emRollback } = makeMockEm({ transaction: rolledBackTx })
    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(emRollback, [
        {
          type: 'create' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: {},
        },
      ]),
    )
    expect(cache.delete).not.toHaveBeenCalled()
    await transactionCommitSubscriber.afterTransactionRollback!({ em: emRollback, transaction: rolledBackTx } as any)
    expect(cache.delete).not.toHaveBeenCalled()

    // Commit case
    const committedTx = { id: 'tx-commit' }
    const { em: emCommit } = makeMockEm({ transaction: committedTx })
    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(emCommit, [
        {
          type: 'create' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: {},
        },
      ]),
    )
    expect(cache.delete).not.toHaveBeenCalled()
    await transactionCommitSubscriber.afterTransactionCommit!({ em: emCommit, transaction: committedTx } as any)
    expect(cache.delete).toHaveBeenCalledTimes(1)
  })

  it('resolves cache in priority order: explicit > request-scope > default, and records metric when unavailable', async () => {
    const { metrics } = installTelemetrySpy()
    const explicitCache = createMockCache()
    const requestCache = createMockCache()
    const defaultCache = createMockCache()
    const { em } = makeMockEm()

    // 1. Unavailable cache -> records invalidate_unavailable metric, never throws
    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(em, [
        {
          type: 'create' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: {},
        },
      ]),
    )
    expect(metrics).toContainEqual(
      expect.objectContaining({
        name: 'om.enricher.presence_guard',
        labels: { 'enricher.id': '__subscriber__', result: 'invalidate_unavailable' },
      }),
    )

    // 2. Request-scope container wins over default cache
    setEnricherPresenceDefaultCache(defaultCache)
    await runWithRequestScopeContainer(
      {
        resolve: (token: string) => (token === 'cache' ? requestCache : undefined) as any,
      },
      async () => {
        await enricherPresenceSubscriber.afterFlush!(
          makeFlushArgs(em, [
            {
              type: 'create' as any,
              meta: { tableName: 'carrier_shipments' } as any,
              entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
              payload: {},
            },
          ]),
        )
      },
    )
    expect(requestCache.delete).toHaveBeenCalledTimes(1)
    expect(defaultCache.delete).not.toHaveBeenCalled()

    // 3. Explicit cache bound via registerEnricherPresenceSubscriber wins over both
    registerEnricherPresenceSubscriber(em, explicitCache)
    await runWithRequestScopeContainer(
      {
        resolve: (token: string) => (token === 'cache' ? requestCache : undefined) as any,
      },
      async () => {
        await enricherPresenceSubscriber.afterFlush!(
          makeFlushArgs(em, [
            {
              type: 'create' as any,
              meta: { tableName: 'carrier_shipments' } as any,
              entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
              payload: {},
            },
          ]),
        )
      },
    )
    expect(explicitCache.delete).toHaveBeenCalledTimes(1)
    expect(requestCache.delete).toHaveBeenCalledTimes(1)
  })

  it('catches errors in whole-body afterFlush (e.g. untracked savepoint) and cache.delete without failing flush', async () => {
    const { errors } = installTelemetrySpy()
    const cache = createMockCache()
    setEnricherPresenceDefaultCache(cache)

    // Untracked savepoint causes deferAfterTransactionCommit to throw synchronously.
    const { em: savepointEm } = makeMockEm({ transaction: { savepointName: 'sp_untracked' } })
    await expect(
      enricherPresenceSubscriber.afterFlush!(
        makeFlushArgs(savepointEm, [
          {
            type: 'create' as any,
            meta: { tableName: 'carrier_shipments' } as any,
            entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
            payload: {},
          },
        ]),
      ),
    ).resolves.toBeUndefined()
    expect(errors).toContainEqual(
      expect.objectContaining({
        context: expect.objectContaining({ module: 'umes', code: 'umes.presence_cache_invalidate_failed' }),
      }),
    )

    // cache.delete throwing never rejects the commit callback.
    cache.delete.mockRejectedValueOnce(new Error('redis down'))
    const { em: plainEm } = makeMockEm()
    await expect(
      enricherPresenceSubscriber.afterFlush!(
        makeFlushArgs(plainEm, [
          {
            type: 'create' as any,
            meta: { tableName: 'carrier_shipments' } as any,
            entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
            payload: {},
          },
        ]),
      ),
    ).resolves.toBeUndefined()
    expect(errors.length).toBeGreaterThanOrEqual(2)
  })

  it('bumps in-process generation so a subsequent probe re-reads fresh state immediately', async () => {
    const cache = createMockCache()
    setEnricherPresenceDefaultCache(cache)
    const { em } = makeMockEm()

    let exists = false
    const execute = jest.fn(async () => [{ t_0: exists }])
    const enricher = {
      id: 'shipping_carriers.sales-shipment-carrier',
      targetEntity: 'sales.shipment',
      presenceGuard: { tables: ['carrier_shipments'] },
      enrichOne: async (r: Record<string, unknown>) => r,
    }
    const ctx = {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'u-1',
      em: { getConnection: () => ({ execute }) },
      container: { resolve: () => cache },
    }

    expect(await evaluateEnricherPresence(enricher, ctx, cache)).toEqual({
      shouldRun: false,
      reason: 'miss_empty',
    })
    expect(await evaluateEnricherPresence(enricher, ctx, cache)).toEqual({
      shouldRun: false,
      reason: 'hit_empty',
    })

    exists = true
    await enricherPresenceSubscriber.afterFlush!(
      makeFlushArgs(em, [
        {
          type: 'create' as any,
          meta: { tableName: 'carrier_shipments' } as any,
          entity: { tenantId: 'tenant-1', organizationId: 'org-1' },
          payload: {},
        },
      ]),
    )

    expect(await evaluateEnricherPresence(enricher, ctx, cache)).toEqual({
      shouldRun: true,
      reason: 'miss_present',
    })
    expect(execute).toHaveBeenCalledTimes(2)
  })
})
