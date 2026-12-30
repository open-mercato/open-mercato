import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getCurrentCacheTenant } from '@open-mercato/cache'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AiMcpToolPolicy } from '../../data/entities'
import {
  AiMcpToolPolicyRepository,
  buildMcpToolPolicyAdvisoryLockKey,
} from '../../data/repositories/AiMcpToolPolicyRepository'
import { resolveMcpExposureConfig } from '../mcp-exposure'
import {
  buildMcpToolPolicyCacheKey,
  buildMcpToolPolicyOrgCacheTag,
  buildMcpToolPolicyTenantCacheTag,
  invalidateMcpToolPolicyCache,
  loadEffectiveMcpPolicyContext,
  loadTenantMcpPolicySet,
  loadToolPolicyLive,
  resetMcpToolPolicyCacheWarningForTests,
  resolveExternalRuntimeToolMutationMode,
  resolveLiveToolMutationMode,
} from '../mcp-tool-policies'

const reportTelemetryErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
  getTelemetryRuntime: () => ({ reportError: reportTelemetryErrorMock }),
}))

type Row = AiMcpToolPolicy

function makeInMemoryEm(initialRows: Row[] = []) {
  const rows: Row[] = [...initialRows]
  const lockCalls: string[] = []
  const forkCalls: Array<Record<string, unknown> | undefined> = []
  let inTx = false

  function matchesWhere(row: Row, where: Record<string, unknown>): boolean {
    for (const [key, cond] of Object.entries(where)) {
      if (key === '$or' && Array.isArray(cond)) {
        if (!cond.some((branch) => matchesWhere(row, branch as Record<string, unknown>))) return false
        continue
      }
      const val = (row as unknown as Record<string, unknown>)[key]
      if (cond === null) {
        if (val !== null && val !== undefined) return false
      } else if (typeof cond === 'object' && cond !== null) {
        // Not needed for current queries
        continue
      } else if (val !== cond) {
        return false
      }
    }
    return true
  }

  const em: Record<string, unknown> = {
    isInTransaction: () => inTx,
    execute: jest.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('advisory_xact_lock')) {
        lockCalls.push(String(params?.[0] ?? ''))
        return [{ locked: true }]
      }
      return []
    }),
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>, options?: { orderBy?: { updatedAt?: 'DESC' }; limit?: number }) => {
      let matched = rows.filter((r) => matchesWhere(r, where))
      if (options?.orderBy?.updatedAt === 'DESC') {
        matched = [...matched].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      }
      if (options?.limit != null) {
        matched = matched.slice(0, options.limit)
      }
      return matched
    }),
    create: jest.fn((_entity: unknown, data: Partial<Row>) => {
      const created = Object.assign(new AiMcpToolPolicy(), {
        id: `row-${rows.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        ...data,
      })
      return created
    }),
    persist: jest.fn((entity: Row) => {
      if (!rows.includes(entity)) rows.push(entity)
      return em
    }),
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(async (fn: (txEm: EntityManager) => Promise<unknown>) => {
      const prev = inTx
      inTx = true
      try {
        return await fn(em as unknown as EntityManager)
      } finally {
        inTx = prev
      }
    }),
    fork: jest.fn((opts?: Record<string, unknown>) => {
      forkCalls.push(opts)
      return em
    }),
  }

  return {
    em: em as unknown as EntityManager,
    rows,
    lockCalls,
    forkCalls,
  }
}

describe('AiMcpToolPolicyRepository', () => {
  it('merges patches, preserves omitted tools, reuses tombstones, and advances monotonic updatedAt', async () => {
    const store = makeInMemoryEm()
    const repo = new AiMcpToolPolicyRepository(store.em)

    const first = await repo.applyPatch(
      { 'staff.start_timer': 'direct', 'catalog.update_product': 'deny' },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      },
    )
    expect(first.changed).toBe(true)
    expect(first.beforeOverrides).toEqual({})
    expect(first.afterOverrides).toEqual({
      'catalog.update_product': 'deny',
      'staff.start_timer': 'direct',
    })
    expect(first.updatedAt).toBeTruthy()
    expect(store.lockCalls).toContain(buildMcpToolPolicyAdvisoryLockKey('tenant-1'))
    expect(store.rows).toHaveLength(2)

    // No-op patch returns changed=false without modifying rows
    const noop = await repo.applyPatch(
      { 'staff.start_timer': 'direct' },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        expectedUpdatedAt: first.updatedAt,
      },
    )
    expect(noop.changed).toBe(false)
    expect(noop.updatedAt).toBe(first.updatedAt)

    // Soft-delete one tool via null while leaving the other intact
    const resetOne = await repo.applyPatch(
      { 'staff.start_timer': null },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        expectedUpdatedAt: first.updatedAt,
      },
    )
    expect(resetOne.changed).toBe(true)
    expect(resetOne.afterOverrides).toEqual({ 'catalog.update_product': 'deny' })
    expect(resetOne.clearedCount).toBe(1)
    expect(Date.parse(resetOne.updatedAt!)).toBeGreaterThan(Date.parse(first.updatedAt!))
    expect(store.rows).toHaveLength(2)

    // Re-enabling staff.start_timer reuses the existing tombstone row instead of inserting a 3rd row
    const revived = await repo.applyPatch(
      { 'staff.start_timer': 'approval' },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-2',
        expectedUpdatedAt: resetOne.updatedAt,
      },
    )
    expect(revived.changed).toBe(true)
    expect(revived.afterOverrides).toEqual({
      'catalog.update_product': 'deny',
      'staff.start_timer': 'approval',
    })
    expect(store.rows).toHaveLength(2)
    expect(store.rows.every((r) => r.deletedAt === null)).toBe(true)
  })

  it('throws 409 optimistic_lock_conflict on concurrent create or stale watermark (including tenant-wide edits)', async () => {
    const store = makeInMemoryEm()
    const repo = new AiMcpToolPolicyRepository(store.em)

    const initial = await repo.applyPatch(
      { 'staff.start_timer': 'direct' },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      },
    )

    // Concurrent create sending NOT_YET_SAVED_VERSION after row already exists -> 409
    const createConflict = await repo
      .applyPatch(
        { 'catalog.update_product': 'deny' },
        {
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        },
      )
      .catch((err) => err)
    expect(isCrudHttpError(createConflict)).toBe(true)
    expect((createConflict as { status: number }).status).toBe(409)
    expect((createConflict as { body: { code?: string } }).body.code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)

    // Tenant-wide edit advances watermark visible to org-1
    await repo.applyPatch(
      { 'customers.update_person': 'deny' },
      {
        tenantId: 'tenant-1',
        organizationId: null,
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      },
    )

    // Org-1 save carrying pre-tenant-edit watermark -> 409
    const staleConflict = await repo
      .applyPatch(
        { 'staff.start_timer': 'approval' },
        {
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          expectedUpdatedAt: initial.updatedAt,
        },
      )
      .catch((err) => err)
    expect(isCrudHttpError(staleConflict)).toBe(true)
    expect((staleConflict as { status: number }).status).toBe(409)
    expect((staleConflict as { body: { code?: string } }).body.code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)
  })

  it('reads getScopeSnapshot in a single query including tombstones in updatedAt and retaining tenant-default rows', async () => {
    const store = makeInMemoryEm([
      Object.assign(new AiMcpToolPolicy(), {
        id: 'row-tenant',
        tenantId: 'tenant-1',
        organizationId: null,
        toolName: 'customers.update_person',
        mutationMode: 'deny',
        createdAt: new Date('2026-12-23T10:00:00.000Z'),
        updatedAt: new Date('2026-12-23T10:00:00.000Z'),
        deletedAt: null,
      }),
      Object.assign(new AiMcpToolPolicy(), {
        id: 'row-org-active',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        toolName: 'staff.start_timer',
        mutationMode: 'direct',
        createdAt: new Date('2026-12-23T10:01:00.000Z'),
        updatedAt: new Date('2026-12-23T10:01:00.000Z'),
        deletedAt: null,
      }),
      Object.assign(new AiMcpToolPolicy(), {
        id: 'row-org-deleted',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        toolName: 'catalog.update_product',
        mutationMode: 'deny',
        createdAt: new Date('2026-12-23T10:00:00.000Z'),
        updatedAt: new Date('2026-12-23T10:05:00.000Z'),
        deletedAt: new Date('2026-12-23T10:05:00.000Z'),
      }),
    ])
    const repo = new AiMcpToolPolicyRepository(store.em)
    const findSpy = store.em.find as jest.Mock
    findSpy.mockClear()

    const snapshot = await repo.getScopeSnapshot({ tenantId: 'tenant-1', organizationId: 'org-1' })

    expect(findSpy).toHaveBeenCalledTimes(1)
    expect(snapshot).toEqual({
      orgOverrides: { 'staff.start_timer': 'direct' },
      tenantOverrides: { 'customers.update_person': 'deny' },
      updatedAt: '2026-12-23T10:05:00.000Z',
    })
  })
})

describe('mcp-tool-policies loader, cache scoping, and live revocation', () => {
  beforeEach(() => {
    reportTelemetryErrorMock.mockReset()
    resetMcpToolPolicyCacheWarningForTests()
  })

  it('wraps cache get/set/deleteByTags in runWithCacheTenant and uses policy-namespaced tags', async () => {
    const store = makeInMemoryEm([
      Object.assign(new AiMcpToolPolicy(), {
        id: 'p-1',
        tenantId: 'tenant-A',
        organizationId: null,
        toolName: 'staff.start_timer',
        mutationMode: 'direct',
        createdAt: new Date('2026-12-23T10:00:00.000Z'),
        updatedAt: new Date('2026-12-23T10:00:00.000Z'),
        deletedAt: null,
      }),
    ])

    const cacheData = new Map<string, unknown>()
    const observedTenants: Array<{ op: string; tenant: string | null }> = []
    const observedTags: string[][] = []
    const cache = {
      get: jest.fn(async (key: string) => {
        observedTenants.push({ op: 'get', tenant: getCurrentCacheTenant() })
        return cacheData.get(key)
      }),
      set: jest.fn(async (key: string, value: unknown, opts?: { tags?: string[] }) => {
        observedTenants.push({ op: 'set', tenant: getCurrentCacheTenant() })
        if (opts?.tags) observedTags.push(opts.tags)
        cacheData.set(key, value)
      }),
      deleteByTags: jest.fn(async (tags: string[]) => {
        observedTenants.push({ op: 'deleteByTags', tenant: getCurrentCacheTenant() })
        observedTags.push(tags)
      }),
    }

    const container = {
      resolve: (name: string) => {
        if (name === 'em') return store.em
        if (name === 'cache') return cache
        return null
      },
    } as unknown as AwilixContainer

    const first = await loadTenantMcpPolicySet(container, {
      tenantId: 'tenant-A',
      organizationId: 'org-1',
    })
    expect(first.ok).toBe(true)
    expect(first.tenantOverrides).toEqual({ 'staff.start_timer': 'direct' })
    expect(cacheData.has(buildMcpToolPolicyCacheKey('tenant-A', 'org-1'))).toBe(true)
    expect(observedTenants).toEqual([
      { op: 'get', tenant: 'tenant-A' },
      { op: 'set', tenant: 'tenant-A' },
    ])
    expect(observedTags[0]).toEqual([
      buildMcpToolPolicyTenantCacheTag('tenant-A'),
      buildMcpToolPolicyOrgCacheTag('tenant-A', 'org-1'),
    ])

    // Tenant-wide invalidation evicts tenant tag under tenant-A scope
    await invalidateMcpToolPolicyCache(container, { tenantId: 'tenant-A', organizationId: null })
    expect(observedTenants[2]).toEqual({ op: 'deleteByTags', tenant: 'tenant-A' })
    expect(observedTags[1]).toEqual([buildMcpToolPolicyTenantCacheTag('tenant-A')])

    // Org-scoped invalidation evicts only org tag under tenant-A scope
    await invalidateMcpToolPolicyCache(container, { tenantId: 'tenant-A', organizationId: 'org-1' })
    expect(observedTags[2]).toEqual([buildMcpToolPolicyOrgCacheTag('tenant-A', 'org-1')])
  })

  it('bypasses stale in-memory cache and forks a clear EM on live mutation resolution', async () => {
    const row = Object.assign(new AiMcpToolPolicy(), {
      id: 'p-1',
      tenantId: 'tenant-A',
      organizationId: 'org-1',
      toolName: 'staff.start_timer',
      mutationMode: 'direct',
      createdAt: new Date('2026-12-23T10:00:00.000Z'),
      updatedAt: new Date('2026-12-23T10:00:00.000Z'),
      deletedAt: null,
    })
    const store = makeInMemoryEm([row])
    const cacheKey = buildMcpToolPolicyCacheKey('tenant-A', 'org-1')
    const staleCache = {
      get: jest.fn(async (key: string) =>
        key === cacheKey
          ? {
              orgOverrides: { 'staff.start_timer': 'direct' },
              tenantOverrides: {},
              updatedAt: row.updatedAt.toISOString(),
            }
          : null,
      ),
      set: jest.fn(async () => undefined),
    }

    const container = {
      resolve: (name: string) => {
        if (name === 'em') return store.em
        if (name === 'cache') return staleCache
        return null
      },
    } as unknown as AwilixContainer

    // Simulate revocation committed directly in PostgreSQL by another process while staleCache still has 'direct'
    row.mutationMode = 'deny'

    // Discovery read still sees stale cached value until invalidated
    const discovery = await loadTenantMcpPolicySet(container, {
      tenantId: 'tenant-A',
      organizationId: 'org-1',
      bypassCache: false,
    })
    expect(discovery.orgOverrides['staff.start_timer']).toBe('direct')

    // Live mutation path bypasses cache AND calls em.fork({ clear: true })
    store.forkCalls.length = 0
    const envConfig = resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'approval' })
    const live = await resolveLiveToolMutationMode(
      container,
      { name: 'staff.start_timer', isMutation: true },
      { tenantId: 'tenant-A', organizationId: 'org-1', envConfig },
    )
    expect(live.ok).toBe(true)
    expect(live.effectiveModeForExecutor).toBe('deny')
    expect(live.explicitDirectMode).toBe(false)
    expect(store.forkCalls).toContainEqual({ clear: true })
  })

  it('fails closed to deny and reports telemetry when PostgreSQL throws', async () => {
    const failingEm = {
      fork: () => ({
        find: async () => {
          throw new Error('PG connection refused')
        },
      }),
    } as unknown as EntityManager
    const container = {
      resolve: (name: string) => (name === 'em' ? failingEm : null),
    } as unknown as AwilixContainer

    const envConfig = resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'direct' })

    const live = await loadToolPolicyLive(container, {
      tenantId: 'tenant-A',
      organizationId: 'org-1',
      toolName: 'staff.start_timer',
    })
    expect(live.ok).toBe(false)
    expect(reportTelemetryErrorMock).toHaveBeenCalledTimes(1)

    const effective = await loadEffectiveMcpPolicyContext(container, {
      tenantId: 'tenant-A',
      organizationId: 'org-1',
      envConfig,
      bypassCache: true,
    })
    expect(effective.ok).toBe(false)
    expect(effective.policy.envConfig.maxMutationMode).toBe('deny')
    expect(effective.policy.envConfig.explicitDirectMode).toBeUndefined()

    const liveResolved = await resolveLiveToolMutationMode(
      container,
      { name: 'staff.start_timer', isMutation: true },
      { tenantId: 'tenant-A', organizationId: 'org-1', envConfig },
    )
    expect(liveResolved.ok).toBe(false)
    expect(liveResolved.effectiveModeForExecutor).toBe('deny')
    expect(liveResolved.explicitDirectMode).toBe(false)
  })

  it('resolves external-runtime per-tool writeActive with live DB recheck by default', async () => {
    const store = makeInMemoryEm([
      Object.assign(new AiMcpToolPolicy(), {
        id: 'p-1',
        tenantId: 'tenant-A',
        organizationId: 'org-1',
        toolName: 'waitlist_example.book_offered_slot',
        mutationMode: 'direct',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }),
    ])
    const container = {
      resolve: (name: string) => (name === 'em' ? store.em : null),
    } as unknown as AwilixContainer

    const bookingTool = {
      name: 'waitlist_example.book_offered_slot',
      isMutation: true,
      external: { expose: true, allowMutation: true },
    }
    const otherWriteTool = {
      name: 'catalog.update_product',
      isMutation: true,
      external: { expose: true, allowMutation: true },
    }

    const allowed = await resolveExternalRuntimeToolMutationMode(container, bookingTool, {
      tenantId: 'tenant-A',
      organizationId: 'org-1',
      env: { OM_MCP_MUTATION_MODE: 'approval' },
    })
    expect(allowed).toMatchObject({
      ok: true,
      effective: 'direct',
      explicitDirectMode: true,
      writeActive: true,
    })

    const stillApproval = await resolveExternalRuntimeToolMutationMode(container, otherWriteTool, {
      tenantId: 'tenant-A',
      organizationId: 'org-1',
      env: { OM_MCP_MUTATION_MODE: 'approval' },
    })
    expect(stillApproval).toMatchObject({
      ok: true,
      effective: 'approval',
      explicitDirectMode: false,
      writeActive: false,
    })
  })

  it.each([
    { hasRegistration: () => false, resolve: () => null },
    { hasRegistration: () => true, resolve: () => ({}) },
  ])('fails closed when a tenant-bound policy lookup has no usable EntityManager', async (container) => {
    const typedContainer = container as unknown as AwilixContainer
    const result = await loadEffectiveMcpPolicyContext(typedContainer, {
      tenantId: 'tenant-A',
      organizationId: null,
      envConfig: resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'direct' }, {}),
      bypassCache: true,
    })
    expect(result.ok).toBe(false)
    expect(result.policy.envConfig.maxMutationMode).toBe('deny')
    const liveResult = await loadToolPolicyLive(typedContainer, { tenantId: 'tenant-A', toolName: 'catalog.update_product' })
    expect(liveResult.ok).toBe(false)
  })

  it('fails closed when DI container throws while resolving em', async () => {
    const throwingContainer = {
      hasRegistration: (name: string) => name === 'em',
      resolve: (name: string) => {
        if (name === 'em') throw new Error('ORM connection pool initialization failed')
        return null
      },
    } as unknown as AwilixContainer

    const setRes = await loadTenantMcpPolicySet(throwingContainer, { tenantId: 'tenant-A', bypassCache: true })
    expect(setRes.ok).toBe(false)

    const liveRes = await loadToolPolicyLive(throwingContainer, {
      tenantId: 'tenant-A',
      toolName: 'catalog.update_product',
    })
    expect(liveRes.ok).toBe(false)
    expect(reportTelemetryErrorMock).toHaveBeenCalled()
  })
})
