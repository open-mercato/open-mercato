import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

export type ApmTenantAttributionMode = 'health' | 'off'
export type ApmRlClientHintMode = 'off' | 'masked'

export type ApmConfig = {
  enterpriseModulesEnabled: boolean
  moduleFlagEnabled: boolean
  collectionEnabled: boolean
  databaseUrl: string | null
  databaseSsl: boolean
  databaseSslRejectUnauthorized: boolean
  autoMigrate: boolean
  startupTimeoutMs: number
  allowSharedPgCluster: boolean
  tenantAttribution: ApmTenantAttributionMode
  sloLatencyMs: number
  sloTargetPct: number
  critical5xxPct: number
  maxRoutes: number
  maxTenants: number
  retention5mDays: number
  retention1hDays: number
  isProduction: boolean
  appVersion: string | null
  rlEnabled: boolean
  rlOffendersEnabled: boolean
  rlHashKey: string | null
  rlClientHint: ApmRlClientHintMode
  rlMaxBuckets: number
  rlTopOffenders: number
  rlMaxRowsPerFlush: number
  rlOffenderRetentionDays: number
  rlElevatedPerMin: number
  rlAttackPerMin: number
  rlAuthAttackPerMin: number
  rlSpikeMultiplier: number
  rlCritical503Count: number
}

function readTrimmedString(value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readPositiveNumber(
  raw: string | undefined,
  fallback: number,
  bounds: { min: number; max: number },
): number {
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(bounds.max, Math.max(bounds.min, parsed))
}

function readPositiveInt(
  raw: string | undefined,
  fallback: number,
  bounds: { min: number; max: number },
): number {
  return Math.floor(readPositiveNumber(raw, fallback, bounds))
}

export function isApmModuleFlagEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
    && parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES_APM, false)
  )
}

export function isApmCollectionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isApmModuleFlagEnabled(env) && parseBooleanWithDefault(env.OM_APM_ENABLED, true)
}

export function loadApmConfig(env: NodeJS.ProcessEnv = process.env): ApmConfig {
  const isProduction = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production'
  const enterpriseModulesEnabled = parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
  const moduleFlagEnabled = enterpriseModulesEnabled && parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES_APM, false)
  const collectionEnabled = moduleFlagEnabled && parseBooleanWithDefault(env.OM_APM_ENABLED, true)

  const rawAttribution = (env.OM_APM_TENANT_ATTRIBUTION ?? 'health').trim().toLowerCase()
  const tenantAttribution: ApmTenantAttributionMode = rawAttribution === 'off' ? 'off' : 'health'

  const rawClientHint = (env.OM_APM_RL_CLIENT_HINT ?? 'off').trim().toLowerCase()
  const rlClientHint: ApmRlClientHintMode = rawClientHint === 'masked' ? 'masked' : 'off'

  return {
    enterpriseModulesEnabled,
    moduleFlagEnabled,
    collectionEnabled,
    databaseUrl: readTrimmedString(env.OM_APM_DATABASE_URL),
    databaseSsl: parseBooleanWithDefault(env.OM_APM_DATABASE_SSL, isProduction),
    databaseSslRejectUnauthorized: parseBooleanWithDefault(env.OM_APM_DATABASE_SSL_REJECT_UNAUTHORIZED, true),
    autoMigrate: parseBooleanWithDefault(env.OM_APM_AUTO_MIGRATE, true),
    startupTimeoutMs: readPositiveInt(env.OM_APM_STARTUP_TIMEOUT_MS, 3_000, { min: 500, max: 15_000 }),
    allowSharedPgCluster: parseBooleanWithDefault(env.OM_APM_ALLOW_SHARED_PG_CLUSTER, false),
    tenantAttribution,
    sloLatencyMs: readPositiveInt(env.OM_APM_SLO_LATENCY_MS, 500, { min: 10, max: 600_000 }),
    sloTargetPct: readPositiveNumber(env.OM_APM_SLO_TARGET_PCT, 99, { min: 1, max: 100 }),
    critical5xxPct: readPositiveNumber(env.OM_APM_CRITICAL_5XX_PCT, 1, { min: 0.01, max: 100 }),
    maxRoutes: readPositiveInt(env.OM_APM_MAX_ROUTES, 500, { min: 10, max: 5_000 }),
    maxTenants: readPositiveInt(env.OM_APM_MAX_TENANTS, 1000, { min: 10, max: 10_000 }),
    retention5mDays: readPositiveInt(env.OM_APM_RETENTION_5M_DAYS, 14, { min: 1, max: 365 }),
    retention1hDays: readPositiveInt(env.OM_APM_RETENTION_1H_DAYS, 90, { min: 1, max: 3650 }),
    isProduction,
    appVersion: readTrimmedString(env.OM_APP_VERSION ?? env.npm_package_version),
    rlEnabled: parseBooleanWithDefault(env.OM_APM_RL_ENABLED, true),
    rlOffendersEnabled: parseBooleanWithDefault(env.OM_APM_RL_OFFENDERS_ENABLED, true),
    rlHashKey: readTrimmedString(env.OM_APM_RL_HASH_KEY),
    rlClientHint,
    rlMaxBuckets: readPositiveInt(env.OM_APM_RL_MAX_BUCKETS, 128, { min: 16, max: 512 }),
    rlTopOffenders: readPositiveInt(env.OM_APM_RL_TOP_OFFENDERS, 32, { min: 10, max: 64 }),
    rlMaxRowsPerFlush: readPositiveInt(env.OM_APM_RL_MAX_ROWS_PER_FLUSH, 200, { min: 32, max: 600 }),
    rlOffenderRetentionDays: readPositiveInt(env.OM_APM_RL_OFFENDER_RETENTION_DAYS, 7, { min: 1, max: 30 }),
    rlElevatedPerMin: readPositiveNumber(env.OM_APM_RL_ELEVATED_PER_MIN, 20, { min: 1, max: 100_000 }),
    rlAttackPerMin: readPositiveNumber(env.OM_APM_RL_ATTACK_PER_MIN, 100, { min: 5, max: 1_000_000 }),
    rlAuthAttackPerMin: readPositiveNumber(env.OM_APM_RL_AUTH_ATTACK_PER_MIN, 30, { min: 5, max: 100_000 }),
    rlSpikeMultiplier: readPositiveNumber(env.OM_APM_RL_SPIKE_MULTIPLIER, 5, { min: 1.5, max: 100 }),
    rlCritical503Count: readPositiveInt(env.OM_APM_RL_CRITICAL_503_COUNT, 5, { min: 1, max: 10_000 }),
  }
}
