import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { registerSyncSubscribers } from '@open-mercato/shared/lib/crud/sync-subscriber-store'
import { readTierConfig } from '../lib/tiers'
import { acquireReportSlot, resetReportSlots } from '../lib/concurrency'
import { runInTier } from '../lib/tiered-run'
import { executeReportCached, peekReportCache, type ReportsCacheService } from '../lib/result-cache'
import { TILE_REQUESTS_IN_FLIGHT, tileBusyRetryDelayMs, waitUnlessAborted } from '../lib/tile-queue'
import { datasetRowScope, visibilityFingerprint } from '../lib/visibility'
import type { ExecutionInput, ExecutionResult } from '../lib/execute'

const config = { ...readTierConfig({}), busyWaitMs: 10 }
const dataset = { id: 'sales.orders', entityType: 'sales:sales_order', fields: [{ key: 'status', kind: 'enum' }], rowScope: 'organization' } as unknown as Dataset
const definition = { type: 'grouped', fields: [], groupBy: ['status'], measures: [{ field: 'id', aggregation: 'count' }], filters: [], sort: [] } as unknown as ReportDefinition
const input: ExecutionInput = { dataset, definition, userFeatures: new Set(['sales.orders.view']), userId: 'u1', tenantId: 't1', organizationId: 'o1' }
const result: ExecutionResult = { mode: 'sync', rows: [{ status: 'open', count_id: 3 }], total: 1, meta: { duration_ms: 5, truncated: false, cap: 1 } }

function memoryCache(): ReportsCacheService {
  const store = new Map<string, unknown>()
  return {
    get: async (key) => store.get(key),
    set: async (key, value) => {
      store.set(key, value)
    },
    deleteByTags: async () => 0,
  }
}

describe('PERF-06: dashboard tiles under concurrent viewers', () => {
  afterEach(() => {
    resetReportSlots()
    registerSyncSubscribers([])
  })

  test('a cached result answers before the concurrency slot and the EXPLAIN guard', async () => {
    const cache = memoryCache()
    await executeReportCached({} as never, input, { cache, reportId: 'r1', dataset, executor: async () => result })
    // Every interactive slot of the user is taken: a real run would fail reports_busy.
    const held = [
      await acquireReportSlot({ tier: 'interactive', tenantId: 't1', userId: 'u1' }, config),
      await acquireReportSlot({ tier: 'interactive', tenantId: 't1', userId: 'u1' }, config),
    ]
    const estimate = jest.fn()
    const execute = jest.fn()
    const outcome = await runInTier({
      tier: 'interactive',
      input,
      config,
      estimate,
      execute,
      peek: (attempt) => peekReportCache(attempt, { cache, reportId: 'r1', dataset }),
    })
    held.forEach((release) => release())
    expect(outcome).toMatchObject({ status: 'ok', mode: 'full' })
    expect(outcome.status === 'ok' && (outcome.result.meta as { cached?: boolean }).cached).toBe(true)
    expect(estimate).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  test('a cache miss still runs inside the slot', async () => {
    const execute = jest.fn(async () => result)
    const outcome = await runInTier({ tier: 'interactive', input, config, estimate: async () => null, execute, peek: async () => null })
    expect(outcome.status).toBe('ok')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  test('organization-scoped datasets share one cached result across viewers with the same features', () => {
    const a = visibilityFingerprint({ dataset, userFeatures: input.userFeatures, userId: 'u1' })
    const b = visibilityFingerprint({ dataset, userFeatures: input.userFeatures, userId: 'u2' })
    expect(a).toBe(b)
  })

  test('a registered *.querying subscriber makes the row scope per user again (fail safe)', () => {
    expect(datasetRowScope(dataset)).toBe('organization')
    registerSyncSubscribers([{ metadata: { event: 'sales.sales_order.querying', sync: true }, handler: async () => undefined }])
    expect(datasetRowScope(dataset)).toBe('user')
  })

  test('the client never sends more tile requests than the per-user interactive slots', () => {
    expect(TILE_REQUESTS_IN_FLIGHT).toBeLessThanOrEqual(readTierConfig({}).userInteractiveConcurrency)
  })

  test('busy tiles back off from Retry-After with growth, jitter and a cap', async () => {
    expect(tileBusyRetryDelayMs('2', 0, () => 0.5)).toBe(2000)
    expect(tileBusyRetryDelayMs(null, 1, () => 0.5)).toBe(1500)
    expect(tileBusyRetryDelayMs('30', 3, () => 0.5)).toBe(8000)
    const controller = new AbortController()
    const waiting = waitUnlessAborted(10_000, controller.signal)
    controller.abort()
    await expect(waiting).resolves.toBe(false)
  })
})
