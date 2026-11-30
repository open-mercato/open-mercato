import { describeCacheSelection, getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/cache'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { DatabaseUsageInventory } from '../inventory'
import {
  createDatabaseUsageService,
  DatabaseUsageCooldownError,
  DatabaseUsageRefreshDisabledError,
  DatabaseUsageUnavailableError,
  resetDatabaseUsageRuntimeStateForTests,
  type DatabaseUsageCacheLike,
} from '../snapshotService'
import type { DatabaseUsageSnapshot } from '../types'

jest.mock('@open-mercato/cache', () => ({
  ...jest.requireActual('@open-mercato/cache'),
  describeCacheSelection: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/db/advisoryLock')

function createMemoryCache(): DatabaseUsageCacheLike {
  const store = new Map<string, unknown>()
  return {
    async get<T>(key: string): Promise<T | null> {
      return (store.has(key) ? store.get(key) : null) as T | null
    },
    async set<T>(key: string, value: T): Promise<void> {
      store.set(key, value)
    },
    async delete(key: string): Promise<void> {
      store.delete(key)
    },
  }
}

function makeInventory(fingerprint: string): DatabaseUsageInventory {
  return {
    fingerprint,
    enabledModuleCount: 1,
    relations: [],
    ambiguousOwnershipCount: 0,
    unsupportedRelationCount: 0,
    rollingOwnershipFallback: false,
  }
}

function makeSnapshot(collectedAtMs: number, fingerprint: string, databaseBytes = '4096'): DatabaseUsageSnapshot {
  return {
    version: 1,
    deploymentId: 'dep-test',
    inventoryFingerprint: fingerprint,
    collectedAt: new Date(collectedAtMs).toISOString(),
    databaseBytes,
    trackedBytes: '2048',
    trackedEstimatedRows: '42',
    trackedEstimateQuality: 'live_stats',
    coverage: {
      status: 'complete',
      enabledModuleCount: 1,
      attributedEntityCount: 1,
      physicalNodeCount: 1,
      physicalNodeCap: 2000,
      truncatedAtCap: false,
      missingRelationCount: 0,
      ambiguousOwnershipCount: 0,
      unsupportedRelationCount: 0,
      unknownEstimateCount: 0,
      rollingOwnershipFallback: false,
    },
    entities: [
      {
        id: 'ent_aaaaaaaaaaaaaaaaaaaaaaaa',
        canonicalId: 'audit_logs.AccessLog@public.access_logs',
        entityName: 'audit_logs.AccessLog',
        displayLabel: 'Access Log',
        moduleId: 'audit_logs',
        moduleLabel: 'Audit Logs',
        ownerClaims: ['audit_logs'],
        aliases: [],
        schemaName: 'public',
        tableName: 'access_logs',
        qualifiedName: 'public.access_logs',
        oid: 101,
        isPartitioned: false,
        partitionCount: 0,
        tableBytes: '1024',
        indexBytes: '1024',
        totalBytes: '2048',
        estimatedRows: '42',
        estimateQuality: 'live_stats',
        missingRelation: false,
        source: 'package',
      },
    ],
    modules: [
      {
        id: 'audit_logs',
        label: 'Audit Logs',
        entityCount: 1,
        totalBytes: '2048',
        estimatedRows: '42',
        estimateQuality: 'live_stats',
      },
    ],
  }
}

const mockEm = {
  config: { getClientUrl: () => 'postgres://localhost:5432/test_db' },
} as unknown as EntityManager

describe('createDatabaseUsageService', () => {
  beforeEach(() => {
    resetDatabaseUsageRuntimeStateForTests()
  })

  it('reuses cached fresh snapshots within 5m and invalidates when inventory fingerprint changes', async () => {
    const cache = createMemoryCache()
    let nowMs = 1_700_000_000_000
    let fingerprint = 'fp-v1'
    let collectCount = 0

    const service = createDatabaseUsageService({
      em: mockEm,
      cache,
      useAdvisoryLock: false,
      now: () => nowMs,
      buildInventory: () => makeInventory(fingerprint),
      collectSnapshot: async () => {
        collectCount += 1
        return makeSnapshot(nowMs, fingerprint)
      },
    })

    const first = await service.getOverview({ metric: 'size', q: '', module: '', page: 1, pageSize: 50 })
    expect(first.freshness).toBe('fresh')
    expect(collectCount).toBe(1)

    nowMs += 2 * 60 * 1000
    const second = await service.getOverview({ metric: 'size', q: '', module: '', page: 1, pageSize: 50 })
    expect(second.freshness).toBe('fresh')
    expect(second.ageSeconds).toBe(120)
    expect(collectCount).toBe(1)

    // Inventory changes -> previous cache entry ignored
    fingerprint = 'fp-v2'
    await service.getOverview({ metric: 'size', q: '', module: '', page: 1, pageSize: 50 })
    expect(collectCount).toBe(2)
  })

  it('falls back to stale snapshot up to 30m on failure and returns unavailable after 30m', async () => {
    const cache = createMemoryCache()
    let nowMs = 1_700_000_000_000
    let shouldFail = false

    const service = createDatabaseUsageService({
      em: mockEm,
      cache,
      useAdvisoryLock: false,
      now: () => nowMs,
      buildInventory: () => makeInventory('fp-stale'),
      collectSnapshot: async () => {
        if (shouldFail) throw new Error('statement timeout')
        return makeSnapshot(nowMs, 'fp-stale')
      },
    })

    await service.getOverview({ metric: 'size', q: '', module: '', page: 1, pageSize: 50 })

    // 10 minutes later, collector fails -> serve stale
    nowMs += 10 * 60 * 1000
    shouldFail = true
    const stale = await service.getOverview({ metric: 'size', q: '', module: '', page: 1, pageSize: 50 })
    expect(stale.freshness).toBe('stale')
    expect(stale.ageSeconds).toBe(600)

    // 31 minutes after initial collection -> unavailable
    nowMs += 21 * 60 * 1000
    await expect(
      service.getOverview({ metric: 'size', q: '', module: '', page: 1, pageSize: 50 }),
    ).rejects.toBeInstanceOf(DatabaseUsageUnavailableError)
  })

  it('coalesces concurrent collections and enforces 1m refresh cooldown', async () => {
    const cache = createMemoryCache()
    let nowMs = 1_700_000_000_000
    let collectCount = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const service = createDatabaseUsageService({
      em: mockEm,
      cache,
      useAdvisoryLock: false,
      now: () => nowMs,
      buildInventory: () => makeInventory('fp-coalesce'),
      collectSnapshot: async () => {
        collectCount += 1
        await gate
        return makeSnapshot(nowMs, 'fp-coalesce')
      },
    })

    const p1 = service.refresh()
    const p2 = service.refresh()
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(collectCount).toBe(1)
    expect(r1.coalesced || r2.coalesced).toBe(true)

    // Inside cooldown -> 429 error with Retry-After
    nowMs += 20_000
    await expect(service.refresh()).rejects.toBeInstanceOf(DatabaseUsageCooldownError)
  })

  it.each([
    { kind: 'stock', strategy: 'sqlite', placement: 'local' },
    { kind: 'provider', id: 'example/local-cache', placement: 'local' },
  ] as const)('disables forced refresh for a local cache in a multi-replica deployment (%j)', async (selection) => {
    jest.mocked(describeCacheSelection).mockReturnValue(selection)
    const collectSnapshot = jest.fn()
    const service = createDatabaseUsageService({
      em: mockEm,
      cache: { ...createMemoryCache(), healthcheck: jest.fn() },
      env: { OM_MULTI_REPLICA: 'true' },
      buildInventory: () => makeInventory('fp-mr'),
      collectSnapshot,
    })

    await expect(service.refresh()).rejects.toBeInstanceOf(DatabaseUsageRefreshDisabledError)
    expect(collectSnapshot).not.toHaveBeenCalled()
  })

  it('enforces a shared cooldown across two services and tenant cache scopes', async () => {
    jest.mocked(describeCacheSelection).mockReturnValue({ kind: 'provider', id: 'example/shared-cache', placement: 'shared' })
    let lockQueue: Promise<unknown> = Promise.resolve()
    jest.mocked(withAdvisoryXactLock).mockImplementation((_em, _key, collect) => {
      const result = lockQueue.then(() => collect(mockEm))
      lockQueue = result.catch(() => {})
      return result
    })

    const sharedCache = { ...createMemoryCache(), healthcheck: jest.fn(async () => {}) }
    const cache = {
      ...sharedCache,
      get<T>(key: string) {
        expect(getCurrentCacheTenant()).toBeNull()
        return sharedCache.get<T>(key)
      },
      set<T>(key: string, value: T, options?: { ttl?: number; tags?: string[] }) {
        expect(getCurrentCacheTenant()).toBeNull()
        return sharedCache.set(key, value, options)
      },
    }
    let nowMs = 1_700_000_000_000
    const collectSnapshot = jest.fn(async () => {
      nowMs += 2000
      return makeSnapshot(nowMs, 'fp-shared')
    })
    const options = {
      em: mockEm,
      cache,
      env: { OM_MULTI_REPLICA: 'true' },
      now: () => nowMs,
      buildInventory: () => makeInventory('fp-shared'),
      collectSnapshot,
    }
    const first = createDatabaseUsageService(options)
    const second = createDatabaseUsageService(options)

    const results = await Promise.allSettled([
      runWithCacheTenant('tenant-one', () => first.refresh()),
      runWithCacheTenant('tenant-two', () => second.refresh()),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results).toContainEqual({ status: 'rejected', reason: expect.any(DatabaseUsageCooldownError) })
    expect(collectSnapshot).toHaveBeenCalledTimes(1)
    resetDatabaseUsageRuntimeStateForTests()
    nowMs += 59_000
    await expect(second.refresh()).rejects.toBeInstanceOf(DatabaseUsageCooldownError)
    expect(collectSnapshot).toHaveBeenCalledTimes(1)
  })

  it('does not collect if the shared cooldown marker cannot be stored', async () => {
    jest.mocked(describeCacheSelection).mockReturnValue({ kind: 'stock', strategy: 'redis', placement: 'shared' })
    jest.mocked(withAdvisoryXactLock).mockImplementation((em, _key, collect) => collect(em))
    const collectSnapshot = jest.fn()
    const service = createDatabaseUsageService({
      em: mockEm,
      cache: {
        ...createMemoryCache(),
        healthcheck: jest.fn(async () => {}),
        set: jest.fn().mockRejectedValue(new Error('Cache unavailable')),
      },
      env: { OM_MULTI_REPLICA: 'true' },
      buildInventory: () => makeInventory('fp-shared'),
      collectSnapshot,
    })

    await expect(service.refresh()).rejects.toBeInstanceOf(DatabaseUsageRefreshDisabledError)
    expect(collectSnapshot).not.toHaveBeenCalled()
  })

  it('returns null for unknown entity IDs and resolves valid IDs from snapshot', async () => {
    const service = createDatabaseUsageService({
      em: mockEm,
      cache: createMemoryCache(),
      useAdvisoryLock: false,
      buildInventory: () => makeInventory('fp-detail'),
      collectSnapshot: async () => makeSnapshot(Date.now(), 'fp-detail'),
    })

    await expect(service.getEntityDetail('ent_bbbbbbbbbbbbbbbbbbbbbbbb')).resolves.toBeNull()
    const detail = await service.getEntityDetail('ent_aaaaaaaaaaaaaaaaaaaaaaaa')
    expect(detail?.entity.tableName).toBe('access_logs')
    expect(detail?.retention.status).toBe('unsupported')
  })
})
