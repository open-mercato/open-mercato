import { type EntityManager, LockMode, MetadataStorage } from '@mikro-orm/core'
import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ModuleConfig } from '../../data/entities'
import { createModuleConfigService } from '../module-config-service'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'

type Row = {
  id: string
  moduleId: string
  name: string
  valueJson: unknown
  tenantId: string | null
  organizationId: string | null
  createdAt: Date
  updatedAt: Date
}

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    const current = (row as Record<string, unknown>)[key]
    if (value && typeof value === 'object' && '$in' in (value as Record<string, unknown>)) {
      return (value as { $in: unknown[] }).$in.includes(current)
    }
    return value === null ? current === null || current === undefined : current === value
  })
}

function createFakeEm() {
  const rows: Row[] = []
  let seq = 0
  const findCalls: Array<Record<string, unknown>> = []
  const findOneCalls: Array<Record<string, unknown>> = []
  const repo = {
    async findOne(where: Record<string, unknown>): Promise<Row | null> {
      findOneCalls.push(where)
      return rows.find((row) => matches(row, where)) ?? null
    },
    async find(where: Record<string, unknown>): Promise<Row[]> {
      findCalls.push(where)
      return rows.filter((row) => matches(row, where))
    },
    create(data: Partial<Row>): Row {
      const now = new Date()
      return {
        id: `row-${seq++}`,
        moduleId: data.moduleId!,
        name: data.name!,
        valueJson: data.valueJson ?? null,
        tenantId: data.tenantId ?? null,
        organizationId: data.organizationId ?? null,
        createdAt: data.createdAt ?? now,
        updatedAt: data.updatedAt ?? now,
      }
    },
  }
  return {
    rows,
    findCalls,
    findOneCalls,
    em: {
      getRepository: () => repo,
      persist: (entity: Row) => {
        rows.push(entity)
      },
      flush: async () => {},
    },
  }
}

function createFakeCache() {
  const store = new Map<string, unknown>()
  return {
    keys: () => [...store.keys()],
    cache: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        store.set(key, value)
      },
      delete: async (key: string) => {
        store.delete(key)
      },
      deleteByTags: async () => {
        store.clear()
      },
    },
  }
}

function createContainer(cacheOverride?: unknown) {
  const { em, rows, findCalls, findOneCalls } = createFakeEm()
  const { cache: fakeCache, keys } = createFakeCache()
  const cache = cacheOverride ?? fakeCache
  const container = {
    resolve: (token: string) => {
      if (token === 'em') return em
      if (token === 'cache') return cache
      throw new Error(`unknown token ${token}`)
    },
  } as unknown as AppContainer
  return { container, rows, cacheKeys: keys, findCalls, findOneCalls }
}

const TENANT_A = '11111111-1111-1111-1111-111111111111'
const TENANT_B = '22222222-2222-2222-2222-222222222222'

describe('ModuleConfigService tenant scoping', () => {
  it('advances the version even when consecutive writes share a clock tick', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-11-01T00:00:00.000Z'))
    try {
      const { container } = createContainer()
      const service = createModuleConfigService(container)
      const first = await service.setValue('notifications', 'delivery_strategies', { enabled: true }, { tenantId: TENANT_A })
      const second = await service.setValue('notifications', 'delivery_strategies', { enabled: false }, { tenantId: TENANT_A })
      const third = await service.setValue('notifications', 'delivery_strategies', { enabled: true }, { tenantId: TENANT_A })
      expect(Date.parse(second!.updatedAt)).toBe(Date.parse(first!.updatedAt) + 1)
      expect(Date.parse(third!.updatedAt)).toBe(Date.parse(second!.updatedAt) + 1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('resolves scoped -> global -> null', async () => {
    const { container } = createContainer()
    const service = createModuleConfigService(container)

    expect(await service.getRecord('vector', 'embedding_config', { tenantId: TENANT_A })).toBeNull()

    await service.setValue('vector', 'embedding_config', { provider: 'instance' })
    const inherited = await service.getRecord('vector', 'embedding_config', { tenantId: TENANT_A })
    expect(inherited?.value).toEqual({ provider: 'instance' })
    expect(inherited?.source).toBe('instance')

    await service.setValue('vector', 'embedding_config', { provider: 'tenant-a' }, { tenantId: TENANT_A })
    const scoped = await service.getRecord('vector', 'embedding_config', { tenantId: TENANT_A })
    expect(scoped?.value).toEqual({ provider: 'tenant-a' })
    expect(scoped?.source).toBe('tenant')
  })

  it('isolates scoped writes between tenants and the global row', async () => {
    const { container, rows } = createContainer()
    const service = createModuleConfigService(container)

    await service.setValue('vector', 'embedding_config', { provider: 'global' })
    await service.setValue('vector', 'embedding_config', { provider: 'tenant-a' }, { tenantId: TENANT_A })

    const tenantB = await service.getRecord('vector', 'embedding_config', { tenantId: TENANT_B })
    expect(tenantB?.value).toEqual({ provider: 'global' })
    expect(tenantB?.source).toBe('instance')

    const global = await service.getRecord('vector', 'embedding_config')
    expect(global?.value).toEqual({ provider: 'global' })

    expect(rows).toHaveLength(2)
    expect(rows.filter((row) => row.tenantId === null)).toHaveLength(1)
  })

  it('keeps the no-scope path on the global row (BC)', async () => {
    const { container, rows } = createContainer()
    const service = createModuleConfigService(container)

    const written = await service.setValue('search', 'global_search_strategies', ['fulltext'])
    expect(written?.tenantId).toBeNull()
    expect(await service.getValue('search', 'global_search_strategies')).toEqual(['fulltext'])
    expect(rows).toHaveLength(1)
  })

  it('uses scope-aware cache keys', async () => {
    const { container, cacheKeys } = createContainer()
    const service = createModuleConfigService(container)

    await service.setValue('vector', 'embedding_config', { provider: 'global' })
    await service.getRecord('vector', 'embedding_config')
    await service.setValue('vector', 'embedding_config', { provider: 'tenant-a' }, { tenantId: TENANT_A })

    expect(cacheKeys()).toContain('module-config:v3:vector:embedding_config:global')
    expect(cacheKeys()).toContain(`module-config:v3:vector:embedding_config:${TENANT_A}`)
  })

  it('restoreDefaults seeds only the global row', async () => {
    const { container, rows } = createContainer()
    const service = createModuleConfigService(container)

    await service.restoreDefaults([{ moduleId: 'vector', name: 'embedding_config', value: { provider: 'default' } }])
    expect(rows).toHaveLength(1)
    expect(rows[0].tenantId).toBeNull()
    expect(await service.getValue('vector', 'embedding_config')).toEqual({ provider: 'default' })
  })
})

describe('ModuleConfigService cache scope', () => {
  function createTenantAwareContainer() {
    const cache = createCacheService({ strategy: 'memory' })
    const setup = createContainer(cache)
    return { ...setup, cache, service: createModuleConfigService(setup.container) }
  }

  it('lets a reader in the global cache scope see a write made in a tenant scope', async () => {
    const { service } = createTenantAwareContainer()

    await runWithCacheTenant(null, () =>
      service.getRecord('agent_orchestrator', 'otel_export', { tenantId: TENANT_A }),
    )
    await runWithCacheTenant(TENANT_A, () =>
      service.setValue('agent_orchestrator', 'otel_export', { enabled: true }, { tenantId: TENANT_A }),
    )

    const fromWorker = await runWithCacheTenant(null, () =>
      service.getValue('agent_orchestrator', 'otel_export', { scope: { tenantId: TENANT_A } }),
    )
    expect(fromWorker).toEqual({ enabled: true })
  })

  it('lets a reader in a tenant scope see a write made in the global scope', async () => {
    const { service } = createTenantAwareContainer()

    await service.setValue('agent_orchestrator', 'otel_export', { enabled: true }, { tenantId: TENANT_A })
    await runWithCacheTenant(TENANT_A, () =>
      service.getRecord('agent_orchestrator', 'otel_export', { tenantId: TENANT_A }),
    )
    await runWithCacheTenant(null, () =>
      service.setValue('agent_orchestrator', 'otel_export', { enabled: false }, { tenantId: TENANT_A }),
    )

    const fromRoute = await runWithCacheTenant(TENANT_A, () =>
      service.getValue('agent_orchestrator', 'otel_export', { scope: { tenantId: TENANT_A } }),
    )
    expect(fromRoute).toEqual({ enabled: false })
  })

  it('refreshes tenant reads that fell back to the global row when the global row changes', async () => {
    const { service } = createTenantAwareContainer()

    await service.setValue('agent_orchestrator', 'trace_policy', { level: 'metadata' })
    const inherited = await runWithCacheTenant(TENANT_A, () =>
      service.getRecord('agent_orchestrator', 'trace_policy', { tenantId: TENANT_A }),
    )
    expect(inherited?.source).toBe('instance')

    await runWithCacheTenant(TENANT_B, () => service.setValue('agent_orchestrator', 'trace_policy', { level: 'full' }))

    const refreshed = await runWithCacheTenant(TENANT_A, () =>
      service.getValue('agent_orchestrator', 'trace_policy', { scope: { tenantId: TENANT_A } }),
    )
    expect(refreshed).toEqual({ level: 'full' })
  })

  it('invalidation reaches entries cached from both the tenant and the global scope', async () => {
    const { service, rows, cache } = createTenantAwareContainer()

    await service.setValue('agent_orchestrator', 'otel_export', { enabled: true }, { tenantId: TENANT_A })
    await service.setValue('agent_orchestrator', 'trace_policy', { level: 'metadata' })
    await runWithCacheTenant(null, () =>
      service.getRecord('agent_orchestrator', 'otel_export', { tenantId: TENANT_A }),
    )
    await runWithCacheTenant(TENANT_A, () =>
      service.getRecord('agent_orchestrator', 'otel_export', { tenantId: TENANT_A }),
    )

    for (const row of rows) row.valueJson = { changed: row.name }

    await runWithCacheTenant(null, () => service.invalidate('agent_orchestrator', 'otel_export', { tenantId: TENANT_A }))
    expect(
      await runWithCacheTenant(TENANT_A, () =>
        service.getValue('agent_orchestrator', 'otel_export', { scope: { tenantId: TENANT_A } }),
      ),
    ).toEqual({ changed: 'otel_export' })

    await runWithCacheTenant(TENANT_A, () => service.invalidate('agent_orchestrator', undefined, { tenantId: TENANT_A }))
    expect(await runWithCacheTenant(null, () => service.getValue('agent_orchestrator', 'trace_policy'))).toEqual({
      changed: 'trace_policy',
    })
    expect(await runWithCacheTenant(null, () => cache.keys())).toEqual(
      expect.arrayContaining(['module-config:v3:agent_orchestrator:trace_policy:global']),
    )
  })
})

describe('ModuleConfigService.getRecords', () => {
  const NAMES = ['rounding.unitMinutes', 'rounding.direction', 'targets.dailyHours', 'warnings.overlap', 'warnings.runningTimer']

  it('issues at most two SELECTs for a cold-cache batch read, instead of one per name', async () => {
    const { container, findCalls, findOneCalls } = createContainer()
    const service = createModuleConfigService(container)
    await service.setValue('staff.time_tracking', 'targets.dailyHours', 6, { tenantId: TENANT_A })

    const records = await service.getRecords!('staff.time_tracking', NAMES, { tenantId: TENANT_A })

    expect(records['targets.dailyHours']?.value).toBe(6)
    expect(records['rounding.unitMinutes']).toBeNull()
    // One batched `find` for the tenant scope and one for the instance fallback,
    // not one `getRecord`-equivalent round trip (up to two SELECTs each) per name.
    expect(findCalls).toHaveLength(2)
    expect(findOneCalls).toHaveLength(1) // the setValue seed above, not the read
  })

  it('reads the same records as one getRecord call per name', async () => {
    const { container } = createContainer()
    const service = createModuleConfigService(container)
    await service.setValue('staff.time_tracking', 'targets.dailyHours', 6, { tenantId: TENANT_A })
    await service.setValue('staff.time_tracking', 'rounding.unitMinutes', 15)

    const batched = await service.getRecords!('staff.time_tracking', NAMES, { tenantId: TENANT_A })
    const sequential: Record<string, unknown> = {}
    for (const name of NAMES) sequential[name] = await service.getRecord('staff.time_tracking', name, { tenantId: TENANT_A })

    for (const name of NAMES) {
      expect(batched[name]?.value ?? null).toEqual((sequential[name] as { value?: unknown } | null)?.value ?? null)
    }
  })

  it('isolates a batch read between tenants and the global row', async () => {
    const { container } = createContainer()
    const service = createModuleConfigService(container)
    await service.setValue('staff.time_tracking', 'targets.dailyHours', 6, { tenantId: TENANT_A })
    await service.setValue('staff.time_tracking', 'targets.dailyHours', 9, { tenantId: TENANT_B })

    const tenantA = await service.getRecords!('staff.time_tracking', ['targets.dailyHours'], { tenantId: TENANT_A })
    const tenantB = await service.getRecords!('staff.time_tracking', ['targets.dailyHours'], { tenantId: TENANT_B })

    expect(tenantA['targets.dailyHours']?.value).toBe(6)
    expect(tenantB['targets.dailyHours']?.value).toBe(9)
  })

  it('returns an empty record for an empty name list without touching the database', async () => {
    const { container, findCalls, findOneCalls } = createContainer()
    const service = createModuleConfigService(container)

    expect(await service.getRecords!('staff.time_tracking', [])).toEqual({})
    expect(findCalls).toHaveLength(0)
    expect(findOneCalls).toHaveLength(0)
  })
})

function createTransactionalContainer(initialRows: Row[] = []) {
  const rows: Row[] = initialRows.map((row) => ({ ...row, createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt) }))
  const advisoryLocks = new Map<string, Promise<void>>()
  const lockModes: unknown[] = []
  let seq = 0
  let injectUniqueOnce = false
  const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve))

  const makeEm = (): Record<string, unknown> => ({
    fork: () => makeEm(),
    findOne: async (_entity: unknown, where: Record<string, unknown>, options?: { lockMode?: unknown }) => {
      if (options?.lockMode !== undefined) lockModes.push(options.lockMode)
      await yieldTick()
      const found = rows.find((row) => matches(row, where))
      return found ? { ...found, updatedAt: new Date(found.updatedAt.getTime()) } : null
    },
    transactional: async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const releases: Array<() => void> = []
      const tracked = new Map<Row, Row | null>()
      const tx = {
        execute: async (_sql: string, params: string[]) => {
          const key = params[0]
          const previous = advisoryLocks.get(key) ?? Promise.resolve()
          let release!: () => void
          const held = new Promise<void>((resolve) => {
            release = resolve
          })
          advisoryLocks.set(key, previous.then(() => held))
          releases.push(release)
          await previous
          return []
        },
        findOne: async (_entity: unknown, where: Record<string, unknown>, options?: { lockMode?: unknown }) => {
          if (options?.lockMode !== undefined) lockModes.push(options.lockMode)
          await yieldTick()
          const found = rows.find((row) => matches(row, where))
          if (!found) return null
          const copy = { ...found, updatedAt: new Date(found.updatedAt.getTime()) }
          tracked.set(copy, found)
          return copy
        },
        create: (_entity: unknown, data: Partial<Row>): Row => ({
          id: `tx-row-${seq++}`,
          moduleId: data.moduleId!,
          name: data.name!,
          valueJson: data.valueJson ?? null,
          tenantId: data.tenantId ?? null,
          organizationId: data.organizationId ?? null,
          createdAt: data.createdAt ?? new Date(),
          updatedAt: data.updatedAt ?? new Date(),
        }),
        persist: (entity: Row) => {
          tracked.set(entity, null)
        },
        flush: async () => {
          await yieldTick()
          if (injectUniqueOnce) {
            injectUniqueOnce = false
            const now = new Date()
            rows.push({
              id: `race-winner-${seq++}`,
              moduleId: 'agent_orchestrator',
              name: 'trace_capture_policy',
              valueJson: { level: 'off' },
              tenantId: TENANT_A,
              organizationId: null,
              createdAt: now,
              updatedAt: now,
            })
            throw Object.assign(new Error('duplicate key value violates unique constraint "module_configs_scoped_unique"'), {
              code: '23505',
              constraint: 'module_configs_scoped_unique',
            })
          }
          for (const [entity, stored] of tracked) {
            if (stored) {
              Object.assign(stored, entity)
            } else {
              rows.push({ ...entity })
            }
          }
        },
      }
      try {
        return await work(tx)
      } finally {
        releases.forEach((release) => release())
      }
    },
  })

  const cacheStore = new Map<string, unknown>()
  const cache = {
    get: jest.fn(async (key: string) => cacheStore.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown) => {
      cacheStore.set(key, value)
    }),
    delete: jest.fn(async (key: string) => {
      cacheStore.delete(key)
    }),
    deleteByTags: jest.fn(async () => {
      cacheStore.clear()
    }),
  }

  const container = {
    resolve: (token: string) => {
      if (token === 'em') return makeEm()
      if (token === 'cache') return cache
      throw new Error(`unknown token ${token}`)
    },
  } as unknown as AppContainer

  return {
    container,
    rows,
    lockModes,
    cache,
    cacheStore,
    injectUniqueViolationOnNextFlush: () => {
      injectUniqueOnce = true
    },
  }
}

describe('ModuleConfigService.getScopedRecordFresh and mutateScopedRecord', () => {
  it('preserves the locked version when the ORM update hook runs in the same millisecond', () => {
    const clock = new Date('2026-01-01T00:00:00.000Z')
    jest.useFakeTimers({ now: clock })
    try {
      const row = new ModuleConfig()
      row.updatedAt = new Date(clock.getTime() + 1)
      const metadata = Object.values(MetadataStorage.getMetadata()).find((entry) => entry.className === ModuleConfig.name)
      const onUpdate = metadata?.properties.updatedAt?.onUpdate
      if (!onUpdate) throw new Error('[internal] Missing ModuleConfig.updatedAt hook')
      const em = createTransactionalContainer().container.resolve<EntityManager>('em')
      expect(onUpdate(row, em)).toEqual(row.updatedAt)
      jest.advanceTimersByTime(10)
      expect(onUpdate(row, em)).toEqual(new Date(clock.getTime() + 10))
    } finally {
      jest.useRealTimers()
    }
  })

  it('reads the exact tenant row directly without falling back to global or cache', async () => {
    const now = new Date('2026-11-01T00:00:00.000Z')
    const { container, cacheStore } = createTransactionalContainer([
      {
        id: 'global-row',
        moduleId: 'agent_orchestrator',
        name: 'trace_capture_policy',
        valueJson: { level: 'metadata' },
        tenantId: null,
        organizationId: null,
        createdAt: now,
        updatedAt: now,
      },
    ])
    cacheStore.set(`module-config:v3:agent_orchestrator:trace_capture_policy:${TENANT_A}`, {
      found: true,
      record: { value: { level: 'full' }, updatedAt: now.toISOString() },
    })
    const service = createModuleConfigService(container)

    expect(
      await service.getScopedRecordFresh!('agent_orchestrator', 'trace_capture_policy', { tenantId: TENANT_A }),
    ).toBeNull()
    expect(
      (await service.getScopedRecordFresh!('agent_orchestrator', 'trace_capture_policy'))?.value,
    ).toEqual({ level: 'metadata' })
  })

  it('serializes concurrent mutations with advisory and FOR UPDATE locks and invalidates only the scoped cache key', async () => {
    const { container, rows, lockModes, cache, cacheStore } = createTransactionalContainer()
    const tenantKey = `module-config:v3:agent_orchestrator:trace_capture_policy:${TENANT_A}`
    const globalKey = 'module-config:v3:agent_orchestrator:trace_capture_policy:global'
    cacheStore.set(tenantKey, { found: false })
    cacheStore.set(globalKey, { found: true, record: { value: { level: 'metadata' } } })
    const service = createModuleConfigService(container)

    const outcomes = await Promise.allSettled([
      service.mutateScopedRecord!('agent_orchestrator', 'trace_capture_policy', { tenantId: TENANT_A }, (current) => {
        if (current) throw new Error('conflict')
        return { action: 'write', value: { level: 'full' } }
      }),
      service.mutateScopedRecord!('agent_orchestrator', 'trace_capture_policy', { tenantId: TENANT_A }, (current) => {
        if (current) throw new Error('conflict')
        return { action: 'write', value: { level: 'off' } }
      }),
    ])

    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(1)
    expect(rows).toHaveLength(1)
    expect(lockModes).toContain(LockMode.PESSIMISTIC_WRITE)
    expect(cache.delete).toHaveBeenCalledTimes(1)
    expect(cache.delete).toHaveBeenCalledWith(tenantKey)
    expect(cacheStore.has(globalKey)).toBe(true)
  })

  it('retries once on scoped unique violation and passes the committed row to mutator', async () => {
    const { container, rows, injectUniqueViolationOnNextFlush } = createTransactionalContainer()
    injectUniqueViolationOnNextFlush()
    const service = createModuleConfigService(container)
    const seenBefore: unknown[] = []

    const outcome = await service.mutateScopedRecord!(
      'agent_orchestrator',
      'trace_capture_policy',
      { tenantId: TENANT_A },
      (current) => {
        seenBefore.push(current?.value ?? null)
        return { action: 'write', value: { level: 'full' } }
      },
    )

    expect(seenBefore).toEqual([null, { level: 'off' }])
    expect(outcome.before?.value).toEqual({ level: 'off' })
    expect(outcome.after?.value).toEqual({ level: 'full' })
    expect(rows).toHaveLength(1)
  })

  it('throws 503 CrudHttpError when EntityManager is unavailable', async () => {
    const emptyContainer = {
      resolve: () => {
        throw new Error('missing')
      },
    } as unknown as AppContainer
    const service = createModuleConfigService(emptyContainer)

    const err = await service
      .mutateScopedRecord!('agent_orchestrator', 'trace_capture_policy', { tenantId: TENANT_A }, () => ({
        action: 'noop',
      }))
      .catch((caught: unknown) => caught)

    expect(isCrudHttpError(err)).toBe(true)
    expect(err).toMatchObject({ status: 503 })
  })
})
