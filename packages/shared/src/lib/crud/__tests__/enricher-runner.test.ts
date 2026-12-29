import { createLogger } from '../../logger'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
  type TelemetrySpan,
  type TelemetrySpanOptions,
} from '../../telemetry/runtime'
import { registerResponseEnrichers } from '../enricher-registry'
import {
  applyResponseEnricherToRecord,
  applyResponseEnrichers,
} from '../enricher-runner'
import type {
  EnricherContext,
  EnricherRegistryEntry,
  ResponseEnricher,
} from '../response-enricher'

jest.mock('../../logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const logger = createLogger('shared').child({ component: 'umes' })
const loggerDebug = logger.debug as jest.Mock
const loggerWarn = logger.warn as jest.Mock
const loggerError = logger.error as jest.Mock

const context: EnricherContext = {
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
  em: {},
  container: {},
}

function makeEntry(id: string): EnricherRegistryEntry {
  const enricher: ResponseEnricher<Record<string, unknown>, Record<string, unknown>> = {
    id,
    targetEntity: 'customers.person',
    enrichOne: async (record) => record,
    enrichMany: async (records) => records,
  }
  return { moduleId: 'test', enricher }
}

function makeCriticalEnrichingEntry(id: string): EnricherRegistryEntry {
  const entry = makeEntry(id)
  entry.enricher.critical = true
  entry.enricher.enrichMany = async (records) =>
    records.map((record) => ({ ...record, enriched: true }))
  entry.enricher.enrichOne = async (record) => ({ ...record, enriched: true })
  return entry
}

function mockNow(values: number[]): jest.SpyInstance<number, []> {
  let index = 0
  return jest.spyOn(performance, 'now').mockImplementation(() => {
    const value = values[index]
    if (value === undefined) {
      throw new Error('[internal] Missing mocked performance.now() value')
    }
    index += 1
    return value
  })
}

function makeRuntime(
  overrides: Partial<TelemetryRuntime> & { recordHistogram?: jest.Mock } = {},
): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHistogram: jest.fn(),
    recordHttpDuration: () => {},
    reportError: jest.fn(),
    shutdown: async () => {},
    ...overrides,
  }
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['Date'] })
  loggerDebug.mockClear()
  loggerWarn.mockClear()
  loggerError.mockClear()
  resetTelemetryRuntime()
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
  resetTelemetryRuntime()
})

describe('enricher performance reporting', () => {
  it('throttles terminal slow logs per enricher and reports suppressed observations', async () => {
    const entry = makeEntry('test.throttle')
    mockNow([0, 600, 1_000, 1_700, 2_000, 2_900, 31_000, 31_800])

    for (let attempt = 0; attempt < 4; attempt += 1) {
      await applyResponseEnrichers([{ id: 'person-1' }], 'customers.person', context, [entry])
    }

    expect(loggerError).toHaveBeenCalledTimes(2)
    expect(loggerError).toHaveBeenNthCalledWith(1, 'Enricher exceeded slow threshold', {
      enricherId: 'test.throttle',
      elapsedMs: 600,
      thresholdMs: 500,
      suppressedCount: 0,
      maxElapsedMs: 600,
    })
    expect(loggerError).toHaveBeenNthCalledWith(2, 'Enricher exceeded slow threshold', {
      enricherId: 'test.throttle',
      elapsedMs: 800,
      thresholdMs: 500,
      suppressedCount: 2,
      maxElapsedMs: 900,
    })
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  it('routes the diagnostic threshold to debug and the terminal threshold to error', async () => {
    mockNow([0, 100, 1_000, 1_150, 2_000, 2_600])

    await applyResponseEnrichers(
      [{ id: 'person-1' }],
      'customers.person',
      context,
      [makeEntry('test.fast')],
    )
    await applyResponseEnrichers(
      [{ id: 'person-1' }],
      'customers.person',
      context,
      [makeEntry('test.diagnostic')],
    )
    await applyResponseEnrichers(
      [{ id: 'person-1' }],
      'customers.person',
      context,
      [makeEntry('test.terminal')],
    )

    expect(loggerDebug).toHaveBeenCalledTimes(1)
    expect(loggerDebug).toHaveBeenCalledWith('Enricher exceeded slow threshold', {
      enricherId: 'test.diagnostic',
      elapsedMs: 150,
      thresholdMs: 100,
    })
    expect(loggerError).toHaveBeenCalledTimes(1)
    expect(loggerError).toHaveBeenCalledWith(
      'Enricher exceeded slow threshold',
      expect.objectContaining({
        enricherId: 'test.terminal',
        elapsedMs: 600,
        thresholdMs: 500,
      }),
    )
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  it('emits list and record duration histograms only through an active runtime', async () => {
    const recordHistogram = jest.fn()
    registerTelemetryRuntime(makeRuntime({ recordHistogram }))
    mockNow([0, 250, 1_000, 1_050])

    await applyResponseEnrichers(
      [{ id: 'person-1' }],
      'customers.person',
      context,
      [makeEntry('test.metric-list')],
    )
    await applyResponseEnricherToRecord(
      { id: 'person-1' },
      'customers.person',
      context,
      [makeEntry('test.metric-record')],
    )

    expect(recordHistogram).toHaveBeenNthCalledWith(
      1,
      'om.enricher.duration',
      0.25,
      { 'enricher.id': 'test.metric-list', outcome: 'success' },
      's',
    )
    expect(recordHistogram).toHaveBeenNthCalledWith(
      2,
      'om.enricher.duration',
      0.05,
      { 'enricher.id': 'test.metric-record', outcome: 'success' },
      's',
    )
  })

  it('logs slow enrichers on the detail path as well as the list path', async () => {
    mockNow([0, 150, 1_000, 1_650])

    await applyResponseEnricherToRecord(
      { id: 'person-1' },
      'customers.person',
      context,
      [makeEntry('test.detail-diagnostic')],
    )
    await applyResponseEnricherToRecord(
      { id: 'person-1' },
      'customers.person',
      context,
      [makeEntry('test.detail-terminal')],
    )

    expect(loggerDebug).toHaveBeenCalledWith('Enricher exceeded slow threshold', {
      enricherId: 'test.detail-diagnostic',
      elapsedMs: 150,
      thresholdMs: 100,
    })
    expect(loggerError).toHaveBeenCalledWith(
      'Enricher exceeded slow threshold',
      expect.objectContaining({
        enricherId: 'test.detail-terminal',
        elapsedMs: 650,
        thresholdMs: 500,
      }),
    )
  })

  it('preserves successful critical enrichment and throttles the warning per enricher when histogram recording fails', async () => {
    const entry = makeCriticalEnrichingEntry('test.metric-failure')
    const otherEntry = makeCriticalEnrichingEntry('test.metric-failure-other')
    const telemetryError = new Error('[internal] Telemetry provider failed')
    const recordHistogram = jest.fn(() => {
      throw telemetryError
    })
    registerTelemetryRuntime(makeRuntime({ recordHistogram }))
    mockNow([0, 25, 1_000, 1_010, 2_000, 2_020, 31_000, 31_030])

    const listResult = await applyResponseEnrichers(
      [{ id: 'person-1' }],
      'customers.person',
      context,
      [entry],
    )
    const recordResult = await applyResponseEnricherToRecord(
      { id: 'person-1' },
      'customers.person',
      context,
      [entry],
    )

    expect(listResult).toEqual({
      items: [{ id: 'person-1', enriched: true }],
      _meta: { enrichedBy: ['test.metric-failure'] },
    })
    expect(recordResult).toEqual({
      record: { id: 'person-1', enriched: true },
      _meta: { enrichedBy: ['test.metric-failure'] },
    })
    expect(recordHistogram).toHaveBeenCalledTimes(2)
    expect(loggerWarn).toHaveBeenCalledTimes(1)
    expect(loggerWarn).toHaveBeenCalledWith('Enricher duration metric recording failed', {
      enricherId: 'test.metric-failure',
      metric: 'om.enricher.duration',
      err: telemetryError,
    })

    const otherRecordResult = await applyResponseEnricherToRecord(
      { id: 'person-1' },
      'customers.person',
      context,
      [otherEntry],
    )

    expect(otherRecordResult).toEqual({
      record: { id: 'person-1', enriched: true },
      _meta: { enrichedBy: ['test.metric-failure-other'] },
    })
    expect(loggerWarn).toHaveBeenCalledTimes(2)
    expect(loggerWarn).toHaveBeenNthCalledWith(2, 'Enricher duration metric recording failed', {
      enricherId: 'test.metric-failure-other',
      metric: 'om.enricher.duration',
      err: telemetryError,
    })

    await applyResponseEnrichers([{ id: 'person-1' }], 'customers.person', context, [entry])

    expect(recordHistogram).toHaveBeenCalledTimes(4)
    expect(loggerWarn).toHaveBeenCalledTimes(3)
    expect(loggerWarn).toHaveBeenNthCalledWith(3, 'Enricher duration metric recording failed', {
      enricherId: 'test.metric-failure',
      metric: 'om.enricher.duration',
      err: telemetryError,
    })
  })

  it('records outcome=error and reports non-critical failures once inside the enricher span on list and detail paths', async () => {
    const recordHistogram = jest.fn()
    let activeSpanName: string | null = null
    const reportError = jest.fn(() => {
      expect(activeSpanName).not.toBeNull()
    })
    const withSpan = jest.fn(
      <T,>(name: string, fn: (span: TelemetrySpan) => T, _options?: TelemetrySpanOptions): T => {
        activeSpanName = name
        const span: TelemetrySpan = { setAttributes: jest.fn() }
        const out = fn(span)
        if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
          return (out as unknown as Promise<unknown>).finally(() => {
            activeSpanName = null
          }) as unknown as T
        }
        activeSpanName = null
        return out
      },
    )
    registerTelemetryRuntime(makeRuntime({ recordHistogram, reportError, withSpan }))
    mockNow([0, 40, 100, 130])

    const listFailure = new Error('list boom')
    const listEntry = makeEntry('test.non-critical-list-error')
    listEntry.enricher.fallback = { badge: 'fallback' }
    listEntry.enricher.enrichMany = async () => {
      throw listFailure
    }

    const detailFailure = new Error('detail boom')
    const detailEntry = makeEntry('test.non-critical-detail-error')
    detailEntry.enricher.fallback = { badge: 'fallback' }
    detailEntry.enricher.enrichOne = async () => {
      throw detailFailure
    }

    const listResult = await applyResponseEnrichers(
      [{ id: 'person-1' }],
      'customers.person',
      context,
      [listEntry],
    )
    const detailResult = await applyResponseEnricherToRecord(
      { id: 'person-1' },
      'customers.person',
      context,
      [detailEntry],
    )

    expect(listResult).toEqual({
      items: [{ id: 'person-1', badge: 'fallback' }],
      _meta: {
        enrichedBy: [],
        enricherErrors: ['test.non-critical-list-error'],
      },
    })
    expect(detailResult).toEqual({
      record: { id: 'person-1', badge: 'fallback' },
      _meta: {
        enrichedBy: [],
        enricherErrors: ['test.non-critical-detail-error'],
      },
    })

    expect(recordHistogram).toHaveBeenNthCalledWith(
      1,
      'om.enricher.duration',
      0.04,
      { 'enricher.id': 'test.non-critical-list-error', outcome: 'error' },
      's',
    )
    expect(recordHistogram).toHaveBeenNthCalledWith(
      2,
      'om.enricher.duration',
      0.03,
      { 'enricher.id': 'test.non-critical-detail-error', outcome: 'error' },
      's',
    )

    expect(reportError).toHaveBeenCalledTimes(2)
    expect(reportError).toHaveBeenNthCalledWith(1, listFailure, {
      module: 'umes',
      code: 'umes.enricher_failed',
      attributes: {
        'enricher.id': 'test.non-critical-list-error',
        'enricher.target_entity': 'customers.person',
      },
    })
    expect(reportError).toHaveBeenNthCalledWith(2, detailFailure, {
      module: 'umes',
      code: 'umes.enricher_failed',
      attributes: {
        'enricher.id': 'test.non-critical-detail-error',
        'enricher.target_entity': 'customers.person',
      },
    })
    expect(loggerWarn).toHaveBeenCalledTimes(2)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('records outcome=timeout and reports non-critical timeouts once on list and detail paths', async () => {
    const recordHistogram = jest.fn()
    const reportError = jest.fn()
    registerTelemetryRuntime(makeRuntime({ recordHistogram, reportError }))
    mockNow([0, 50, 100, 175])

    const listEntry = makeEntry('test.non-critical-list-timeout')
    listEntry.enricher.timeout = 50
    listEntry.enricher.fallback = { status: 'stale' }
    listEntry.enricher.enrichMany = () => new Promise(() => {})

    const detailEntry = makeEntry('test.non-critical-detail-timeout')
    detailEntry.enricher.timeout = 75
    detailEntry.enricher.fallback = { status: 'stale' }
    detailEntry.enricher.enrichOne = () => new Promise(() => {})

    const listPromise = applyResponseEnrichers(
      [{ id: 'person-1' }],
      'customers.person',
      context,
      [listEntry],
    )
    await jest.advanceTimersByTimeAsync(50)
    const listResult = await listPromise

    const detailPromise = applyResponseEnricherToRecord(
      { id: 'person-1' },
      'customers.person',
      context,
      [detailEntry],
    )
    await jest.advanceTimersByTimeAsync(75)
    const detailResult = await detailPromise

    expect(listResult).toEqual({
      items: [{ id: 'person-1', status: 'stale' }],
      _meta: {
        enrichedBy: [],
        enricherErrors: ['test.non-critical-list-timeout'],
      },
    })
    expect(detailResult).toEqual({
      record: { id: 'person-1', status: 'stale' },
      _meta: {
        enrichedBy: [],
        enricherErrors: ['test.non-critical-detail-timeout'],
      },
    })

    expect(recordHistogram).toHaveBeenNthCalledWith(
      1,
      'om.enricher.duration',
      0.05,
      { 'enricher.id': 'test.non-critical-list-timeout', outcome: 'timeout' },
      's',
    )
    expect(recordHistogram).toHaveBeenNthCalledWith(
      2,
      'om.enricher.duration',
      0.075,
      { 'enricher.id': 'test.non-critical-detail-timeout', outcome: 'timeout' },
      's',
    )

    expect(reportError).toHaveBeenCalledTimes(2)
    expect(reportError).toHaveBeenNthCalledWith(1, expect.any(Error), {
      module: 'umes',
      code: 'umes.enricher_timeout',
      attributes: {
        'enricher.id': 'test.non-critical-list-timeout',
        'enricher.target_entity': 'customers.person',
      },
    })
    expect(reportError).toHaveBeenNthCalledWith(2, expect.any(Error), {
      module: 'umes',
      code: 'umes.enricher_timeout',
      attributes: {
        'enricher.id': 'test.non-critical-detail-timeout',
        'enricher.target_entity': 'customers.person',
      },
    })
    expect(jest.getTimerCount()).toBe(0)
  })

  it('rethrows critical failures and timeouts with duration metrics and without double-reporting', async () => {
    const recordHistogram = jest.fn()
    const reportError = jest.fn()
    registerTelemetryRuntime(makeRuntime({ recordHistogram, reportError }))
    mockNow([0, 20, 100, 150])

    const criticalErr = new Error('critical failure')
    const errorEntry = makeEntry('test.critical-error')
    errorEntry.enricher.critical = true
    errorEntry.enricher.enrichMany = async () => {
      throw criticalErr
    }

    const timeoutEntry = makeEntry('test.critical-timeout')
    timeoutEntry.enricher.critical = true
    timeoutEntry.enricher.timeout = 50
    timeoutEntry.enricher.enrichOne = () => new Promise(() => {})

    await expect(
      applyResponseEnrichers([{ id: 'person-1' }], 'customers.person', context, [errorEntry]),
    ).rejects.toBe(criticalErr)

    const timeoutAssertion = expect(
      applyResponseEnricherToRecord({ id: 'person-1' }, 'customers.person', context, [timeoutEntry]),
    ).rejects.toThrow('Enricher timed out after 50ms')
    await jest.advanceTimersByTimeAsync(50)
    await timeoutAssertion

    expect(recordHistogram).toHaveBeenNthCalledWith(
      1,
      'om.enricher.duration',
      0.02,
      { 'enricher.id': 'test.critical-error', outcome: 'error' },
      's',
    )
    expect(recordHistogram).toHaveBeenNthCalledWith(
      2,
      'om.enricher.duration',
      0.05,
      { 'enricher.id': 'test.critical-timeout', outcome: 'timeout' },
      's',
    )
    expect(reportError).not.toHaveBeenCalled()
    expect(loggerWarn).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
  })

  it('clears timeout timers immediately after fast list and detail enrichers finish', async () => {
    expect(jest.getTimerCount()).toBe(0)

    await applyResponseEnrichers(
      [{ id: 'person-1' }],
      'customers.person',
      context,
      [makeEntry('test.fast-timer-list')],
    )
    expect(jest.getTimerCount()).toBe(0)

    await applyResponseEnricherToRecord(
      { id: 'person-1' },
      'customers.person',
      context,
      [makeEntry('test.fast-timer-detail')],
    )
    expect(jest.getTimerCount()).toBe(0)
  })

  it('wraps cache-miss executions in enricher spans with bounded attributes and skips spans on cache hits', async () => {
    const recordHistogram = jest.fn()
    const withSpan = jest.fn(
      <T,>(_name: string, fn: (span: TelemetrySpan) => T, _options?: TelemetrySpanOptions): T =>
        fn({ setAttributes: jest.fn() }),
    )
    registerTelemetryRuntime(makeRuntime({ recordHistogram, withSpan }))

    const cacheEntries = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => cacheEntries.get(key) ?? null),
      set: jest.fn(async (key: string, value: unknown) => {
        cacheEntries.set(key, value)
      }),
    }
    const cacheContext: EnricherContext = {
      ...context,
      container: { resolve: () => cache },
    }

    const entry = makeEntry('test.span-cached')
    entry.enricher.cache = { strategy: 'read-through', ttl: 60_000 }
    entry.enricher.enrichMany = async (records) =>
      records.map((record) => ({ ...record, badge: 'ok' }))
    entry.enricher.enrichOne = async (record) => ({ ...record, badge: 'ok' })

    // Cache miss -> opens span and records duration
    await applyResponseEnrichers([{ id: 'person-1' }], 'customers.person', cacheContext, [entry])
    // Cache hit -> skips span and duration metric
    await applyResponseEnrichers([{ id: 'person-1' }], 'customers.person', cacheContext, [entry])
    // Detail cache miss -> opens span and records duration
    await applyResponseEnricherToRecord({ id: 'person-1' }, 'customers.person', cacheContext, [entry])
    // Detail cache hit -> skips span and duration metric
    await applyResponseEnricherToRecord({ id: 'person-1' }, 'customers.person', cacheContext, [entry])

    expect(withSpan).toHaveBeenCalledTimes(2)
    expect(withSpan).toHaveBeenNthCalledWith(
      1,
      'enricher test.span-cached',
      expect.any(Function),
      {
        kind: 'internal',
        attributes: {
          'enricher.id': 'test.span-cached',
          'enricher.target_entity': 'customers.person',
        },
      },
    )
    expect(withSpan).toHaveBeenNthCalledWith(
      2,
      'enricher test.span-cached',
      expect.any(Function),
      {
        kind: 'internal',
        attributes: {
          'enricher.id': 'test.span-cached',
          'enricher.target_entity': 'customers.person',
        },
      },
    )
    expect(recordHistogram).toHaveBeenCalledTimes(2)
  })

  it('isolates span setup failures so enrichment still succeeds', async () => {
    const spanSetupError = new Error('broken tracer')
    const reportError = jest.fn()
    const withSpan = jest.fn(() => {
      throw spanSetupError
    })
    registerTelemetryRuntime(makeRuntime({ reportError, withSpan }))

    const entry = makeCriticalEnrichingEntry('test.span-setup-failure')
    const result = await applyResponseEnrichers(
      [{ id: 'person-1' }],
      'customers.person',
      context,
      [entry],
    )

    expect(result).toEqual({
      items: [{ id: 'person-1', enriched: true }],
      _meta: { enrichedBy: ['test.span-setup-failure'] },
    })
    expect(reportError).toHaveBeenCalledWith(spanSetupError, {
      module: 'umes',
      code: 'umes.enricher_span_setup_failed',
      attributes: {
        'enricher.id': 'test.span-setup-failure',
        'enricher.target_entity': 'customers.person',
      },
    })
  })
})

describe('enricher runner', () => {
  it('partitions wildcard read-through cache entries by concrete entity', async () => {
    const cacheEntries = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => cacheEntries.get(key)),
      set: jest.fn(async (key: string, value: unknown) => {
        cacheEntries.set(key, value)
      }),
    }
    const enrichOne = jest.fn(
      async (record: Record<string, unknown>, context: EnricherContext) => ({
        ...record,
        enrichedFrom: context.targetEntity,
      }),
    )
    const enricher: ResponseEnricher<
      Record<string, unknown>,
      { enrichedFrom: string | undefined }
    > = {
      id: 'test.wildcard-cache',
      targetEntity: '*',
      timeout: 10,
      cache: { strategy: 'read-through', ttl: 60_000 },
      enrichOne,
    }
    registerResponseEnrichers([{ moduleId: 'test', enrichers: [enricher] }])

    const cacheContext: EnricherContext = {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-1',
      em: {},
      container: { resolve: () => cache },
    }

    const personResult = await applyResponseEnricherToRecord(
      { id: 'shared-id' },
      'customers.person',
      cacheContext,
    )
    const orderResult = await applyResponseEnricherToRecord(
      { id: 'shared-id' },
      'sales.order',
      cacheContext,
    )

    expect(personResult.record).toMatchObject({ enrichedFrom: 'customers.person' })
    expect(orderResult.record).toMatchObject({ enrichedFrom: 'sales.order' })
    expect(enrichOne).toHaveBeenCalledTimes(2)
    expect(Array.from(cacheEntries.keys())).toEqual([
      expect.stringContaining('entity:customers.person'),
      expect.stringContaining('entity:sales.order'),
    ])
  })
})
