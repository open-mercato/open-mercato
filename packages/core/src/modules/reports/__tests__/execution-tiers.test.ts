import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { evaluateCostGuard, readTierConfig, tierTimeoutMs } from '../lib/tiers'
import {
  acquireReportSlot,
  beginPreviewSession,
  combineSignals,
  createSemaphore,
  previewSessionKey,
  ReportsBusyError,
  resetReportSlots,
} from '../lib/concurrency'
import { runInTier } from '../lib/tiered-run'
import { ReportTimeoutError } from '../lib/sql/errors'
import type { ExecutionInput, ExecutionResult } from '../lib/execute'

const config = readTierConfig({})

describe('tier configuration', () => {
  it('uses the spec defaults', () => {
    expect(config).toMatchObject({
      interactiveTimeoutMs: 3000,
      runTimeoutMs: 15000,
      asyncTimeoutMs: 600000,
      interactiveMaxScan: 2_000_000,
      runMaxScan: 20_000_000,
      seqScanWarnRows: 5_000_000,
      previewSampleRows: 50_000,
      tenantConcurrency: 4,
      userInteractiveConcurrency: 2,
    })
  })

  it('reads env overrides and ignores invalid values', () => {
    const custom = readTierConfig({ OM_REPORTS_INTERACTIVE_TIMEOUT_MS: '1500', OM_REPORTS_RUN_TIMEOUT_MS: 'nope', OM_REPORTS_TENANT_CONCURRENCY: '0' })
    expect(custom.interactiveTimeoutMs).toBe(1500)
    expect(custom.runTimeoutMs).toBe(15000)
    expect(custom.tenantConcurrency).toBe(4)
  })

  it('maps tiers to statement timeouts', () => {
    expect(tierTimeoutMs('interactive', config)).toBe(3000)
    expect(tierTimeoutMs('run', config)).toBe(15000)
    expect(tierTimeoutMs('async', config)).toBe(600000)
  })
})

describe('evaluateCostGuard', () => {
  it('passes estimates under the tier budget', () => {
    expect(evaluateCostGuard({ scanRows: 1_999_999, seqScans: [] }, 'interactive', config)).toEqual({ ok: true, estimateRows: 1_999_999 })
  })

  it('escalates interactive above 2M scanned rows but lets run through', () => {
    const estimate = { scanRows: 3_200_000, seqScans: [] }
    expect(evaluateCostGuard(estimate, 'interactive', config)).toEqual({ ok: false, reason: 'scan_rows', estimateRows: 3_200_000 })
    expect(evaluateCostGuard(estimate, 'run', config).ok).toBe(true)
  })

  it('escalates run above 20M scanned rows', () => {
    expect(evaluateCostGuard({ scanRows: 25_000_000, seqScans: [] }, 'run', config)).toMatchObject({ ok: false, reason: 'scan_rows' })
  })

  it('escalates an interactive sequential scan over a table estimated above 5M rows', () => {
    const decision = evaluateCostGuard({ scanRows: 100, seqScans: [{ table: 'sales_orders', rows: 6_000_000 }] }, 'interactive', config)
    expect(decision).toEqual({ ok: false, reason: 'seq_scan', estimateRows: 100, table: 'sales_orders' })
  })

  it('lets a run-tier sequential scan through up to the run scan budget (PERF-05)', () => {
    const lines = { scanRows: 5_000_021, seqScans: [{ table: 'sales_order_lines', rows: 5_000_021 }] }
    expect(evaluateCostGuard(lines, 'run', config)).toEqual({ ok: true, estimateRows: 5_000_021 })
    const decision = evaluateCostGuard({ scanRows: 100, seqScans: [{ table: 'sales_orders', rows: 25_000_000 }] }, 'run', config)
    expect(decision).toEqual({ ok: false, reason: 'seq_scan', estimateRows: 100, table: 'sales_orders' })
  })

  it('never guards the async tier', () => {
    expect(evaluateCostGuard({ scanRows: 1e9, seqScans: [{ table: 't', rows: 1e9 }] }, 'async', config).ok).toBe(true)
  })
})

describe('semaphores', () => {
  afterEach(() => resetReportSlots())

  it('queues until a slot frees and times out after the wait', async () => {
    const semaphore = createSemaphore(1)
    const first = await semaphore.acquire(0)
    expect(first).not.toBeNull()
    expect(await semaphore.acquire(0)).toBeNull()
    const waiting = semaphore.acquire(1000)
    first?.()
    const second = await waiting
    expect(second).not.toBeNull()
    expect(semaphore.active()).toBe(1)
    second?.()
    expect(semaphore.active()).toBe(0)
  })

  it('gives up when the signal aborts while waiting', async () => {
    const semaphore = createSemaphore(1)
    await semaphore.acquire(0)
    const controller = new AbortController()
    const waiting = semaphore.acquire(5000, controller.signal)
    controller.abort()
    expect(await waiting).toBeNull()
    expect(semaphore.waiting()).toBe(0)
  })

  it('limits interactive runs per user to 2 and answers busy (429) after the wait', async () => {
    const tight = { ...config, busyWaitMs: 10 }
    const r1 = await acquireReportSlot({ tier: 'interactive', tenantId: 't', userId: 'u' }, tight)
    const r2 = await acquireReportSlot({ tier: 'interactive', tenantId: 't', userId: 'u' }, tight)
    await expect(acquireReportSlot({ tier: 'interactive', tenantId: 't', userId: 'u' }, tight)).rejects.toBeInstanceOf(ReportsBusyError)
    const other = await acquireReportSlot({ tier: 'interactive', tenantId: 't', userId: 'v' }, tight)
    r1()
    r2()
    other()
  })

  it('limits interactive + run per tenant', async () => {
    const tight = { ...config, busyWaitMs: 10, tenantConcurrency: 2 }
    const a = await acquireReportSlot({ tier: 'run', tenantId: 't', userId: 'a' }, tight)
    const b = await acquireReportSlot({ tier: 'run', tenantId: 't', userId: 'b' }, tight)
    const err = await acquireReportSlot({ tier: 'run', tenantId: 't', userId: 'c' }, tight).catch((e) => e)
    expect(err).toBeInstanceOf(ReportsBusyError)
    expect((err as ReportsBusyError).status).toBe(429)
    expect((err as ReportsBusyError).retryAfterSeconds).toBeGreaterThanOrEqual(1)
    const otherTenant = await acquireReportSlot({ tier: 'run', tenantId: 't2', userId: 'c' }, tight)
    a()
    b()
    otherTenant()
  })

  it('does not limit async', async () => {
    const tight = { ...config, tenantConcurrency: 1, busyWaitMs: 1 }
    const releases = await Promise.all([1, 2, 3].map(() => acquireReportSlot({ tier: 'async', tenantId: 't' }, tight)))
    releases.forEach((release) => release())
  })
})

describe('preview sessions', () => {
  it('a new preview of the same session aborts the previous one', () => {
    const key = previewSessionKey('t', 'u', 'builder-1')
    const first = beginPreviewSession(key)
    const second = beginPreviewSession(key)
    expect(first.signal?.aborted).toBe(true)
    expect(second.signal?.aborted).toBe(false)
    first.end()
    const third = beginPreviewSession(key)
    expect(second.signal?.aborted).toBe(true)
    third.end()
  })

  it('ignores missing or oversized session headers', () => {
    expect(previewSessionKey('t', 'u', null)).toBeNull()
    expect(previewSessionKey('t', 'u', 'x'.repeat(200))).toBeNull()
    expect(beginPreviewSession(null).signal).toBeUndefined()
  })

  it('combineSignals aborts when any input aborts', () => {
    const a = new AbortController()
    const b = new AbortController()
    const combined = combineSignals(a.signal, b.signal, undefined)
    expect(combined?.aborted).toBe(false)
    b.abort()
    expect(combined?.aborted).toBe(true)
    expect(combineSignals(undefined, null)).toBeUndefined()
  })
})

const dataset = { id: 'sales.orders', moduleId: 'sales', labelKey: 'x', entityType: 'sales:sales_order', fields: [] } as unknown as Dataset
const grouped: ReportDefinition = { type: 'grouped', fields: [], groupBy: ['status'], measures: [{ field: 'id', aggregation: 'count' }], filters: [], sort: [] }
const flat: ReportDefinition = { type: 'flat_list', fields: ['status'], filters: [], sort: [] }
const ok: ExecutionResult = { mode: 'sync', rows: [{ status: 'open', count: 1 }], total: 1, meta: { duration_ms: 1, truncated: false, cap: 1 } }

function input(definition: ReportDefinition = grouped): ExecutionInput {
  return { dataset, definition, userFeatures: new Set(['*']), tenantId: 't-tier', organizationId: 'o', userId: 'u' }
}

describe('runInTier', () => {
  afterEach(() => resetReportSlots())

  it('runs with the tier statement timeout when under budget', async () => {
    const execute = jest.fn().mockResolvedValue(ok)
    const outcome = await runInTier({ tier: 'run', input: input(), execute, config, estimate: async () => ({ scanRows: 10, seqScans: [] }) })
    expect(outcome).toEqual({ status: 'ok', result: ok, mode: 'full', estimateRows: 10 })
    expect(execute.mock.calls[0][0].timeoutMs).toBe(15000)
  })

  it('run tier escalates before the statement starts when the guard trips', async () => {
    const execute = jest.fn()
    const outcome = await runInTier({ tier: 'run', input: input(), execute, config, estimate: async () => ({ scanRows: 30_000_000, seqScans: [] }) })
    expect(outcome).toEqual({ status: 'escalate', reason: 'scan_rows', estimateRows: 30_000_000 })
    expect(execute).not.toHaveBeenCalled()
  })

  it('run tier escalates on a statement timeout', async () => {
    const execute = jest.fn().mockRejectedValue(new ReportTimeoutError(15000))
    const outcome = await runInTier({ tier: 'run', input: input(), execute, config, estimate: async () => null })
    expect(outcome).toMatchObject({ status: 'escalate', reason: 'timeout' })
  })

  it('interactive preview over the guard runs as a sample', async () => {
    const execute = jest.fn().mockResolvedValue(ok)
    const outcome = await runInTier({
      tier: 'interactive',
      allowSample: true,
      input: input(),
      execute,
      config,
      estimate: async () => ({ scanRows: 3_200_000, seqScans: [] }),
    })
    expect(outcome).toMatchObject({ status: 'ok', mode: 'sample', estimateRows: 3_200_000 })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][0]).toMatchObject({ sampleRows: 50_000, timeoutMs: 3000 })
  })

  it('interactive preview retries as a sample after a timeout, then reports too_heavy', async () => {
    const execute = jest.fn().mockRejectedValue(new ReportTimeoutError(3000))
    const outcome = await runInTier({ tier: 'interactive', allowSample: true, input: input(), execute, config, estimate: async () => null })
    expect(outcome).toEqual({ status: 'too_heavy', reason: 'timeout', estimateRows: null })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls[1][0].sampleRows).toBe(50_000)
  })

  it('concurrent runs with one share key run once, beyond the tenant slot limit', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const execute = jest.fn(async () => { await gate; return ok })
    const runs = Array.from({ length: 20 }, () =>
      runInTier({ tier: 'interactive', input: input(), execute, config, shareKey: 'interactive:tile-a', estimate: async () => null }),
    )
    release()
    const outcomes = await Promise.all(runs)
    expect(execute).toHaveBeenCalledTimes(1)
    for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'ok', result: ok })
  })

  it('a follower runs on its own when the shared run fails', async () => {
    const execute = jest.fn().mockRejectedValueOnce(new Error('leader aborted')).mockResolvedValue(ok)
    const leader = runInTier({ tier: 'run', input: input(), execute, config, shareKey: 'run:tile-b', estimate: async () => null })
    const follower = runInTier({ tier: 'run', input: input(), execute, config, shareKey: 'run:tile-b', estimate: async () => null })
    await expect(leader).rejects.toThrow('leader aborted')
    await expect(follower).resolves.toMatchObject({ status: 'ok', result: ok })
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('interactive embeds/tiles (no sample) answer too_heavy straight away', async () => {
    const execute = jest.fn()
    const outcome = await runInTier({ tier: 'interactive', input: input(), execute, config, estimate: async () => ({ scanRows: 3_000_000, seqScans: [] }) })
    expect(outcome).toMatchObject({ status: 'too_heavy', reason: 'scan_rows' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('flat lists skip the EXPLAIN guard and use a soft timeout', async () => {
    const estimate = jest.fn()
    const execute = jest.fn(() => new Promise<ExecutionResult>(() => undefined))
    const outcome = await runInTier({ tier: 'interactive', input: input(flat), execute, config: { ...config, interactiveTimeoutMs: 5 }, estimate })
    expect(estimate).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ status: 'too_heavy', reason: 'timeout' })
  })

  it('releases the concurrency slot on errors', async () => {
    const tight = { ...config, tenantConcurrency: 1, userInteractiveConcurrency: 1, busyWaitMs: 5 }
    const boom = jest.fn().mockRejectedValue(new Error('boom'))
    await expect(runInTier({ tier: 'run', input: input(), execute: boom, config: tight, estimate: async () => null })).rejects.toThrow('boom')
    const outcome = await runInTier({ tier: 'run', input: input(), execute: jest.fn().mockResolvedValue(ok), config: tight, estimate: async () => null })
    expect(outcome.status).toBe('ok')
  })
})
