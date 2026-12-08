import type { TelemetryBackendName } from './types'
import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'

/** Backend names that resolve to the OTLP provider (vendor differs only by endpoint). */
const OTLP_BACKENDS: readonly TelemetryBackendName[] = ['signoz', 'newrelic', 'otlp']
export function isOtlpBackend(name: TelemetryBackendName): boolean {
  return (OTLP_BACKENDS as readonly string[]).includes(name)
}

export const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 60_000
export const DEFAULT_METRIC_EXPORT_TIMEOUT_MS = 30_000
export const MIN_METRIC_EXPORT_INTERVAL_MS = 1_000
export const MIN_METRIC_EXPORT_TIMEOUT_MS = 1_000
const MAX_TIMER_DELAY_MS = 2_147_483_647

export type TelemetryEnv = {
  /** Active backend. Unset/unknown → 'noop' (off). */
  backend: TelemetryBackendName
  /** True unless backend is 'noop'. */
  enabled: boolean
  /** 0.0–1.0 trace sampling ratio. */
  samplingRatio: number
  /**
   * Continue the inbound HTTP trace (standard W3C extract) instead of rooting
   * per request. Default false. Set true only when embedded behind a trusted
   * upstream whose trace should continue.
   */
  trustInboundTrace: boolean
  serviceName: string
  /** OTLP endpoint (provider reads standard OTEL vars; surfaced here for diagnostics). */
  otlpEndpoint?: string
  /** OTLP metric export interval in ms (`OTEL_METRIC_EXPORT_INTERVAL`, default 60000, min 1000). */
  metricExportIntervalMs?: number
  /** OTLP metric export timeout in ms (`OTEL_METRIC_EXPORT_TIMEOUT`, default 30000, clamped <= interval). */
  metricExportTimeoutMs?: number
}

function parseBackend(raw: string | undefined): TelemetryBackendName {
  const v = (raw ?? '').trim().toLowerCase()
  return isTelemetryBackendEnabled(v) ? (v as TelemetryBackendName) : 'noop'
}

function parseSampling(raw: string | undefined, isProd: boolean): number {
  const n = Number.parseFloat((raw ?? '').trim())
  if (Number.isFinite(n) && n >= 0 && n <= 1) return n
  return isProd ? 0.1 : 1.0
}

/** Parse a boolean env flag; unset/unknown → `fallback`. */
function parseBool(raw: string | undefined, fallback: boolean): boolean {
  const v = (raw ?? '').trim().toLowerCase()
  if (v === 'true' || v === '1') return true
  if (v === 'false' || v === '0') return false
  return fallback
}

/** Parse a positive integer millisecond env value; invalid/non-positive → `fallback`, clamped to `[min, MAX_TIMER_DELAY_MS]`. */
function parsePositiveMillis(
  raw: string | undefined,
  fallback: number,
  min: number,
): number {
  const trimmed = (raw ?? '').trim()
  if (!/^\d+$/.test(trimmed)) return fallback
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(min, parsed))
}

type ResolvedTelemetryEnv = TelemetryEnv & {
  metricExportIntervalMs: number
  metricExportTimeoutMs: number
}

let cached: ResolvedTelemetryEnv | undefined

export function readTelemetryEnv(): ResolvedTelemetryEnv {
  if (cached) return cached
  const isProd = process.env.NODE_ENV === 'production'
  const backend = parseBackend(process.env.TELEMETRY_BACKEND)
  const metricExportIntervalMs = parsePositiveMillis(
    process.env.OTEL_METRIC_EXPORT_INTERVAL,
    DEFAULT_METRIC_EXPORT_INTERVAL_MS,
    MIN_METRIC_EXPORT_INTERVAL_MS,
  )
  const rawMetricExportTimeoutMs = parsePositiveMillis(
    process.env.OTEL_METRIC_EXPORT_TIMEOUT,
    DEFAULT_METRIC_EXPORT_TIMEOUT_MS,
    MIN_METRIC_EXPORT_TIMEOUT_MS,
  )
  cached = {
    backend,
    enabled: backend !== 'noop',
    samplingRatio: parseSampling(process.env.TELEMETRY_SAMPLING_RATIO, isProd),
    trustInboundTrace: parseBool(process.env.TELEMETRY_TRUST_INBOUND_TRACE, false),
    serviceName: process.env.OTEL_SERVICE_NAME?.trim() || 'open-mercato',
    otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || undefined,
    metricExportIntervalMs,
    metricExportTimeoutMs: Math.min(rawMetricExportTimeoutMs, metricExportIntervalMs),
  }
  return cached
}

/**
 * Reset the memoized env snapshot. Called by `initTelemetry()` so init always
 * resolves from the fully-loaded environment (a host may import this package
 * before its `.env` is loaded — the CLI binary does), and by jest between tests.
 */
export function resetTelemetryEnvCache(): void {
  cached = undefined
}
