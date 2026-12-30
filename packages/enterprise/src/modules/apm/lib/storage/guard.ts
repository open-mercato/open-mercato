import { Client } from 'pg'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { withTelemetryTracingSuppressed } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmConfig } from '../config'
import { sanitizeApmError } from '../redact'
import {
  ApmStartupFatalError,
  type ApmClusterIdentityStatus,
  type ApmIsolationCheckResult,
} from './types'

export type ApmPgSslOption = { rejectUnauthorized: boolean } | undefined

const logger = createLogger('apm').child({ component: 'storage-guard' })

const DEFAULT_GUARD_TIMEOUT_MS = 3_000

export type PgIdentityFingerprint = {
  dbName: string
  dbOid: string
  systemIdentifier?: string | null
  postmasterStart: string | null
  pgVersion: string | null
  serverAddr: string | null
  serverPort: number | null
  hasAppTables: boolean
}

export type NormalizedPgConnectionTarget = {
  host: string
  port: number
  database: string
}

const BASE_IDENTITY_SQL = `
SELECT
  current_database() AS db_name,
  (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS db_oid,
  (
    to_regclass('public.mikro_orm_migrations') IS NOT NULL
    OR to_regclass('public.tenants') IS NOT NULL
    OR to_regclass('public.users') IS NOT NULL
  ) AS has_app_tables
`

const SYSTEM_IDENTIFIER_SQL = `
SELECT system_identifier::text AS system_identifier FROM pg_control_system()
`

const SECONDARY_CLUSTER_SQL = `
SELECT
  pg_postmaster_start_time()::text AS postmaster_start,
  version() AS pg_version,
  inet_server_addr()::text AS server_addr,
  inet_server_port()::int AS server_port
`

export function buildApmPgSslOption(config: Pick<ApmConfig, 'databaseSsl' | 'databaseSslRejectUnauthorized'>): ApmPgSslOption {
  if (!config.databaseSsl) return undefined
  return {
    rejectUnauthorized: config.databaseSslRejectUnauthorized,
  }
}

export function normalizePgConnectionTarget(connectionUrl: string): NormalizedPgConnectionTarget | null {
  const trimmed = connectionUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    const protocol = parsed.protocol.toLowerCase()
    if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
      return null
    }
    const rawHost = parsed.searchParams.get('host')?.trim() || parsed.hostname.trim()
    const host = (rawHost || 'localhost').replace(/^\[|\]$/g, '').toLowerCase()
    const rawPort = parsed.searchParams.get('port')?.trim() || parsed.port.trim()
    const parsedPort = rawPort ? Number(rawPort) : 5432
    const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 5432

    const queryDb = parsed.searchParams.get('dbname')?.trim()
    const pathDb = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')).trim()
    const userDb = parsed.username ? decodeURIComponent(parsed.username).trim() : ''
    const database = queryDb || pathDb || userDb || 'postgres'

    return { host, port, database }
  } catch {
    return null
  }
}

export function isSameNormalizedConnectionTarget(urlA: string | null | undefined, urlB: string | null | undefined): boolean {
  if (!urlA || !urlB) return false
  const targetA = normalizePgConnectionTarget(urlA)
  const targetB = normalizePgConnectionTarget(urlB)
  if (!targetA || !targetB) return false
  return (
    targetA.host === targetB.host
    && targetA.port === targetB.port
    && targetA.database === targetB.database
  )
}

function readOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readOptionalPort(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isInteger(num) && num > 0 ? num : null
}

export function destroyPgClientQuietly(client: unknown): void {
  try {
    const conn = (client as { connection?: { stream?: { destroy?: () => void } } } | null)?.connection
    conn?.stream?.destroy?.()
  } catch {
    // Best-effort socket teardown on timeout.
  }
  try {
    const clientWithEnd = client as { end?: () => Promise<void> } | null
    if (typeof clientWithEnd?.end === 'function') {
      void Promise.resolve(clientWithEnd.end()).catch(() => undefined)
    }
  } catch {
    // Ignore double-close errors.
  }
}

async function runWithHardTimeout<T>(
  timeoutMs: number,
  label: string,
  fn: () => Promise<T>,
  onTimeout?: () => void,
): Promise<T> {
  const boundedMs = Math.max(1, Math.floor(timeoutMs))
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.()
      reject(new Error(`${label} timed out after ${boundedMs}ms`))
    }, boundedMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([fn(), timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function queryFingerprintWithClient(
  queryFn: (sql: string) => Promise<{ rows: Record<string, unknown>[] }>,
): Promise<PgIdentityFingerprint> {
  const baseRes = await queryFn(BASE_IDENTITY_SQL)
  const baseRow = baseRes.rows[0]
  if (!baseRow) {
    throw new Error('[internal] Failed to read PostgreSQL identity fingerprint')
  }

  let systemIdentifier: string | null = null
  try {
    const sysRes = await queryFn(SYSTEM_IDENTIFIER_SQL)
    systemIdentifier = readOptionalString(sysRes.rows[0]?.system_identifier)
  } catch {
    // Hardened roles may deny pg_control_system(); fall back cleanly to secondary cluster probes.
    systemIdentifier = null
  }

  let postmasterStart: string | null = null
  let pgVersion: string | null = null
  let serverAddr: string | null = null
  let serverPort: number | null = null
  try {
    const secRes = await queryFn(SECONDARY_CLUSTER_SQL)
    const secRow = secRes.rows[0]
    if (secRow) {
      postmasterStart = readOptionalString(secRow.postmaster_start)
      pgVersion = readOptionalString(secRow.pg_version)
      serverAddr = readOptionalString(secRow.server_addr)
      serverPort = readOptionalPort(secRow.server_port)
    }
  } catch {
    // Hardened roles may also restrict postmaster/server metadata; handled as clusterIdentity='unverifiable'.
  }

  return {
    dbName: String(baseRow.db_name ?? ''),
    dbOid: String(baseRow.db_oid ?? ''),
    systemIdentifier,
    postmasterStart,
    pgVersion,
    serverAddr,
    serverPort,
    hasAppTables: Boolean(baseRow.has_app_tables),
  }
}

async function queryFingerprintFromUrl(
  connectionString: string,
  ssl: ApmPgSslOption,
  env: NodeJS.ProcessEnv,
  timeoutMs = DEFAULT_GUARD_TIMEOUT_MS,
): Promise<PgIdentityFingerprint> {
  const boundedTimeoutMs = Math.max(50, Math.floor(timeoutMs))
  return withTelemetryTracingSuppressed(async () => {
    const client = new Client({
      connectionString,
      ssl,
      connectionTimeoutMillis: boundedTimeoutMs,
      query_timeout: boundedTimeoutMs,
      ...getPgSessionConfig(env),
    })
    let timedOut = false
    try {
      return await runWithHardTimeout(
        boundedTimeoutMs,
        'PostgreSQL isolation fingerprint query',
        async () => {
          await client.connect()
          await client.query(`SET statement_timeout = '${boundedTimeoutMs}ms'`)
          return queryFingerprintWithClient((sql) =>
            client.query(sql) as Promise<{ rows: Record<string, unknown>[] }>,
          )
        },
        () => {
          timedOut = true
          destroyPgClientQuietly(client)
        },
      )
    } catch (error) {
      throw sanitizeApmError(error, 'Failed to connect to PostgreSQL during APM isolation check')
    } finally {
      if (!timedOut) {
        await client.end().catch(() => undefined)
      }
    }
  })
}

export function determineClusterIdentity(
  apm: PgIdentityFingerprint,
  main: PgIdentityFingerprint | null,
): ApmClusterIdentityStatus {
  if (!main) return 'unverifiable'

  const apmSysId = readOptionalString(apm.systemIdentifier)
  const mainSysId = readOptionalString(main.systemIdentifier)
  if (apmSysId && mainSysId) {
    return apmSysId === mainSysId ? 'same' : 'distinct'
  }

  const apmStart = readOptionalString(apm.postmasterStart)
  const mainStart = readOptionalString(main.postmasterStart)
  const apmVersion = readOptionalString(apm.pgVersion)
  const mainVersion = readOptionalString(main.pgVersion)
  if (apmStart && mainStart && apmVersion && mainVersion) {
    if (apmStart !== mainStart || apmVersion !== mainVersion) {
      return 'distinct'
    }
    const apmAddr = readOptionalString(apm.serverAddr)
    const mainAddr = readOptionalString(main.serverAddr)
    const apmPort = readOptionalPort(apm.serverPort)
    const mainPort = readOptionalPort(main.serverPort)
    if (apmAddr && mainAddr && apmPort !== null && mainPort !== null) {
      return apmAddr === mainAddr && apmPort === mainPort ? 'same' : 'unverifiable'
    }
    return 'same'
  }

  return 'unverifiable'
}

export function isSamePgCluster(a: PgIdentityFingerprint, b: PgIdentityFingerprint): boolean {
  return determineClusterIdentity(a, b) === 'same'
}

export function isSamePgDatabase(a: PgIdentityFingerprint, b: PgIdentityFingerprint): boolean {
  if (determineClusterIdentity(a, b) !== 'same') return false
  return a.dbName === b.dbName && a.dbOid === b.dbOid
}

export function evaluateIsolationFingerprints(params: {
  apm: PgIdentityFingerprint
  main: PgIdentityFingerprint | null
  config: Pick<ApmConfig, 'isProduction' | 'allowSharedPgCluster'>
  apmUrl?: string | null
  mainUrl?: string | null
}): ApmIsolationCheckResult {
  const { apm, main, config, apmUrl, mainUrl } = params

  // Guard L1 step 1 (privilege-independent): normalized (host, port, database) connection target equality
  if (isSameNormalizedConnectionTarget(apmUrl, mainUrl)) {
    throw new ApmStartupFatalError(
      'same_as_app_database',
      'APM isolation violation (same_as_app_database): OM_APM_DATABASE_URL points to the same (host, port, database) target as DATABASE_URL. Configure a dedicated external PostgreSQL database.',
    )
  }

  // Guard L1 step 3 (always enforced, independent of cluster identity): main-app tables present in APM DB
  if (apm.hasAppTables) {
    throw new ApmStartupFatalError(
      'same_as_app_database',
      'APM isolation violation (same_as_app_database): OM_APM_DATABASE_URL points to a database containing Open Mercato application tables (mikro_orm_migrations/tenants/users). Configure a dedicated external PostgreSQL database.',
    )
  }

  // Step 0: establish PostgreSQL cluster identity BEFORE comparing (current_database(), pg_database.oid)
  const clusterIdentity = determineClusterIdentity(apm, main)
  const clusterIdentityVerified = clusterIdentity !== 'unverifiable'

  // Guard L1 step 2 (cluster-verified catalog check): ONLY compare (dbName, dbOid) when clusterIdentity === 'same'
  if (clusterIdentity === 'same' && main && apm.dbName === main.dbName && apm.dbOid === main.dbOid) {
    throw new ApmStartupFatalError(
      'same_as_app_database',
      'APM isolation violation (same_as_app_database): OM_APM_DATABASE_URL resolves to the same database as DATABASE_URL. Configure a dedicated external PostgreSQL database.',
    )
  }

  // Guard L2 (defense-in-depth): same PostgreSQL cluster, separate database
  if (clusterIdentity === 'same') {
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
      return {
        ok: true,
        sharedClusterWarning: true,
        clusterIdentity,
        clusterIdentityVerified: true,
      }
    }
  }

  if (!clusterIdentityVerified) {
    logger.warn('apm.guard_cluster_identity_unverified', {
      code: 'apm.guard_cluster_identity_unverified',
      recommendation:
        'Grant EXECUTE on pg_control_system() or use a distinct APM database name so PostgreSQL cluster isolation can be verified.',
    })
  }

  return {
    ok: true,
    sharedClusterWarning: false,
    clusterIdentity,
    clusterIdentityVerified,
  }
}

export type VerifyIsolationGuardsOptions = {
  config: ApmConfig
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  readApmFingerprint?: (timeoutMs: number) => Promise<PgIdentityFingerprint>
  readMainFingerprint?: (timeoutMs: number) => Promise<PgIdentityFingerprint | null>
}

export async function verifyApmIsolationGuards(
  options: VerifyIsolationGuardsOptions,
): Promise<ApmIsolationCheckResult> {
  const { config, env = process.env } = options
  if (!config.databaseUrl) {
    throw new Error('[internal] OM_APM_DATABASE_URL is not configured')
  }

  const mainUrl = typeof env.DATABASE_URL === 'string' && env.DATABASE_URL.trim().length > 0
    ? env.DATABASE_URL.trim()
    : null

  // Guard L1 step 1: check normalized (host, port, database) target equality upfront before any network I/O
  if (isSameNormalizedConnectionTarget(config.databaseUrl, mainUrl)) {
    throw new ApmStartupFatalError(
      'same_as_app_database',
      'APM isolation violation (same_as_app_database): OM_APM_DATABASE_URL points to the same (host, port, database) target as DATABASE_URL. Configure a dedicated external PostgreSQL database.',
    )
  }

  const totalTimeoutMs = Math.max(50, Math.floor(options.timeoutMs ?? config.startupTimeoutMs ?? DEFAULT_GUARD_TIMEOUT_MS))
  const deadlineAt = Date.now() + totalTimeoutMs
  const getRemainingMs = () => Math.max(0, deadlineAt - Date.now())

  const apmRemaining = getRemainingMs()
  if (apmRemaining <= 0) {
    throw new Error(`[internal] APM isolation check timed out after ${totalTimeoutMs}ms`)
  }

  const apmFingerprint = options.readApmFingerprint
    ? await runWithHardTimeout(apmRemaining, 'APM database isolation check', () => options.readApmFingerprint!(apmRemaining))
    : await queryFingerprintFromUrl(config.databaseUrl, buildApmPgSslOption(config), env, apmRemaining)

  // Check L1 app-table presence immediately before touching main DB
  if (apmFingerprint.hasAppTables) {
    return evaluateIsolationFingerprints({
      apm: apmFingerprint,
      main: null,
      config,
      apmUrl: config.databaseUrl,
      mainUrl,
    })
  }

  let mainFingerprint: PgIdentityFingerprint | null = null
  if (options.readMainFingerprint) {
    const mainRemaining = getRemainingMs()
    if (mainRemaining <= 0) {
      throw new Error(`[internal] APM isolation check timed out after ${totalTimeoutMs}ms`)
    }
    mainFingerprint = await runWithHardTimeout(
      mainRemaining,
      'Main database isolation fingerprint',
      () => options.readMainFingerprint!(mainRemaining),
    )
  } else if (mainUrl) {
    const mainRemaining = getRemainingMs()
    if (mainRemaining <= 0) {
      throw new Error(`[internal] APM isolation check timed out after ${totalTimeoutMs}ms`)
    }
    try {
      mainFingerprint = await queryFingerprintFromUrl(mainUrl, undefined, env, mainRemaining)
    } catch (error) {
      // Main DB may be temporarily unreachable or use restricted role/TLS config;
      // normalized URL equality was already enforced above, and unverifiable cluster identity
      // will be logged and surfaced cleanly without false-positive (name, oid) refusal.
      logger.warn('Could not fingerprint main DATABASE_URL for Guard L1/L2 cluster comparison', {
        err: sanitizeApmError(error, 'Main database fingerprint failed'),
      })
    }
  }

  return evaluateIsolationFingerprints({
    apm: apmFingerprint,
    main: mainFingerprint,
    config,
    apmUrl: config.databaseUrl,
    mainUrl,
  })
}
