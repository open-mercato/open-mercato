/**
 * Phase 0 PoC configuration (poc/apm-phase0 branch only, never merged).
 * Every knob has a default taken from the APM research report (§8.3, §8.5).
 */
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'

export type ApmConfig = {
  databaseUrl: string | null
  bucketMs: number
  ioTimeoutMs: number
  maxBufferBytes: number
  breakerFailures: number
  breakerOpenMs: number
  breakerMaxOpenMs: number
  maxRoutes: number
  maxFingerprints: number
  maxSqlKeyLength: number
  maxFingerprintKeyBytes: number
  fingerprintCacheSize: number
  fingerprintCacheMaxTextLength: number
  maxMetricNames: number
  maxMetricLabelValues: number
  slowRequestMs: number
  slowQueryMs: number
  maxSamplesPerWindow: number
  statsLogMs: number
  poolMax: number
  tenantHealth: boolean
  maxTenants: number
}

export const APM_DEFAULTS: ApmConfig = {
  databaseUrl: null,
  bucketMs: 60_000,
  ioTimeoutMs: 3_000,
  maxBufferBytes: 32 * 1024 * 1024,
  breakerFailures: 3,
  breakerOpenMs: 30_000,
  breakerMaxOpenMs: 300_000,
  maxRoutes: 500,
  maxFingerprints: 5_000,
  maxSqlKeyLength: 1_024,
  maxFingerprintKeyBytes: 8 * 1024 * 1024,
  fingerprintCacheSize: 2_000,
  fingerprintCacheMaxTextLength: 4_096,
  maxMetricNames: 200,
  maxMetricLabelValues: 16,
  slowRequestMs: 1_000,
  slowQueryMs: 500,
  maxSamplesPerWindow: 100,
  statsLogMs: 60_000,
  poolMax: 2,
  tenantHealth: true,
  maxTenants: 1_000,
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  return parseNumberWithDefault(env[name], fallback, { min, integer: true })
}

export type TenantHealthFlag = { enabled: boolean; invalid: boolean }

export function resolveTenantHealthFlag(raw: string | undefined): TenantHealthFlag {
  const trimmed = raw?.trim()
  if (!trimmed) return { enabled: APM_DEFAULTS.tenantHealth, invalid: false }
  const parsed = parseBooleanToken(trimmed)
  if (parsed === null) return { enabled: true, invalid: true }
  return { enabled: parsed, invalid: false }
}

function normalizeUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim()
  return trimmed ? trimmed : null
}

export function resolveApmConfig(env: NodeJS.ProcessEnv = process.env): ApmConfig {
  return {
    databaseUrl: normalizeUrl(env.OM_APM_DATABASE_URL),
    bucketMs: readInt(env, 'OM_APM_BUCKET_MS', APM_DEFAULTS.bucketMs, 1_000),
    ioTimeoutMs: readInt(env, 'OM_APM_IO_TIMEOUT_MS', APM_DEFAULTS.ioTimeoutMs, 100),
    maxBufferBytes: readInt(env, 'OM_APM_MAX_BUFFER_BYTES', APM_DEFAULTS.maxBufferBytes, 64 * 1024),
    breakerFailures: readInt(env, 'OM_APM_BREAKER_FAILURES', APM_DEFAULTS.breakerFailures, 1),
    breakerOpenMs: readInt(env, 'OM_APM_BREAKER_OPEN_MS', APM_DEFAULTS.breakerOpenMs, 1_000),
    breakerMaxOpenMs: readInt(env, 'OM_APM_BREAKER_MAX_OPEN_MS', APM_DEFAULTS.breakerMaxOpenMs, 1_000),
    maxRoutes: readInt(env, 'OM_APM_MAX_ROUTES', APM_DEFAULTS.maxRoutes, 1),
    maxFingerprints: readInt(env, 'OM_APM_MAX_SQL_FINGERPRINTS', APM_DEFAULTS.maxFingerprints, 1),
    maxSqlKeyLength: readInt(env, 'OM_APM_MAX_SQL_KEY_LENGTH', APM_DEFAULTS.maxSqlKeyLength, 64),
    maxFingerprintKeyBytes: readInt(env, 'OM_APM_MAX_SQL_KEY_BYTES', APM_DEFAULTS.maxFingerprintKeyBytes, 1_024),
    fingerprintCacheSize: readInt(env, 'OM_APM_FINGERPRINT_CACHE_SIZE', APM_DEFAULTS.fingerprintCacheSize, 0),
    fingerprintCacheMaxTextLength: APM_DEFAULTS.fingerprintCacheMaxTextLength,
    maxMetricNames: readInt(env, 'OM_APM_MAX_METRICS', APM_DEFAULTS.maxMetricNames, 1),
    maxMetricLabelValues: readInt(env, 'OM_APM_MAX_METRIC_LABEL_VALUES', APM_DEFAULTS.maxMetricLabelValues, 1),
    slowRequestMs: readInt(env, 'OM_APM_SLOW_REQUEST_MS', APM_DEFAULTS.slowRequestMs, 0),
    slowQueryMs: readInt(env, 'OM_APM_SLOW_QUERY_MS', APM_DEFAULTS.slowQueryMs, 0),
    maxSamplesPerWindow: readInt(env, 'OM_APM_MAX_SAMPLES_PER_WINDOW', APM_DEFAULTS.maxSamplesPerWindow, 0),
    statsLogMs: readInt(env, 'OM_APM_STATS_LOG_MS', APM_DEFAULTS.statsLogMs, 1_000),
    poolMax: readInt(env, 'OM_APM_POOL_MAX', APM_DEFAULTS.poolMax, 1),
    tenantHealth: resolveTenantHealthFlag(env.OM_APM_TENANT_HEALTH).enabled,
    maxTenants: readInt(env, 'OM_APM_MAX_TENANTS', APM_DEFAULTS.maxTenants, 1),
  }
}
