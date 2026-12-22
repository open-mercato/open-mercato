import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import {
  buildReportCacheKey,
  buildReportCacheTags,
  buildReportInvalidationTags,
  buildUserFeatureFingerprint,
  datasetDataTag,
  executeReportCached,
  peekReportCache,
  resolveCacheTtlMs,
  invalidateReportCache,
  resolveReportsCache,
  type ReportsCacheService,
} from '../lib/result-cache'
import type { ExecutionInput, ExecutionResult } from '../lib/execute'

const dataset: Dataset = {
  id: 'customers:person',
  module: 'customers',
  label: 'People',
  entityType: 'customers:person',
  features: [],
  fields: [
    { key: 'id', label: 'ID', kind: 'string' },
    { key: 'firstName', label: 'First name', kind: 'string' },
  ],
  parameters: [],
}

const definition: ReportDefinition = {
  type: 'flat_list',
  fields: ['id', 'firstName'],
  filters: [],
  sort: [],
}

function makeCache(): ReportsCacheService & {
  store: Map<string, { value: unknown; tags: string[] }>
  setCalls: Array<{ key: string; tags: string[] }>
  invalidations: string[][]
} {
  const store = new Map<string, { value: unknown; tags: string[] }>()
  const setCalls: Array<{ key: string; tags: string[] }> = []
  const invalidations: string[][] = []
  return {
    store,
    setCalls,
    invalidations,
    async get(key) {
      const entry = store.get(key)
      return entry ? entry.value : null
    },
    async set(key, value, options) {
      store.set(key, { value, tags: options?.tags ?? [] })
      setCalls.push({ key, tags: options?.tags ?? [] })
    },
    async deleteByTags(tags) {
      invalidations.push(tags)
      let removed = 0
      for (const [key, entry] of store.entries()) {
        if (entry.tags.some((tag) => tags.includes(tag))) {
          store.delete(key)
          removed += 1
        }
      }
      return removed
    },
  }
}

function makeInput(overrides: Partial<ExecutionInput> = {}): ExecutionInput {
  return {
    dataset,
    definition,
    userFeatures: new Set(['*']),
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    params: {},
    ...overrides,
  }
}

const queryEngineStub: QueryEngine = {
  async query() {
    return { items: [], total: 0 }
  },
} as unknown as QueryEngine

const successResult: ExecutionResult = {
  mode: 'sync',
  rows: [{ id: 'a', firstName: 'Ada' }],
  total: 1,
  meta: { duration_ms: 1, truncated: false, cap: 25000 },
}

describe('buildReportCacheKey', () => {
  it('is stable across param key ordering', () => {
    const a = buildReportCacheKey({
      reportId: 'r1',
      tenantId: 't1',
      organizationId: 'o1',
      definition,
      params: { from: '2026-01-01', to: '2026-02-01' },
      parameterDefs: [],
      userFeatureFingerprint: 'x',
    })
    const b = buildReportCacheKey({
      reportId: 'r1',
      tenantId: 't1',
      organizationId: 'o1',
      definition,
      params: { to: '2026-02-01', from: '2026-01-01' },
      parameterDefs: [],
      userFeatureFingerprint: 'x',
    })
    expect(a).toBe(b)
  })

  it('changes when parameters change', () => {
    const a = buildReportCacheKey({
      reportId: 'r1',
      tenantId: 't1',
      organizationId: 'o1',
      definition,
      params: { from: '2026-01-01' },
      parameterDefs: [],
      userFeatureFingerprint: 'x',
    })
    const b = buildReportCacheKey({
      reportId: 'r1',
      tenantId: 't1',
      organizationId: 'o1',
      definition,
      params: { from: '2026-02-01' },
      parameterDefs: [],
      userFeatureFingerprint: 'x',
    })
    expect(a).not.toBe(b)
  })

  it('changes when user feature fingerprint changes', () => {
    const a = buildReportCacheKey({
      reportId: 'r1',
      tenantId: 't1',
      organizationId: 'o1',
      definition,
      params: {},
      parameterDefs: [],
      userFeatureFingerprint: 'alpha',
    })
    const b = buildReportCacheKey({
      reportId: 'r1',
      tenantId: 't1',
      organizationId: 'o1',
      definition,
      params: {},
      parameterDefs: [],
      userFeatureFingerprint: 'beta',
    })
    expect(a).not.toBe(b)
  })
})

describe('buildUserFeatureFingerprint', () => {
  it('returns "*" for super admin', () => {
    expect(buildUserFeatureFingerprint(new Set(['*']))).toBe('*')
  })
  it('is order-independent', () => {
    const a = buildUserFeatureFingerprint(new Set(['reports.view', 'reports.create']))
    const b = buildUserFeatureFingerprint(new Set(['reports.create', 'reports.view']))
    expect(a).toBe(b)
  })
})

describe('buildReportCacheTags', () => {
  it('includes tenant, org, report, and dataset tags', () => {
    const tags = buildReportCacheTags({
      tenantId: 't1',
      organizationId: 'o1',
      reportId: 'r1',
      datasetId: 'customers:person',
    })
    expect(tags).toContain('tenant:t1')
    expect(tags).toContain('reports:org:o1')
    expect(tags).toContain('reports:report:r1')
    expect(tags).toContain('reports:dataset:customers:person')
  })
})

describe('buildReportInvalidationTags', () => {
  it('emits tenant + report tags when both are provided', () => {
    const tags = buildReportInvalidationTags({ tenantId: 't1', reportId: 'r1', datasetId: 'd1' })
    expect(tags).toEqual(['tenant:t1', 'reports:report:r1', 'reports:dataset:d1'])
  })
  it('skips empty ids', () => {
    expect(buildReportInvalidationTags({ tenantId: 't1' })).toEqual(['tenant:t1'])
  })
})

describe('executeReportCached', () => {
  it('executes and caches on miss', async () => {
    const cache = makeCache()
    let calls = 0
    const result = await executeReportCached(queryEngineStub, makeInput(), {
      cache,
      reportId: 'r1',
      dataset,
      executor: async () => {
        calls += 1
        return successResult
      },
    })
    expect(calls).toBe(1)
    expect(result.meta.cached).toBe(false)
    expect(cache.setCalls).toHaveLength(1)
    expect(cache.setCalls[0].tags).toContain('reports:report:r1')
  })

  it('returns cached result on hit without re-executing', async () => {
    const cache = makeCache()
    let calls = 0
    const executor = async () => {
      calls += 1
      return successResult
    }
    await executeReportCached(queryEngineStub, makeInput(), { cache, reportId: 'r1', dataset, executor })
    const second = await executeReportCached(queryEngineStub, makeInput(), { cache, reportId: 'r1', dataset, executor })
    expect(calls).toBe(1)
    expect(second.meta.cached).toBe(true)
    expect(second.rows).toEqual(successResult.rows)
  })

  it('bypasses the cache when no service is provided', async () => {
    let calls = 0
    const executor = async () => {
      calls += 1
      return successResult
    }
    await executeReportCached(queryEngineStub, makeInput(), {
      cache: null,
      reportId: 'r1',
      dataset,
      executor,
    })
    await executeReportCached(queryEngineStub, makeInput(), {
      cache: null,
      reportId: 'r1',
      dataset,
      executor,
    })
    expect(calls).toBe(2)
  })

  it('does not cache truncated results', async () => {
    const cache = makeCache()
    const truncatedResult: ExecutionResult = {
      mode: 'sync',
      rows: [],
      total: 25_000,
      meta: { duration_ms: 5, truncated: true, cap: 25_000 },
    }
    await executeReportCached(queryEngineStub, makeInput(), {
      cache,
      reportId: 'r1',
      dataset,
      executor: async () => truncatedResult,
    })
    expect(cache.setCalls).toHaveLength(0)
  })

  it('uses different cache keys for users with different field visibility', async () => {
    const cache = makeCache()
    const executor = jest.fn().mockResolvedValue(successResult)
    const aclDataset = { ...dataset, rowScope: 'organization' as const, fieldAcl: { firstName: ['customers.pii.view'] } }
    await executeReportCached(queryEngineStub, makeInput({ dataset: aclDataset, userFeatures: new Set(['reports.view']) }), {
      cache,
      reportId: 'r1',
      dataset: aclDataset,
      executor,
    })
    await executeReportCached(queryEngineStub, makeInput({ dataset: aclDataset, userFeatures: new Set(['*']) }), {
      cache,
      reportId: 'r1',
      dataset: aclDataset,
      executor,
    })
    expect(executor).toHaveBeenCalledTimes(2)
    expect(cache.setCalls).toHaveLength(2)
    expect(cache.setCalls[0].key).not.toBe(cache.setCalls[1].key)
  })
})

describe('invalidateReportCache', () => {
  it('passes tags through to deleteByTags', async () => {
    const cache = makeCache()
    await cache.set('k', 'v', { tags: ['reports:report:r1'] })
    const removed = await invalidateReportCache(cache, ['reports:report:r1'])
    expect(removed).toBe(1)
    expect(cache.invalidations).toEqual([['reports:report:r1']])
  })

  it('is a no-op when cache is null', async () => {
    const removed = await invalidateReportCache(null, ['reports:report:r1'])
    expect(removed).toBe(0)
  })

  it('is a no-op for an empty tag list', async () => {
    const cache = makeCache()
    const removed = await invalidateReportCache(cache, [])
    expect(removed).toBe(0)
    expect(cache.invalidations).toEqual([])
  })
})

describe('executeReportCached — visibility fingerprint', () => {
  const orgDataset = { ...dataset, rowScope: 'organization' as const, fieldAcl: { firstName: ['customers.pii.view'] } }

  it('shares one entry between users with the same relevant features on an organization-scoped dataset', async () => {
    const cache = makeCache()
    const executor = jest.fn().mockResolvedValue(successResult)
    const run = (userId: string, features: string[]) =>
      executeReportCached(queryEngineStub, makeInput({ dataset: orgDataset, userId, userFeatures: new Set(features) }), {
        cache,
        reportId: 'r1',
        dataset: orgDataset,
        executor,
      })
    await run('u1', ['reports.view', 'customers.pii.view'])
    const second = await run('u2', ['reports.view', 'customers.pii.view', 'sales.view'])
    expect(executor).toHaveBeenCalledTimes(1)
    expect(second.meta.cached).toBe(true)
    expect(second.meta.asOf).toEqual(expect.any(String))
  })

  it('never shares entries between users on a user-scoped dataset', async () => {
    const cache = makeCache()
    const executor = jest.fn().mockResolvedValue(successResult)
    const userDataset = { ...orgDataset, rowScope: 'user' as const }
    for (const userId of ['u1', 'u2']) {
      await executeReportCached(queryEngineStub, makeInput({ dataset: userDataset, userId, userFeatures: new Set(['*']) }), {
        cache,
        reportId: 'r1',
        dataset: userDataset,
        executor,
      })
    }
    expect(executor).toHaveBeenCalledTimes(2)
  })

  it('tags entries with the tenant-scoped dataset data tag', async () => {
    const cache = makeCache()
    await executeReportCached(queryEngineStub, makeInput(), {
      cache,
      reportId: 'r1',
      dataset,
      executor: jest.fn().mockResolvedValue(successResult),
    })
    expect(cache.setCalls[0].tags).toContain(datasetDataTag('tenant-1', 'customers:person'))
  })
})

describe('resolveCacheTtlMs', () => {
  it('defaults to 5 minutes and clamps to 1 min – 24 h', () => {
    expect(resolveCacheTtlMs(null)).toBe(5 * 60_000)
    expect(resolveCacheTtlMs(10)).toBe(60_000)
    expect(resolveCacheTtlMs(600)).toBe(600_000)
    expect(resolveCacheTtlMs(10 * 24 * 3600)).toBe(24 * 3600 * 1000)
  })
})

describe('resolveReportsCache (DELIV-04)', () => {
  const cache = { get: jest.fn(), set: jest.fn(), deleteByTags: jest.fn() }
  const containerWith = (tokens: Record<string, unknown>) => ({
    resolve: <T,>(name: string): T => {
      if (name in tokens) return tokens[name] as T
      throw new Error(`Could not resolve '${name}'`)
    },
  })

  it('resolves the cache under its registered DI token `cache`', () => {
    expect(resolveReportsCache(containerWith({ cache }))).toBe(cache)
  })

  it('falls back to a legacy `cacheService` registration', () => {
    expect(resolveReportsCache(containerWith({ cacheService: cache }))).toBe(cache)
  })

  it('returns null when nothing usable is registered', () => {
    expect(resolveReportsCache(containerWith({}))).toBeNull()
    expect(resolveReportsCache(containerWith({ cache: { get: jest.fn() } }))).toBeNull()
  })

  it('no reports code resolves the unregistered `cacheService` token directly', () => {
    const { readFileSync, readdirSync, statSync } = jest.requireActual<typeof import('node:fs')>('node:fs')
    const { join } = jest.requireActual<typeof import('node:path')>('node:path')
    const root = join(__dirname, '..')
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        if (name === '__tests__' || name === '__integration__' || name === 'node_modules') continue
        if (statSync(full).isDirectory()) walk(full)
        else if (/\.(ts|tsx)$/.test(name) && /resolve(<[^>]*>)?\(\s*'cacheService'/.test(readFileSync(full, 'utf8'))) offenders.push(full)
      }
    }
    walk(root)
    expect(offenders).toEqual([])
  })
})


describe('concurrent identical runs share one execution', () => {
  const opts = (cache: ReportsCacheService, executor: (...args: unknown[]) => Promise<ExecutionResult>) =>
    ({ cache, reportId: 'r-shared', dataset, executor: executor as never })
  function deferred() {
    let resolve!: (value: ExecutionResult) => void
    let reject!: (err: unknown) => void
    const promise = new Promise<ExecutionResult>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  test('a second run of the same key waits for the first instead of executing', async () => {
    const cache = makeCache()
    const gate = deferred()
    const executor = jest.fn(() => gate.promise)
    const first = executeReportCached(queryEngineStub, makeInput(), opts(cache, executor))
    const second = executeReportCached(queryEngineStub, makeInput(), opts(cache, executor))
    await Promise.resolve()
    gate.resolve(successResult)
    const [a, b] = await Promise.all([first, second])
    expect(executor).toHaveBeenCalledTimes(1)
    expect(a.rows).toEqual(successResult.rows)
    expect(b.rows).toEqual(successResult.rows)
    expect(b.meta.cached).toBe(true)
  })

  test('a failed shared run makes the waiter run on its own', async () => {
    const cache = makeCache()
    const gate = deferred()
    const executor = jest.fn()
      .mockImplementationOnce(() => gate.promise)
      .mockImplementationOnce(async () => successResult)
    const first = executeReportCached(queryEngineStub, makeInput(), opts(cache, executor))
    const second = executeReportCached(queryEngineStub, makeInput(), opts(cache, executor))
    gate.reject(new Error('aborted'))
    await expect(first).rejects.toThrow('aborted')
    await expect(second).resolves.toMatchObject({ rows: successResult.rows })
    expect(executor).toHaveBeenCalledTimes(2)
  })

  test('peek waits for a run in flight, but not past the caller budget', async () => {
    const cache = makeCache()
    const gate = deferred()
    const running = executeReportCached(queryEngineStub, makeInput(), opts(cache, () => gate.promise))
    await Promise.resolve()
    await expect(peekReportCache(makeInput({ timeoutMs: 20 }), { cache, reportId: 'r-shared', dataset })).resolves.toBeNull()
    const waiting = peekReportCache(makeInput({ timeoutMs: 5_000 }), { cache, reportId: 'r-shared', dataset })
    gate.resolve(successResult)
    await expect(waiting).resolves.toMatchObject({ rows: successResult.rows })
    await running
  })

  test('different visibility never shares a run', async () => {
    const cache = makeCache()
    const gate = deferred()
    const executor = jest.fn(() => gate.promise)
    const a = executeReportCached(queryEngineStub, makeInput({ userId: 'u1' }), opts(cache, executor))
    const b = executeReportCached(queryEngineStub, makeInput({ userId: 'u2' }), opts(cache, executor))
    gate.resolve(successResult)
    await Promise.all([a, b])
    expect(executor).toHaveBeenCalledTimes(2)
  })
})

describe('refresh', () => {
  test('skips the cached entry, recomputes and stores the fresh result', async () => {
    const cache = makeCache()
    const stale: ExecutionResult = { ...successResult, rows: [{ id: 'a', firstName: 'Old' }] }
    await executeReportCached(queryEngineStub, makeInput(), { cache, reportId: 'r-refresh', dataset, executor: (async () => stale) as never })
    const executor = jest.fn(async () => successResult)
    const fresh = await executeReportCached(queryEngineStub, makeInput(), { cache, reportId: 'r-refresh', dataset, refresh: true, executor: executor as never })
    expect(executor).toHaveBeenCalledTimes(1)
    expect(fresh.rows).toEqual(successResult.rows)
    const next = await executeReportCached(queryEngineStub, makeInput(), { cache, reportId: 'r-refresh', dataset, executor: (async () => stale) as never })
    expect(next.meta.cached).toBe(true)
    expect(next.rows).toEqual(successResult.rows)
  })

  test('peek with refresh ignores the stored entry but shares a run in flight', async () => {
    const cache = makeCache()
    await executeReportCached(queryEngineStub, makeInput(), { cache, reportId: 'r-refresh-peek', dataset, executor: (async () => successResult) as never })
    expect(await peekReportCache(makeInput(), { cache, reportId: 'r-refresh-peek', dataset, refresh: true })).toBeNull()

    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fresh: ExecutionResult = { ...successResult, rows: [{ id: 'b', firstName: 'Fresh' }] }
    const running = executeReportCached(queryEngineStub, makeInput(), {
      cache,
      reportId: 'r-refresh-peek',
      dataset,
      refresh: true,
      executor: (async () => { await gate; return fresh }) as never,
    })
    const peeked = peekReportCache(makeInput(), { cache, reportId: 'r-refresh-peek', dataset, refresh: true })
    release()
    await running
    expect((await peeked)?.rows).toEqual(fresh.rows)
  })
})
