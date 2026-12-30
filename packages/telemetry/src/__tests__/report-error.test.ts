import { reportError } from '../index'
import {
  createLogger,
  resetLoggerExtension,
  registerLoggerExtension,
  resetLoggerRegistry,
} from '@open-mercato/shared/lib/logger'
import {
  registerTelemetryMetricCollector,
  resetTelemetryMetricCollectors,
  resetTelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { createRuntimeMetricsSampler, type RuntimeMetricSources } from '../runtime-metrics'
import { initTelemetry, resetTelemetryInit } from '../init'
import { registerProvider, resetActiveProvider } from '../provider/registry'
import { resetTelemetryEnvCache } from '../env'
import { runSpan } from '../provider/run-span'
import type { Attributes, LogRecord, MetricPoint, Span, SpanOptions, TelemetryProvider, TraceCarrier } from '../types'

type ReportedError = {
  error: NonNullable<LogRecord['error']>
  context: { module?: string; code?: string; attributes?: Attributes }
}

class RecordingSpan implements Span {
  attributes: Record<string, unknown> = {}
  exceptions: unknown[] = []
  status: 'ok' | 'error' = 'ok'
  setAttribute(key: string, value: string | number | boolean): void {
    this.attributes[key] = value
  }
  setAttributes(attributes: Record<string, string | number | boolean | undefined>): void {
    Object.assign(this.attributes, attributes)
  }
  recordException(error: unknown): void {
    this.exceptions.push(error)
  }
  setStatus(status: 'ok' | 'error'): void {
    this.status = status
  }
  end(): void {}
}

/**
 * `withErrorSink` opts the provider into the optional `reportError` hook, so one
 * harness covers both a provider that implements it and a provider that predates
 * it (the third-party compatibility case the contract exists to protect).
 */
function recordingProvider(options?: { withErrorSink?: boolean; onReportError?: () => void }) {
  const span = new RecordingSpan()
  const logs: LogRecord[] = []
  const metrics: MetricPoint[] = []
  const reported: ReportedError[] = []
  const provider: TelemetryProvider = {
    name: 'console',
    supports: ['traces', 'metrics', 'logs', 'errors'],
    async start() {},
    async shutdown() {},
    runInSpan<T>(_name: string, _options: SpanOptions, fn: (s: Span) => T): T {
      return runSpan(span, fn)
    },
    activeSpan: () => span,
    activeTraceContext: () => undefined,
    inject: () => {},
    runInRemoteSpan<T>(_carrier: TraceCarrier, _name: string, _options: SpanOptions, fn: (s: Span) => T): T {
      return runSpan(span, fn)
    },
    emitLog: (record) => logs.push(record),
    recordMetric: (point) => metrics.push(point),
    ...(options?.withErrorSink
      ? {
        reportError: (error: NonNullable<LogRecord['error']>, context: ReportedError['context']) => {
          reported.push({ error, context })
          options.onReportError?.()
        },
      }
      : {}),
  }
  return { provider, span, logs, metrics, reported }
}

async function activate(provider: TelemetryProvider): Promise<void> {
  process.env.TELEMETRY_BACKEND = 'console'
  registerProvider(provider)
  await initTelemetry()
}

function errorLogs(logs: LogRecord[]): LogRecord[] {
  return logs.filter((record) => record.level === 'error')
}

describe('reportError policy', () => {
  beforeEach(() => {
    resetActiveProvider()
    resetTelemetryInit()
    resetTelemetryEnvCache()
    resetLoggerExtension()
    resetLoggerRegistry()
    resetTelemetryRuntime()
    delete process.env.TELEMETRY_BACKEND
  })

  afterEach(() => {
    resetTelemetryMetricCollectors()
    resetTelemetryInit()
    delete process.env.TELEMETRY_BACKEND
  })

  it('reports sampler and collector failures through an enabled provider that rejects gauges', async () => {
    const { provider, span, metrics, reported } = recordingProvider({ withErrorSink: true })
    const failure = new Error('[internal] gauge sink unavailable')
    const recordMetric = provider.recordMetric
    let rejectGauges = true
    provider.recordMetric = (point) => {
      if (rejectGauges && point.kind === 'gauge') throw failure
      recordMetric(point)
    }
    await activate(provider)
    let sample = () => {}
    const sources: RuntimeMetricSources = {
      createEventLoopDelayMonitor: () => ({
        enable() {}, disable() {}, percentile: () => 0, reset() {},
      }),
      eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }),
      memoryUsage: () => ({ rss: 123 }),
      heapSpaceStatistics: () => [],
      setInterval: (handler) => {
        sample = handler
        return { unref() {} } as unknown as ReturnType<typeof setInterval>
      },
      clearInterval() {},
    }
    const dispose = createRuntimeMetricsSampler(sources)
    try {
      expect(sample).not.toThrow()
      rejectGauges = false
      registerTelemetryMetricCollector(() => { throw failure })
      const nextCollector = jest.fn()
      registerTelemetryMetricCollector(nextCollector)
      expect(sample).not.toThrow()
      expect(nextCollector).toHaveBeenCalledTimes(1)
      expect(span.exceptions).toEqual([failure, failure])
      expect(metrics.filter((point) => point.name === 'om.errors').map((point) => point.labels))
        .toEqual([
          { module: 'telemetry', 'error.code': 'telemetry.runtime_sampling_failed' },
          { module: 'telemetry', 'error.code': 'telemetry.metric_collector_failed' },
        ])
      expect(reported.map((entry) => entry.context.code)).toEqual([
        'telemetry.runtime_sampling_failed',
        'telemetry.metric_collector_failed',
      ])
    } finally {
      dispose()
    }
  })

  it('stamps the code on the span, the log record and the metric label', async () => {
    const { provider, span, logs, metrics } = recordingProvider()
    await activate(provider)

    reportError(new Error('item rejected'), {
      module: 'data_sync',
      code: 'data_sync.item_failed',
      attributes: { runId: 'run-1' },
    })

    expect(span.attributes['error.code']).toBe('data_sync.item_failed')
    expect(span.status).toBe('error')
    const record = errorLogs(logs)[0]
    expect(record?.attributes?.['error.code']).toBe('data_sync.item_failed')
    expect(record?.attributes?.runId).toBe('run-1')
    expect(metrics.find((metric) => metric.name === 'om.errors')?.labels).toEqual({
      module: 'data_sync',
      'error.code': 'data_sync.item_failed',
    })
  })

  it('leaves callers that pass no code exactly as they were', async () => {
    const { provider, span, logs, metrics } = recordingProvider()
    await activate(provider)

    reportError(new Error('boom'), { module: 'crud' })

    expect(metrics.find((metric) => metric.name === 'om.errors')?.labels).toEqual({ module: 'crud' })
    expect(errorLogs(logs)[0]?.attributes?.['error.code']).toBeUndefined()
    expect(span.attributes['error.code']).toBeUndefined()
    expect(span.exceptions).toHaveLength(1)
  })

  it('drops a code that is not a groupable fingerprint rather than publishing it', async () => {
    const { provider, span, logs, metrics, reported } = recordingProvider({ withErrorSink: true })
    await activate(provider)

    // A metric label is unbounded cardinality and skips redaction, so the funnel
    // narrows the code once here rather than trusting every caller to.
    reportError(new Error('upstream rejected the item'), {
      module: 'integrations',
      code: 'http_404_https://erp.example.com/api/customers/jan.kowalski@example.com',
    })

    expect(metrics.find((metric) => metric.name === 'om.errors')?.labels).toEqual({ module: 'integrations' })
    expect(errorLogs(logs)[0]?.attributes?.['error.code']).toBeUndefined()
    expect(span.attributes['error.code']).toBeUndefined()
    expect(reported[0]?.context.code).toBeUndefined()
    // Dropping the fingerprint never drops the error itself.
    expect(span.exceptions).toHaveLength(1)
    expect(errorLogs(logs)).toHaveLength(1)
    expect(reported).toHaveLength(1)
  })

  it('reports every occurrence — no sampling, no suppression', async () => {
    const { provider, logs, metrics, reported } = recordingProvider({ withErrorSink: true })
    await activate(provider)

    for (let index = 0; index < 115; index += 1) {
      reportError(new Error('same failure'), { module: 'data_sync', code: 'data_sync.item_failed' })
    }

    expect(errorLogs(logs)).toHaveLength(115)
    expect(reported).toHaveLength(115)
    expect(metrics.filter((metric) => metric.name === 'om.errors')).toHaveLength(115)
  })

  it('hands the provider a serialized, redacted error in addition to span, log and metric', async () => {
    const { provider, span, logs, metrics, reported } = recordingProvider({ withErrorSink: true })
    await activate(provider)

    reportError(new Error('no user for jan.kowalski@example.com'), {
      module: 'integrations',
      code: 'integrations.log_error',
      attributes: { authorization: 'Bearer sk_live_abc', integrationId: 'sync_akeneo' },
    })

    expect(reported).toHaveLength(1)
    expect(reported[0]?.error.name).toBe('Error')
    expect(reported[0]?.error.message).toBe('no user for [redacted-email]')
    expect(reported[0]?.context.code).toBe('integrations.log_error')
    expect(reported[0]?.context.module).toBe('integrations')
    expect(reported[0]?.context.attributes?.authorization).toBe('[redacted]')
    expect(reported[0]?.context.attributes?.integrationId).toBe('sync_akeneo')
    // Carried once, in the context — a provider author following the README recipe
    // should not find it in `extra` as well as `tags`.
    expect(reported[0]?.context.attributes?.['error.code']).toBeUndefined()
    // The hook is additive: the built-in path still fires, so a provider that
    // implements it cannot make signal disappear.
    expect(span.exceptions).toHaveLength(1)
    expect(errorLogs(logs)).toHaveLength(1)
    expect(metrics.some((metric) => metric.name === 'om.errors')).toBe(true)
  })

  it('does not recurse when the reporting path itself reports', async () => {
    let nested = 0
    const { provider, logs, reported } = recordingProvider({
      withErrorSink: true,
      onReportError: () => {
        nested += 1
        if (nested > 5) return
        reportError(new Error('failure inside the error sink'), { module: 'telemetry' })
      },
    })
    await activate(provider)

    reportError(new Error('original failure'), { module: 'data_sync', code: 'data_sync.item_failed' })

    expect(reported).toHaveLength(1)
    expect(reported[0]?.error.message).toBe('original failure')
    expect(errorLogs(logs)).toHaveLength(1)
  })

  it.each(['activeSpan', 'recordException', 'setStatus', 'setAttribute', 'recordMetric'] as const)(
    'preserves the caller response and remaining signals when %s throws',
    async (hook) => {
      const { provider, span, reported, metrics } = recordingProvider({ withErrorSink: true })
      await activate(provider)
      const fail = jest.fn(() => { throw new Error('provider failed') })
      if (hook === 'activeSpan' || hook === 'recordMetric') provider[hook] = fail
      else span[hook] = fail
      const logger = { error: jest.fn(), warn: jest.fn(() => { throw new Error('log sink failed') }) }
      const original = new Error('application failure')
      const handleFailure = () => {
        reportError(original, { module: 'test', code: 'test.operation_failed', logger })
        return { status: 500, error: original }
      }
      expect(handleFailure()).toEqual({ status: 500, error: original })
      expect(fail).toHaveBeenCalled()
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(reported).toHaveLength(1)
      expect(reported[0].error.message).toBe(original.message)
      if (hook !== 'recordMetric') expect(metrics.some((point) => point.name === 'om.errors')).toBe(true)
      if (hook !== 'activeSpan' && hook !== 'setStatus') expect(span.status).toBe('error')
    },
  )

  it('survives a provider whose error sink throws, without losing any built-in signal', async () => {
    const { provider, span, logs, metrics } = recordingProvider({
      withErrorSink: true,
      onReportError: () => {
        throw new Error('sentry transport is down')
      },
    })
    await activate(provider)

    // `reportError` is called from catch blocks that still have work to do after
    // it — rethrowing the caller's error, returning a 500 with its correlation
    // header. A third-party hook must never be able to take that with it.
    expect(() =>
      reportError(new Error('item rejected'), { module: 'data_sync', code: 'data_sync.item_failed' }),
    ).not.toThrow()

    expect(span.exceptions).toHaveLength(1)
    expect(span.attributes['error.code']).toBe('data_sync.item_failed')
    expect(errorLogs(logs)).toHaveLength(1)
    expect(metrics.filter((metric) => metric.name === 'om.errors')).toHaveLength(1)
  })

  it('is unaffected by a provider without the optional error sink', async () => {
    const { provider, logs } = recordingProvider()
    await activate(provider)

    expect(() => reportError(new Error('boom'), { module: 'queue', code: 'queue.job_failed' })).not.toThrow()
    expect(errorLogs(logs)).toHaveLength(1)
  })
})


describe('reportError scoped local presentation', () => {
  beforeEach(() => {
    resetActiveProvider()
    resetTelemetryInit()
    resetTelemetryEnvCache()
    resetLoggerExtension()
    resetLoggerRegistry()
    resetTelemetryRuntime()
  })
  afterEach(() => { delete process.env.TELEMETRY_BACKEND })

  it('preserves every telemetry sink while presenting local errors and provider warnings as NDJSON', async () => {
    const { provider, span, logs, metrics, reported } = recordingProvider({
      withErrorSink: true, onReportError: () => { throw new Error('provider unavailable') },
    })
    await activate(provider)
    const lines: string[] = []
    const scoped = createLogger('telemetry', { write: record => {
      lines.push(JSON.stringify({ level: record.level, message: record.message }))
    } })
    reportError(new Error('fixture rejected'), { module: 'backups', code: 'backups.command_failed', logger: scoped })
    expect(lines.map(line => JSON.parse(line))).toEqual([
      { level: 'error', message: 'Application error reported' },
      { level: 'warn', message: 'Telemetry provider error sink failed' },
    ])
    expect(span.exceptions).toHaveLength(1)
    expect(span.status).toBe('error')
    expect(errorLogs(logs)).toHaveLength(1)
    expect(metrics.some(point => point.name === 'om.errors')).toBe(true)
    expect(reported).toHaveLength(1)
  })

  it('uses the canonical warning logger when both a provider signal and injected warning logger fail', async () => {
    const { provider } = recordingProvider({ withErrorSink: true, onReportError: () => { throw new Error('provider failed') } })
    await activate(provider)
    const warnings: string[] = []
    const dispose = registerLoggerExtension({ emit: (record) => {
      if (record.namespace === 'telemetry' && record.level === 'warn') warnings.push(record.message)
    } })
    try {
      reportError(new Error('original'), {
        module: 'test', code: 'test.operation_failed',
        logger: { error: jest.fn(), warn: () => { throw new Error('injected logger failed') } },
      })
      expect(warnings).toContain('Telemetry provider error sink failed')
    } finally {
      dispose()
    }
  })

  it('falls back to canonical logging without losing signals when an injected logger throws', async () => {
    const { provider, span, logs, metrics, reported } = recordingProvider({ withErrorSink: true })
    await activate(provider)
    const throwing = () => { throw new Error('injected logger failed') }
    expect(() => reportError(new Error('original failure'), {
      module: 'backups', code: 'backups.command_failed', logger: { error: throwing, warn: throwing },
    })).not.toThrow()
    expect(span.exceptions).toHaveLength(1)
    expect(errorLogs(logs)).toHaveLength(1)
    expect(metrics.some(point => point.name === 'om.errors')).toBe(true)
    expect(reported).toHaveLength(1)
  })

})
