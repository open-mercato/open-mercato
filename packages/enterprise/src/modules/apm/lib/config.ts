import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

export type ApmTenantAttributionMode = 'health' | 'off'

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
  }
}
