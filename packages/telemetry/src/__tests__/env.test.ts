import {
  DEFAULT_METRIC_EXPORT_INTERVAL_MS,
  DEFAULT_METRIC_EXPORT_TIMEOUT_MS,
  MIN_METRIC_EXPORT_INTERVAL_MS,
  MIN_METRIC_EXPORT_TIMEOUT_MS,
  isOtlpBackend,
  readTelemetryEnv,
  resetTelemetryEnvCache,
} from '../env'

const SAVED = { ...process.env }

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  resetTelemetryEnvCache()
}

afterEach(() => {
  process.env = { ...SAVED }
  resetTelemetryEnvCache()
})

describe('readTelemetryEnv', () => {
  it('defaults to the noop backend (off) when TELEMETRY_BACKEND is unset', () => {
    setEnv({ TELEMETRY_BACKEND: undefined })
    const env = readTelemetryEnv()
    expect(env.backend).toBe('noop')
    expect(env.enabled).toBe(false)
  })

  it('treats an unknown backend as noop', () => {
    setEnv({ TELEMETRY_BACKEND: 'datadog-lol' })
    expect(readTelemetryEnv().backend).toBe('noop')
  })

  it('accepts signoz/console and marks them enabled', () => {
    setEnv({ TELEMETRY_BACKEND: 'signoz' })
    expect(readTelemetryEnv()).toMatchObject({ backend: 'signoz', enabled: true })
    setEnv({ TELEMETRY_BACKEND: 'console' })
    expect(readTelemetryEnv()).toMatchObject({ backend: 'console', enabled: true })
  })

  it('accepts newrelic/otlp as OTLP backends (same seam, vendor by endpoint)', () => {
    setEnv({ TELEMETRY_BACKEND: 'newrelic' })
    expect(readTelemetryEnv()).toMatchObject({ backend: 'newrelic', enabled: true })
    setEnv({ TELEMETRY_BACKEND: 'otlp' })
    expect(readTelemetryEnv()).toMatchObject({ backend: 'otlp', enabled: true })
    expect(isOtlpBackend('newrelic')).toBe(true)
    expect(isOtlpBackend('otlp')).toBe(true)
    expect(isOtlpBackend('signoz')).toBe(true)
    expect(isOtlpBackend('console')).toBe(false)
    expect(isOtlpBackend('noop')).toBe(false)
  })

  it('parses sampling ratio and falls back / clamps invalid values', () => {
    setEnv({ TELEMETRY_SAMPLING_RATIO: '0.25', NODE_ENV: 'development' })
    expect(readTelemetryEnv().samplingRatio).toBe(0.25)
    setEnv({ TELEMETRY_SAMPLING_RATIO: '5', NODE_ENV: 'development' })
    expect(readTelemetryEnv().samplingRatio).toBe(1.0) // out of range -> dev default
    setEnv({ TELEMETRY_SAMPLING_RATIO: undefined, NODE_ENV: 'development' })
    expect(readTelemetryEnv().samplingRatio).toBe(1.0)
  })

  it('trust-inbound-trace defaults off (root-per-request), explicit values parse', () => {
    setEnv({ TELEMETRY_TRUST_INBOUND_TRACE: undefined })
    expect(readTelemetryEnv().trustInboundTrace).toBe(false)
    setEnv({ TELEMETRY_TRUST_INBOUND_TRACE: 'true' })
    expect(readTelemetryEnv().trustInboundTrace).toBe(true)
    setEnv({ TELEMETRY_TRUST_INBOUND_TRACE: '1' })
    expect(readTelemetryEnv().trustInboundTrace).toBe(true)
    setEnv({ TELEMETRY_TRUST_INBOUND_TRACE: 'false' })
    expect(readTelemetryEnv().trustInboundTrace).toBe(false)
    setEnv({ TELEMETRY_TRUST_INBOUND_TRACE: 'garbage' })
    expect(readTelemetryEnv().trustInboundTrace).toBe(false)
  })

  it('defaults metric export interval and timeout to OpenTelemetry defaults (60000 ms / 30000 ms)', () => {
    setEnv({
      OTEL_METRIC_EXPORT_INTERVAL: undefined,
      OTEL_METRIC_EXPORT_TIMEOUT: undefined,
    })
    const env = readTelemetryEnv()
    expect(env.metricExportIntervalMs).toBe(DEFAULT_METRIC_EXPORT_INTERVAL_MS)
    expect(env.metricExportTimeoutMs).toBe(DEFAULT_METRIC_EXPORT_TIMEOUT_MS)
  })

  it('parses valid OTEL_METRIC_EXPORT_INTERVAL and OTEL_METRIC_EXPORT_TIMEOUT values', () => {
    setEnv({
      OTEL_METRIC_EXPORT_INTERVAL: '10000',
      OTEL_METRIC_EXPORT_TIMEOUT: '5000',
    })
    expect(readTelemetryEnv()).toMatchObject({
      metricExportIntervalMs: 10_000,
      metricExportTimeoutMs: 5_000,
    })

    setEnv({
      OTEL_METRIC_EXPORT_INTERVAL: ' 15000 ',
      OTEL_METRIC_EXPORT_TIMEOUT: ' 8000 ',
    })
    expect(readTelemetryEnv()).toMatchObject({
      metricExportIntervalMs: 15_000,
      metricExportTimeoutMs: 8_000,
    })
  })

  it('clamps metric export timeout to the interval when interval is below default 30s timeout or explicit timeout', () => {
    setEnv({
      OTEL_METRIC_EXPORT_INTERVAL: '10000',
      OTEL_METRIC_EXPORT_TIMEOUT: undefined,
    })
    expect(readTelemetryEnv()).toMatchObject({
      metricExportIntervalMs: 10_000,
      metricExportTimeoutMs: 10_000,
    })

    setEnv({
      OTEL_METRIC_EXPORT_INTERVAL: '10000',
      OTEL_METRIC_EXPORT_TIMEOUT: '25000',
    })
    expect(readTelemetryEnv()).toMatchObject({
      metricExportIntervalMs: 10_000,
      metricExportTimeoutMs: 10_000,
    })

    setEnv({
      OTEL_METRIC_EXPORT_INTERVAL: undefined,
      OTEL_METRIC_EXPORT_TIMEOUT: '90000',
    })
    expect(readTelemetryEnv()).toMatchObject({
      metricExportIntervalMs: DEFAULT_METRIC_EXPORT_INTERVAL_MS,
      metricExportTimeoutMs: DEFAULT_METRIC_EXPORT_INTERVAL_MS,
    })
  })

  it('clamps positive sub-minimum values to 1000 ms and oversized values to 32-bit timer max', () => {
    setEnv({
      OTEL_METRIC_EXPORT_INTERVAL: '500',
      OTEL_METRIC_EXPORT_TIMEOUT: '250',
    })
    expect(readTelemetryEnv()).toMatchObject({
      metricExportIntervalMs: MIN_METRIC_EXPORT_INTERVAL_MS,
      metricExportTimeoutMs: MIN_METRIC_EXPORT_TIMEOUT_MS,
    })

    setEnv({
      OTEL_METRIC_EXPORT_INTERVAL: '3000000000',
      OTEL_METRIC_EXPORT_TIMEOUT: '3000000000',
    })
    expect(readTelemetryEnv()).toMatchObject({
      metricExportIntervalMs: 2_147_483_647,
      metricExportTimeoutMs: 2_147_483_647,
    })
  })

  it.each([
    '',
    '   ',
    'abc',
    '10000ms',
    '10.5',
    '0',
    '-1000',
    'NaN',
    'Infinity',
    '99999999999999999999',
  ])('falls back to defaults when metric export env var is invalid (%j)', (invalidValue) => {
    setEnv({
      OTEL_METRIC_EXPORT_INTERVAL: invalidValue,
      OTEL_METRIC_EXPORT_TIMEOUT: invalidValue,
    })
    const env = readTelemetryEnv()
    expect(env.metricExportIntervalMs).toBe(DEFAULT_METRIC_EXPORT_INTERVAL_MS)
    expect(env.metricExportTimeoutMs).toBe(DEFAULT_METRIC_EXPORT_TIMEOUT_MS)
  })
})
