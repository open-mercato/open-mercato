import { Client } from 'pg'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { withTelemetryTracingSuppressed } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmConfig } from '../config'
import { sanitizeApmError } from '../redact'
import { ApmStartupFatalError, type ApmIsolationCheckResult } from './types'

export type ApmPgSslOption = { rejectUnauthorized: boolean } | undefined

const logger = createLogger('apm').child({ component: 'storage-guard' })

export type PgIdentityFingerprint = {
  dbName: string
  dbOid: string
  postmasterStart: string
  pgVersion: string
  serverAddr: string
  serverPort: number
  hasAppTables: boolean
}

const IDENTITY_SQL = `
SELECT
  current_database() AS db_name,
  (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS db_oid,
  pg_postmaster_start_time()::text AS postmaster_start,
  version() AS pg_version,
  COALESCE(inet_server_addr()::text, '') AS server_addr,
  COALESCE(inet_server_port(), 0)::int AS server_port,
  (
    to_regclass('public.mikro_orm_migrations') IS NOT NULL
    OR to_regclass('public.tenants') IS NOT NULL
    OR to_regclass('public.users') IS NOT NULL
  ) AS has_app_tables
`

export function buildApmPgSslOption(config: Pick<ApmConfig, 'databaseSsl' | 'databaseSslRejectUnauthorized'>): ApmPgSslOption {
  if (!config.databaseSsl) return undefined
  return {
    rejectUnauthorized: config.databaseSslRejectUnauthorized,
  }
}

function normalizeFingerprintRow(row: Record<string, unknown>): PgIdentityFingerprint {
  return {
    dbName: String(row.db_name ?? ''),
    dbOid: String(row.db_oid ?? ''),
    postmasterStart: String(row.postmaster_start ?? ''),
    pgVersion: String(row.pg_version ?? ''),
    serverAddr: String(row.server_addr ?? ''),
    serverPort: Number(row.server_port ?? 0) || 0,
    hasAppTables: Boolean(row.has_app_tables),
  }
}

async function queryFingerprintFromUrl(
  connectionString: string,
  ssl: ApmPgSslOption,
  env: NodeJS.ProcessEnv,
): Promise<PgIdentityFingerprint> {
  return withTelemetryTracingSuppressed(async () => {
    const client = new Client({
      connectionString,
      ssl,
      connectionTimeoutMillis: 3_000,
      query_timeout: 3_000,
      ...getPgSessionConfig(env),
    })
    try {
      await client.connect()
      const res = (await client.query(IDENTITY_SQL)) as { rows: Record<string, unknown>[] }
      const row = res.rows[0]
      if (!row) {
        throw new Error('[internal] Failed to read PostgreSQL identity fingerprint')
      }
      return normalizeFingerprintRow(row)
    } catch (error) {
      throw sanitizeApmError(error, 'Failed to connect to PostgreSQL during APM isolation check')
    } finally {
      await client.end().catch(() => undefined)
    }
  })
}

export async function queryFingerprintWithClient(
  queryFn: (sql: string) => Promise<{ rows: Record<string, unknown>[] }>,
): Promise<PgIdentityFingerprint> {
  const res = await queryFn(IDENTITY_SQL)
  const row = res.rows[0]
  if (!row) {
    throw new Error('[internal] Failed to read PostgreSQL identity fingerprint')
  }
  return normalizeFingerprintRow(row)
}

export function isSamePgCluster(a: PgIdentityFingerprint, b: PgIdentityFingerprint): boolean {
  return (
    a.postmasterStart.length > 0
    && a.postmasterStart === b.postmasterStart
    && a.pgVersion === b.pgVersion
    && a.serverAddr === b.serverAddr
    && a.serverPort === b.serverPort
  )
}

export function isSamePgDatabase(a: PgIdentityFingerprint, b: PgIdentityFingerprint): boolean {
  if (!isSamePgCluster(a, b)) return false
  return a.dbName === b.dbName && a.dbOid === b.dbOid
}

export function evaluateIsolationFingerprints(params: {
  apm: PgIdentityFingerprint
  main: PgIdentityFingerprint | null
  config: Pick<ApmConfig, 'isProduction' | 'allowSharedPgCluster'>
}): ApmIsolationCheckResult {
  const { apm, main, config } = params

  // Guard L1 (HARD BLOCK everywhere, zero override): app tables present in APM DB
  if (apm.hasAppTables) {
    throw new ApmStartupFatalError(
      'same_as_app_database',
      'APM isolation violation (same_as_app_database): OM_APM_DATABASE_URL points to a database containing Open Mercato application tables (mikro_orm_migrations/tenants/users). Configure a dedicated external PostgreSQL database.',
    )
  }

  // Guard L1 (HARD BLOCK everywhere, zero override): identical database to main app DB
  if (main && isSamePgDatabase(apm, main)) {
    throw new ApmStartupFatalError(
      'same_as_app_database',
      'APM isolation violation (same_as_app_database): OM_APM_DATABASE_URL resolves to the same database as DATABASE_URL. Configure a dedicated external PostgreSQL database.',
    )
  }

  // Guard L2 (defense-in-depth): same PostgreSQL cluster as main app DB
  if (main && isSamePgCluster(apm, main)) {
    if (!config.allowSharedPgCluster) {
      if (config.isProduction) {
        throw new ApmStartupFatalError(
          'same_pg_cluster',
          'APM isolation violation (same_pg_cluster): OM_APM_DATABASE_URL shares the same PostgreSQL cluster as DATABASE_URL in production. Use a separate PostgreSQL server or set OM_APM_ALLOW_SHARED_PG_CLUSTER=true to explicitly allow a shared cluster.',
        )
      }
      logger.warn(
        'OM_APM_DATABASE_URL shares the same PostgreSQL cluster as DATABASE_URL (allowed outside production; set OM_APM_ALLOW_SHARED_PG_CLUSTER=true to silence or use a separate server in production)',
      )
      return { ok: true, sharedClusterWarning: true }
    }
  }

  return { ok: true, sharedClusterWarning: false }
}

export type VerifyIsolationGuardsOptions = {
  config: ApmConfig
  env?: NodeJS.ProcessEnv
  readApmFingerprint?: () => Promise<PgIdentityFingerprint>
  readMainFingerprint?: () => Promise<PgIdentityFingerprint | null>
}

export async function verifyApmIsolationGuards(
  options: VerifyIsolationGuardsOptions,
): Promise<ApmIsolationCheckResult> {
  const { config, env = process.env } = options
  if (!config.databaseUrl) {
    throw new Error('[internal] OM_APM_DATABASE_URL is not configured')
  }

  const apmFingerprint = options.readApmFingerprint
    ? await options.readApmFingerprint()
    : await queryFingerprintFromUrl(config.databaseUrl, buildApmPgSslOption(config), env)

  // Check L1 app-table presence immediately before touching main DB
  if (apmFingerprint.hasAppTables) {
    return evaluateIsolationFingerprints({ apm: apmFingerprint, main: null, config })
  }

  let mainFingerprint: PgIdentityFingerprint | null = null
  const mainUrl = typeof env.DATABASE_URL === 'string' && env.DATABASE_URL.trim().length > 0
    ? env.DATABASE_URL.trim()
    : null

  if (options.readMainFingerprint) {
    mainFingerprint = await options.readMainFingerprint()
  } else if (mainUrl) {
    try {
      mainFingerprint = await queryFingerprintFromUrl(mainUrl, undefined, env)
    } catch (error) {
      // Main DB may be temporarily unreachable or use a different TLS config;
      // check normalized URL equality as a fallback for L1, and log scrubbed warning.
      if (mainUrl === config.databaseUrl) {
        throw new ApmStartupFatalError(
          'same_as_app_database',
          'APM isolation violation (same_as_app_database): OM_APM_DATABASE_URL is identical to DATABASE_URL.',
        )
      }
      logger.warn('Could not fingerprint main DATABASE_URL for Guard L2 cluster comparison', {
        err: sanitizeApmError(error, 'Main database fingerprint failed'),
      })
    }
  }

  return evaluateIsolationFingerprints({
    apm: apmFingerprint,
    main: mainFingerprint,
    config,
  })
}
