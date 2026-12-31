import { Client, Pool } from 'pg'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError, withTelemetryTracingSuppressed } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmConfig } from '../config'
import { normalizeHistogramArray } from '../histogram'
import { getSanitizedApmErrorDetail, sanitizeApmError } from '../redact'
import {
  buildApmPgSslOption,
  destroyPgClientQuietly,
  queryFingerprintWithClient,
  verifyApmIsolationGuards,
  type PgIdentityFingerprint,
} from './guard'
import { APM_SQL_MIGRATIONS, RL_MIGRATION_VERSION } from './migrations'
import {
  executeRlRollupsInTransaction,
  isPgUndefinedSchemaError,
  planRlRollupWindows,
  queryOverviewRateLimits,
  queryRateLimitsData,
  readRlRollupState,
} from './postgresRateLimits'
import {
  isApmStartupFatalError,
  type ApmClusterIdentityStatus,
  type ApmInstanceHeartbeatInput,
  type ApmInstanceRole,
  type ApmIsolationCheckResult,
  type ApmIsolationState,
  type ApmMigrateOptions,
  type ApmMigrateResult,
  type ApmNormalizedCompletenessTotals,
  type ApmNormalizedEndpointRow,
  type ApmNormalizedHttpSeriesRow,
  type ApmNormalizedInstanceRow,
  type ApmNormalizedRuntimePointRow,
  type ApmNormalizedSignalSummaryRow,
  type ApmNormalizedTenantRow,
  type ApmOverviewRawData,
  type ApmProbeResult,
  type ApmRange,
  type ApmRateLimitsFilters,
  type ApmRateLimitsRawData,
  type ApmSignalType,
  type ApmStorage,
  type ApmTenantHealthSummary,
  type ApmWindowPayload,
  type ApmWriteWindowResult,
} from './types'

type PgQueryResultLike = {
  rows: Record<string, unknown>[]
  rowCount?: number | null
}

type PgQueryClientLike = {
  query(sql: string, params?: unknown[]): Promise<PgQueryResultLike>
}

type PgClientLike = PgQueryClientLike & {
  release(): void
}

type PgPoolLike = {
  connect(): Promise<PgClientLike>
  on(event: 'error', listener: (err: unknown) => void): unknown
  end(): Promise<void>
}

const logger = createLogger('apm').child({ component: 'storage-postgres' })

const MIGRATE_LOCK_KEY = 'om_apm_migrate'
const ROLLUP_LOCK_KEY = 'om_apm_rollup'
const PARTITION_HORIZON_DAYS = 3
const DAY_MS = 86_400_000
const FIVE_MIN_MS = 300_000
const ONE_HOUR_MS = 3_600_000

const RANGE_DURATION_MS: Record<ApmRange, number> = {
  '1h': 1 * ONE_HOUR_MS,
  '6h': 6 * ONE_HOUR_MS,
  '24h': 24 * ONE_HOUR_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
}

type PartitionedTableSpec = {
  name: string
  retentionDays: (config: ApmConfig) => number
}

const PARTITIONED_TABLES: readonly PartitionedTableSpec[] = [
  { name: 'apm_http_buckets_1m', retentionDays: () => 2 },
  { name: 'apm_http_buckets_5m', retentionDays: (c) => c.retention5mDays },
  { name: 'apm_http_buckets_1h', retentionDays: (c) => c.retention1hDays },
  { name: 'apm_signal_buckets_1m', retentionDays: () => 2 },
  { name: 'apm_signal_buckets_5m', retentionDays: (c) => c.retention5mDays },
  { name: 'apm_signal_buckets_1h', retentionDays: (c) => c.retention1hDays },
  { name: 'apm_tenant_health_raw_5m', retentionDays: () => 1 },
  { name: 'apm_tenant_health_5m', retentionDays: (c) => c.retention5mDays },
  { name: 'apm_tenant_health_1h', retentionDays: () => 60 },
  { name: 'apm_completeness_1m', retentionDays: () => 14 },
  { name: 'apm_completeness_1h', retentionDays: () => 30 },
]

const RL_PARTITIONED_TABLES: readonly PartitionedTableSpec[] = [
  { name: 'apm_rl_buckets_1m', retentionDays: () => 2 },
  { name: 'apm_rl_buckets_5m', retentionDays: (c) => c.retention5mDays },
  { name: 'apm_rl_buckets_1h', retentionDays: (c) => c.retention1hDays },
  { name: 'apm_rl_offenders_1m', retentionDays: () => 2 },
  { name: 'apm_rl_offenders_5m', retentionDays: (c) => c.rlOffenderRetentionDays },
  { name: 'apm_rl_offenders_1h', retentionDays: (c) => Math.min(30, c.retention1hDays) },
]

export function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return fallback
}

export function toIsoTimestamp(value: unknown): string {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : new Date(0).toISOString()
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString()
  }
  return new Date(0).toISOString()
}

export function floorUtc5m(epochMs: number): number {
  return Math.floor(epochMs / FIVE_MIN_MS) * FIVE_MIN_MS
}

export function floorUtc1h(epochMs: number): number {
  return Math.floor(epochMs / ONE_HOUR_MS) * ONE_HOUR_MS
}

export function startOfUtcDayMs(epochMs: number): number {
  const date = new Date(epochMs)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

export function formatUtcDaySuffix(dayStartMs: number): string {
  const date = new Date(dayStartMs)
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}${m}${d}`
}

function safeReportError(error: unknown, code: string, attributes?: Record<string, string | number | boolean>): void {
  try {
    reportTelemetryError(sanitizeApmError(error, code), {
      module: 'apm',
      code,
      attributes,
    })
  } catch (reporterError) {
    logger.warn('Failed to report APM telemetry error', {
      code,
      err: sanitizeApmError(reporterError, 'reporter_failed'),
    })
  }
}

export function normalizeHttpSeriesRows(rows: readonly Record<string, unknown>[]): ApmNormalizedHttpSeriesRow[] {
  return rows.map((row) => ({
    bucketTs: toIsoTimestamp(row.bucket_ts),
    reqCount: toFiniteNumber(row.req_count),
    okCount: toFiniteNumber(row.ok_count),
    err5xxCount: toFiniteNumber(row.err_5xx_count),
    conflict409Count: toFiniteNumber(row.conflict_409_count),
    sloMet: toFiniteNumber(row.slo_met),
    sloTotal: toFiniteNumber(row.slo_total),
    apdexS: toFiniteNumber(row.apdex_s),
    apdexT: toFiniteNumber(row.apdex_t),
    apdexF: toFiniteNumber(row.apdex_f),
    bucketsAll: normalizeHistogramArray(row.buckets_all),
    bucketsOk: normalizeHistogramArray(row.buckets_ok),
  }))
}

export function normalizeEndpointRows(rows: readonly Record<string, unknown>[]): ApmNormalizedEndpointRow[] {
  return rows.map((row) => ({
    routeKey: String(row.route_key ?? ''),
    moduleId: String(row.module_id ?? ''),
    reqCount: toFiniteNumber(row.req_count),
    err5xxCount: toFiniteNumber(row.err_5xx_count),
    conflict409Count: toFiniteNumber(row.conflict_409_count),
    sloMet: toFiniteNumber(row.slo_met),
    sloTotal: toFiniteNumber(row.slo_total),
    bucketsAll: normalizeHistogramArray(row.buckets_all),
  }))
}

export function normalizeSignalSummaryRows(rows: readonly Record<string, unknown>[]): ApmNormalizedSignalSummaryRow[] {
  return rows.map((row) => ({
    signalType: String(row.signal_type ?? 'runtime') as ApmSignalType,
    metricName: String(row.metric_name ?? ''),
    targetKey: String(row.target_key ?? ''),
    variant: String(row.variant ?? ''),
    sampleCount: toFiniteNumber(row.sample_count),
    valSum: toFiniteNumber(row.val_sum),
    valMin: toFiniteNumber(row.val_min),
    valMax: toFiniteNumber(row.val_max),
    hist: row.hist ? normalizeHistogramArray(row.hist) : null,
  }))
}

export function normalizeRuntimeSeriesRows(rows: readonly Record<string, unknown>[]): ApmNormalizedRuntimePointRow[] {
  return rows.map((row) => ({
    bucketTs: toIsoTimestamp(row.bucket_ts),
    metricName: String(row.metric_name ?? ''),
    targetKey: String(row.target_key ?? ''),
    variant: String(row.variant ?? ''),
    sampleCount: toFiniteNumber(row.sample_count),
    valSum: toFiniteNumber(row.val_sum),
    valMax: toFiniteNumber(row.val_max),
  }))
}

export function normalizeTenantRows(rows: readonly Record<string, unknown>[]): ApmNormalizedTenantRow[] {
  return rows.map((row) => ({
    tenantId: String(row.tenant_id ?? '__unscoped__'),
    reqCount: toFiniteNumber(row.req_count),
    err5xxCount: toFiniteNumber(row.err_5xx_count),
    conflict409Count: toFiniteNumber(row.conflict_409_count),
    sloMet: toFiniteNumber(row.slo_met),
    sloTotal: toFiniteNumber(row.slo_total),
    bucketsAll: normalizeHistogramArray(row.buckets_all),
    queueJobs: toFiniteNumber(row.queue_jobs),
    queueFailed: toFiniteNumber(row.queue_failed),
    queueMsSum: toFiniteNumber(row.queue_ms_sum),
  }))
}

export function normalizeInstanceRows(rows: readonly Record<string, unknown>[]): ApmNormalizedInstanceRow[] {
  return rows.map((row) => ({
    instanceId: String(row.instance_id ?? ''),
    role: (row.role === 'worker' ? 'worker' : 'server') as ApmInstanceRole,
    hostname: String(row.hostname ?? ''),
    pid: toFiniteNumber(row.pid),
    appVersion: typeof row.app_version === 'string' && row.app_version.length > 0 ? row.app_version : null,
    startedAt: toIsoTimestamp(row.started_at),
    lastSeenAt: toIsoTimestamp(row.last_seen_at),
    stoppedAt: row.stopped_at ? toIsoTimestamp(row.stopped_at) : null,
  }))
}

export function normalizeCompletenessRow(row: Record<string, unknown> | undefined): ApmNormalizedCompletenessTotals {
  return {
    droppedEvents: toFiniteNumber(row?.dropped_events),
    flushFailures: toFiniteNumber(row?.flush_failures),
    breakerOpenSeconds: toFiniteNumber(row?.breaker_open_seconds),
    routeOverflowHits: toFiniteNumber(row?.route_overflow_hits),
    tenantOverflowHits: toFiniteNumber(row?.tenant_overflow_hits),
    conflictDroppedRows: toFiniteNumber(row?.conflict_dropped_rows),
    ...(row && ('rl_overflow_hits' in row || 'rl_shed_rows' in row)
      ? {
          rlOverflowHits: toFiniteNumber(row.rl_overflow_hits),
          rlShedRows: toFiniteNumber(row.rl_shed_rows),
        }
      : {}),
  }
}

export type PostgresApmStorageOptions = {
  config: ApmConfig
  env?: NodeJS.ProcessEnv
  readMainFingerprint?: (timeoutMs?: number) => Promise<PgIdentityFingerprint | null>
  poolMax?: number
  queryTimeoutMs?: number
  requireMigration?: boolean
}

export class PostgresApmStorage implements ApmStorage {
  private readonly config: ApmConfig
  private readonly env: NodeJS.ProcessEnv
  private readonly readMainFingerprint?: (timeoutMs?: number) => Promise<PgIdentityFingerprint | null>
  private readonly requireMigration: boolean
  private readonly pool: PgPoolLike | null
  private isolationState: ApmIsolationState
  private sharedClusterWarning = false
  private clusterIdentity: ApmClusterIdentityStatus = 'unverifiable'
  private clusterIdentityVerified: boolean | null = null
  private migrated = false
  private rlSchemaReady: boolean | null = null
  private readonly ensuredPartitionKeys = new Set<string>()
  private closed = false

  constructor(options: PostgresApmStorageOptions) {
    this.config = options.config
    this.env = options.env ?? process.env
    this.readMainFingerprint = options.readMainFingerprint
    this.requireMigration = options.requireMigration ?? false
    this.isolationState = options.config.databaseUrl ? 'unverified_pending_probe' : 'unconfigured'

    if (options.config.databaseUrl) {
      this.pool = new Pool({
        connectionString: options.config.databaseUrl,
        ssl: buildApmPgSslOption(options.config),
        max: options.poolMax ?? 5,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: options.config.startupTimeoutMs,
        query_timeout: options.queryTimeoutMs ?? 3_000,
        ...getPgSessionConfig(this.env),
      }) as unknown as PgPoolLike
      this.pool.on('error', (err: unknown) => {
        logger.warn('APM PostgreSQL idle client error', {
          err: sanitizeApmError(err, 'pg_pool_idle_error'),
        })
      })
    } else {
      this.pool = null
    }
  }

  getIsolationState(): ApmIsolationState {
    return this.isolationState
  }

  hasSharedClusterWarning(): boolean {
    return this.sharedClusterWarning
  }

  isClusterIdentityVerified(): boolean | null {
    return this.clusterIdentityVerified
  }

  private assertPool(): PgPoolLike {
    if (!this.pool || this.closed) {
      throw new Error('[internal] APM PostgreSQL pool is not available')
    }
    return this.pool
  }

  private async withClient<T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> {
    const pool = this.assertPool()
    return withTelemetryTracingSuppressed(async () => {
      const client = await pool.connect()
      try {
        return await fn(client)
      } finally {
        client.release()
      }
    })
  }

  private async withDedicatedClient<T>(
    timeoutMs: number,
    label: string,
    fn: (client: PgQueryClientLike) => Promise<T>,
  ): Promise<T> {
    if (!this.config.databaseUrl || this.closed) {
      throw new Error('[internal] APM PostgreSQL database URL is not available')
    }
    const boundedMs = Math.max(50, Math.floor(timeoutMs))
    return withTelemetryTracingSuppressed(async () => {
      const client = new Client({
        connectionString: this.config.databaseUrl!,
        ssl: buildApmPgSslOption(this.config),
        connectionTimeoutMillis: boundedMs,
        query_timeout: boundedMs,
        ...getPgSessionConfig(this.env),
      })
      client.on('error', () => undefined)
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          destroyPgClientQuietly(client)
          reject(new Error(`${label} timed out after ${boundedMs}ms`))
        }, boundedMs)
        timer.unref?.()
      })
      try {
        const work = (async () => {
          await client.connect()
          await client.query(`SET statement_timeout = '${boundedMs}ms'`)
          return fn(client as unknown as PgQueryClientLike)
        })()
        return await Promise.race([work, timeoutPromise])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        if (!timedOut) {
          await client.end().catch(() => undefined)
        }
      }
    })
  }

  async verifyIsolation(
    options: { deferOnUnavailable?: boolean; timeoutMs?: number } = {},
  ): Promise<ApmIsolationCheckResult | null> {
    if (!this.config.databaseUrl || !this.pool) {
      this.isolationState = 'unconfigured'
      return null
    }
    if (this.isolationState === 'permanently_disabled_isolation_violation') {
      throw new Error('[internal] APM storage is permanently disabled due to an isolation violation')
    }
    if (this.isolationState === 'ready' || this.isolationState === 'migration_pending') {
      return {
        ok: true,
        sharedClusterWarning: this.sharedClusterWarning,
        clusterIdentity: this.clusterIdentity,
        clusterIdentityVerified: this.clusterIdentityVerified ?? false,
      }
    }

    try {
      const result = await verifyApmIsolationGuards({
        config: this.config,
        env: this.env,
        timeoutMs: options.timeoutMs ?? this.config.startupTimeoutMs,
        readApmFingerprint: (remainingMs) =>
          this.withDedicatedClient(remainingMs, 'APM database isolation check', (client) =>
            queryFingerprintWithClient((sql) => client.query(sql)),
          ),
        readMainFingerprint: this.readMainFingerprint
          ? (remainingMs) => this.readMainFingerprint!(remainingMs)
          : undefined,
      })
      this.sharedClusterWarning = result.sharedClusterWarning
      this.clusterIdentity = result.clusterIdentity
      this.clusterIdentityVerified = result.clusterIdentityVerified
      this.isolationState = this.requireMigration && !this.migrated ? 'migration_pending' : 'ready'
      return result
    } catch (error) {
      if (isApmStartupFatalError(error)) {
        if (options.deferOnUnavailable) {
          this.isolationState = 'permanently_disabled_isolation_violation'
          logger.error('APM isolation guard violation detected during deferred probe; permanently disabling APM', {
            code: error.code,
            err: sanitizeApmError(error, error.code),
          })
          safeReportError(error, `apm.isolation_${error.code}`)
          return null
        }
        throw error
      }
      if (options.deferOnUnavailable) {
        this.isolationState = 'unverified_pending_probe'
        logger.warn('APM database unreachable during isolation check; deferring verification', {
          err: sanitizeApmError(error, 'apm_db_unreachable'),
        })
        return null
      }
      throw sanitizeApmError(error, 'APM database isolation check failed')
    }
  }

  private async ensureDailyPartition(client: PgQueryClientLike, tableName: string, dayStartMs: number): Promise<boolean> {
    const suffix = formatUtcDaySuffix(dayStartMs)
    const cacheKey = `${tableName}:${suffix}`
    if (this.ensuredPartitionKeys.has(cacheKey)) {
      return false
    }
    const partName = `${tableName}_p_${suffix}`
    const fromIso = new Date(dayStartMs).toISOString()
    const toIso = new Date(dayStartMs + DAY_MS).toISOString()
    // PoC-1: guard concurrent CREATE TABLE IF NOT EXISTS across pods against
    // PostgreSQL's duplicate pg_type / duplicate_table race.
    const sql = `DO $$
BEGIN
  EXECUTE 'CREATE TABLE IF NOT EXISTS ${partName} PARTITION OF ${tableName} FOR VALUES FROM (''${fromIso}'') TO (''${toIso}'')';
EXCEPTION
  WHEN duplicate_table OR unique_violation THEN
    NULL;
END
$$`
    await client.query(sql)
    this.ensuredPartitionKeys.add(cacheKey)
    return true
  }

  private async checkRlSchemaReady(
    client: PgQueryClientLike,
    options?: { forceRefresh?: boolean },
  ): Promise<boolean> {
    if (this.rlSchemaReady === true && !options?.forceRefresh) {
      return true
    }
    try {
      const res = await client.query(
        'SELECT 1 FROM apm_schema_migrations WHERE version = $1',
        [RL_MIGRATION_VERSION],
      )
      this.rlSchemaReady = res.rows.length > 0
      return this.rlSchemaReady
    } catch (error) {
      if (isPgUndefinedSchemaError(error)) {
        this.rlSchemaReady = false
        return false
      }
      throw error
    }
  }

  private getActivePartitionedTables(rlReady: boolean): readonly PartitionedTableSpec[] {
    return rlReady ? [...PARTITIONED_TABLES, ...RL_PARTITIONED_TABLES] : PARTITIONED_TABLES
  }

  private async ensurePartitionsForDays(client: PgQueryClientLike, dayStartsMs: readonly number[], tables: readonly PartitionedTableSpec[] = PARTITIONED_TABLES): Promise<number> {
    let created = 0
    for (const dayStart of dayStartsMs) {
      for (const table of tables) {
        const wasCreated = await this.ensureDailyPartition(client, table.name, dayStart)
        if (wasCreated) created += 1
      }
    }
    return created
  }

  private async applyMigrationsWithHeldLock(client: PgQueryClientLike): Promise<string[]> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS apm_schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `)
    const existingRes = await client.query(
      'SELECT version FROM apm_schema_migrations',
    )
    const existing = new Set(existingRes.rows.map((r) => String(r.version ?? '')))
    const appliedVersions: string[] = []

    for (const migration of APM_SQL_MIGRATIONS) {
      if (existing.has(migration.version)) continue
      await client.query('BEGIN')
      try {
        for (const stmt of migration.statements) {
          await client.query(stmt)
        }
        await client.query(
          'INSERT INTO apm_schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING',
          [migration.version],
        )
        await client.query('COMMIT')
        appliedVersions.push(migration.version)
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw sanitizeApmError(error, `APM migration ${migration.version} failed`)
      }
    }

    // Pre-create daily partitions for yesterday through +3 days ahead (UTC)
    this.rlSchemaReady = existing.has(RL_MIGRATION_VERSION) || appliedVersions.includes(RL_MIGRATION_VERSION)
    const todayStart = startOfUtcDayMs(Date.now())
    const days: number[] = []
    for (let offset = -1; offset <= PARTITION_HORIZON_DAYS; offset += 1) {
      days.push(todayStart + offset * DAY_MS)
    }
    await this.ensurePartitionsForDays(client, days, this.getActivePartitionedTables(this.rlSchemaReady))

    return appliedVersions
  }

  async migrate(options: ApmMigrateOptions = {}): Promise<ApmMigrateResult> {
    const mode = options.mode ?? 'blocking'
    const timeoutMs = options.timeoutMs !== undefined ? Math.max(50, Math.floor(options.timeoutMs)) : undefined

    if (this.isolationState !== 'ready' && this.isolationState !== 'migration_pending') {
      await this.verifyIsolation({ deferOnUnavailable: false, timeoutMs })
    }

    if (mode === 'try') {
      const effectiveTimeoutMs = timeoutMs ?? this.config.startupTimeoutMs
      return this.withDedicatedClient(effectiveTimeoutMs, 'APM startup auto-migration', async (client) => {
        const lockRes = await client.query(
          'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
          [MIGRATE_LOCK_KEY],
        )
        if (!lockRes.rows[0]?.locked) {
          if (this.requireMigration && !this.migrated) {
            this.isolationState = 'migration_pending'
          }
          return { appliedVersions: [], lockAcquired: false }
        }
        try {
          const appliedVersions = await this.applyMigrationsWithHeldLock(client)
          this.migrated = true
          this.isolationState = 'ready'
          return { appliedVersions, lockAcquired: true }
        } finally {
          await client.query('SELECT pg_advisory_unlock(hashtext($1))', [MIGRATE_LOCK_KEY]).catch(() => undefined)
        }
      })
    }

    const lockTimeoutMs = Math.max(250, Math.floor(options.lockTimeoutMs ?? 10_000))
    const blockingTimeoutMs = Math.max(lockTimeoutMs + 15_000, Math.floor(options.timeoutMs ?? 30_000))
    return this.withDedicatedClient(blockingTimeoutMs, 'APM blocking migration', async (client) => {
      await client.query(`SET lock_timeout = '${lockTimeoutMs}ms'`)
      try {
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [MIGRATE_LOCK_KEY])
        try {
          const appliedVersions = await this.applyMigrationsWithHeldLock(client)
          this.migrated = true
          this.isolationState = 'ready'
          return { appliedVersions, lockAcquired: true }
        } finally {
          await client.query('SELECT pg_advisory_unlock(hashtext($1))', [MIGRATE_LOCK_KEY]).catch(() => undefined)
        }
      } finally {
        await client.query('RESET lock_timeout').catch(() => undefined)
      }
    })
  }

  private async insertBatchedRows<T>(
    client: PgQueryClientLike,
    rows: readonly T[],
    chunkSize: number,
    tableSql: string,
    columnsSql: string,
    conflictSql: string,
    extractValues: (row: T) => readonly unknown[],
  ): Promise<{ expected: number; inserted: number }> {
    let inserted = 0
    for (let offset = 0; offset < rows.length; offset += chunkSize) {
      const chunk = rows.slice(offset, offset + chunkSize)
      const params: unknown[] = []
      const tuples: string[] = []
      for (const row of chunk) {
        const vals = extractValues(row)
        const base = params.length
        const placeholders: string[] = []
        for (let i = 0; i < vals.length; i += 1) {
          params.push(vals[i])
          placeholders.push(`$${base + i + 1}`)
        }
        tuples.push(`(${placeholders.join(',')})`)
      }
      const res = await client.query(
        `INSERT INTO ${tableSql} (${columnsSql}) VALUES ${tuples.join(',')} ${conflictSql}`,
        params,
      )
      inserted += res.rowCount ?? 0
    }
    return { expected: rows.length, inserted }
  }

  async writeWindow(payload: ApmWindowPayload): Promise<ApmWriteWindowResult> {
    if (this.isolationState !== 'ready') {
      throw new Error(`APM storage write refused in isolation state "${this.isolationState}"`)
    }

    return this.withClient(async (client) => {
      const rlReady = await this.checkRlSchemaReady(client)
      const daySet = new Set<number>()
      for (const row of payload.httpBuckets) daySet.add(startOfUtcDayMs(Date.parse(row.bucketTs)))
      for (const row of payload.signalBuckets) daySet.add(startOfUtcDayMs(Date.parse(row.bucketTs)))
      for (const row of payload.tenantHealthBuckets) daySet.add(startOfUtcDayMs(Date.parse(row.bucketTs)))
      if (payload.completeness) daySet.add(startOfUtcDayMs(Date.parse(payload.completeness.bucketTs)))
      if (rlReady) {
        for (const row of payload.rlBuckets ?? []) daySet.add(startOfUtcDayMs(Date.parse(row.bucketTs)))
        for (const row of payload.rlOffenders ?? []) daySet.add(startOfUtcDayMs(Date.parse(row.bucketTs)))
      }

      const rawTables = this.getActivePartitionedTables(rlReady).filter((t) =>
        t.name === 'apm_http_buckets_1m'
        || t.name === 'apm_signal_buckets_1m'
        || t.name === 'apm_tenant_health_raw_5m'
        || t.name === 'apm_completeness_1m'
        || (rlReady && (t.name === 'apm_rl_buckets_1m' || t.name === 'apm_rl_offenders_1m')),
      )
      if (daySet.size > 0) {
        await this.ensurePartitionsForDays(client, Array.from(daySet), rawTables)
      }

      let expectedRows = 0
      let insertedRows = 0

      await client.query('BEGIN')
      try {
        await client.query(`SET LOCAL statement_timeout = '3000ms'`)

        const httpRes = await this.insertBatchedRows(
          client,
          payload.httpBuckets,
          250,
          'apm_http_buckets_1m',
          'bucket_ts, instance_id, route_key, module_id, req_count, ok_count, err_5xx_count, conflict_409_count, slo_met, slo_total, apdex_s, apdex_t, apdex_f, buckets_all, buckets_ok, partial',
          'ON CONFLICT (bucket_ts, instance_id, route_key) DO NOTHING',
          (row) => [
            row.bucketTs,
            row.instanceId,
            row.routeKey,
            row.moduleId,
            row.reqCount,
            row.okCount,
            row.err5xxCount,
            row.conflict409Count,
            row.sloMet,
            row.sloTotal,
            row.apdexS,
            row.apdexT,
            row.apdexF,
            row.bucketsAll,
            row.bucketsOk,
            row.partial,
          ],
        )
        expectedRows += httpRes.expected
        insertedRows += httpRes.inserted

        const sigRes = await this.insertBatchedRows(
          client,
          payload.signalBuckets,
          250,
          'apm_signal_buckets_1m',
          'bucket_ts, instance_id, series_id, signal_type, metric_name, target_key, variant, sample_count, val_sum, val_min, val_max, hist, partial',
          'ON CONFLICT (bucket_ts, instance_id, series_id) DO NOTHING',
          (row) => [
            row.bucketTs,
            row.instanceId,
            row.seriesId,
            row.signalType,
            row.metricName,
            row.targetKey,
            row.variant,
            row.sampleCount,
            row.valSum,
            row.valMin,
            row.valMax,
            row.hist,
            row.partial,
          ],
        )
        expectedRows += sigRes.expected
        insertedRows += sigRes.inserted

        const tenantRes = await this.insertBatchedRows(
          client,
          payload.tenantHealthBuckets,
          250,
          'apm_tenant_health_raw_5m',
          'bucket_ts, instance_id, tenant_id, req_count, err_5xx_count, conflict_409_count, slo_met, slo_total, buckets_all, queue_jobs, queue_failed, queue_ms_sum',
          'ON CONFLICT (bucket_ts, instance_id, tenant_id) DO NOTHING',
          (row) => [
            row.bucketTs,
            row.instanceId,
            row.tenantId,
            row.reqCount,
            row.err5xxCount,
            row.conflict409Count,
            row.sloMet,
            row.sloTotal,
            row.bucketsAll,
            row.queueJobs,
            row.queueFailed,
            row.queueMsSum,
          ],
        )
        expectedRows += tenantRes.expected
        insertedRows += tenantRes.inserted

        if (rlReady && payload.rlBuckets && payload.rlBuckets.length > 0) {
          const rlBucketRes = await this.insertBatchedRows(
            client,
            payload.rlBuckets,
            250,
            'apm_rl_buckets_1m',
            'bucket_ts, instance_id, bucket_key, route_key, module_id, policy_key, source, tenant_id, org_id, limited_429_count, fail_closed_503_count, fail_open_degraded_count, max_retry_after_sec, client_hll, partial',
            'ON CONFLICT (bucket_ts, instance_id, bucket_key) DO NOTHING',
            (row) => [
              row.bucketTs,
              row.instanceId,
              row.bucketKey,
              row.routeKey,
              row.moduleId,
              row.policyKey,
              row.source,
              row.tenantId,
              row.orgId,
              row.limited429Count,
              row.failClosed503Count,
              row.failOpenDegradedCount,
              row.maxRetryAfterSec,
              Buffer.from(row.clientHll),
              row.partial,
            ],
          )
          expectedRows += rlBucketRes.expected
          insertedRows += rlBucketRes.inserted
        }

        if (rlReady && payload.rlOffenders && payload.rlOffenders.length > 0) {
          const rlOffenderRes = await this.insertBatchedRows(
            client,
            payload.rlOffenders,
            250,
            'apm_rl_offenders_1m',
            'bucket_ts, instance_id, client_hash, client_kind, client_hint, top_route_key, top_policy_key, top_source, tenant_id, org_id, limited_429_count, fail_closed_503_count, est_error, partial',
            'ON CONFLICT (bucket_ts, instance_id, client_hash) DO NOTHING',
            (row) => [
              row.bucketTs,
              row.instanceId,
              row.clientHash,
              row.clientKind,
              row.clientHint,
              row.topRouteKey,
              row.topPolicyKey,
              row.topSource,
              row.tenantId,
              row.orgId,
              row.limited429Count,
              row.failClosed503Count,
              row.estError,
              row.partial,
            ],
          )
          expectedRows += rlOffenderRes.expected
          insertedRows += rlOffenderRes.inserted
        }

        if (payload.completeness) {
          const c = payload.completeness
          expectedRows += 1
          const res = rlReady
            ? await client.query(
                `INSERT INTO apm_completeness_1m (
                   bucket_ts, instance_id, dropped_events, flush_failures,
                   breaker_open_seconds, route_overflow_hits, tenant_overflow_hits, conflict_dropped_rows,
                   rl_overflow_hits, rl_shed_rows
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
                 ON CONFLICT (bucket_ts, instance_id) DO NOTHING`,
                [
                  c.bucketTs,
                  c.instanceId,
                  c.droppedEvents,
                  c.flushFailures,
                  c.breakerOpenSeconds,
                  c.routeOverflowHits,
                  c.tenantOverflowHits,
                  c.conflictDroppedRows,
                  c.rlOverflowHits ?? 0,
                  c.rlShedRows ?? 0,
                ],
              )
            : await client.query(
                `INSERT INTO apm_completeness_1m (
                   bucket_ts, instance_id, dropped_events, flush_failures,
                   breaker_open_seconds, route_overflow_hits, tenant_overflow_hits, conflict_dropped_rows
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                 ON CONFLICT (bucket_ts, instance_id) DO NOTHING`,
                [
                  c.bucketTs,
                  c.instanceId,
                  c.droppedEvents,
                  c.flushFailures,
                  c.breakerOpenSeconds,
                  c.routeOverflowHits,
                  c.tenantOverflowHits,
                  c.conflictDroppedRows,
                ],
              )
          insertedRows += res.rowCount ?? 0
        }

        await this.upsertHeartbeatOnClient(client, payload.heartbeat)
        await client.query('COMMIT')
        return { conflictDroppedRows: Math.max(0, expectedRows - insertedRows) }
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw sanitizeApmError(error, 'APM writeWindow transaction failed')
      }
    })
  }

  private async upsertHeartbeatOnClient(client: PgClientLike, heartbeat: ApmInstanceHeartbeatInput): Promise<void> {
    await client.query(
      `INSERT INTO apm_instance_heartbeats (
         instance_id, role, hostname, pid, app_version, started_at, last_seen_at, stopped_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (instance_id) DO UPDATE SET
         last_seen_at = GREATEST(apm_instance_heartbeats.last_seen_at, EXCLUDED.last_seen_at),
         app_version = EXCLUDED.app_version,
         stopped_at = COALESCE(apm_instance_heartbeats.stopped_at, EXCLUDED.stopped_at)`,
      [
        heartbeat.instanceId,
        heartbeat.role,
        heartbeat.hostname,
        heartbeat.pid,
        heartbeat.appVersion,
        heartbeat.startedAt,
        heartbeat.lastSeenAt,
        heartbeat.stoppedAt ?? null,
      ],
    )
  }

  async upsertHeartbeat(heartbeat: ApmInstanceHeartbeatInput): Promise<void> {
    if (this.isolationState !== 'ready') return
    await this.withClient(async (client) => {
      await this.upsertHeartbeatOnClient(client, heartbeat)
    })
  }

  async markInstanceStopped(instanceId: string, stoppedAtIso: string): Promise<void> {
    if (this.isolationState !== 'ready') return
    await this.withClient(async (client) => {
      await client.query(
        `UPDATE apm_instance_heartbeats
         SET stopped_at = COALESCE(stopped_at, $2), last_seen_at = GREATEST(last_seen_at, $2)
         WHERE instance_id = $1`,
        [instanceId, stoppedAtIso],
      )
    })
  }

  async runMaintenance(
    nowMs = Date.now(),
  ): Promise<{ lockAcquired: boolean; partitionsCreated: number; partitionsDropped: number }> {
    if (this.isolationState !== 'ready') {
      return { lockAcquired: false, partitionsCreated: 0, partitionsDropped: 0 }
    }

    const maintenanceTimeoutMs =
      this.rlSchemaReady === false
        ? Math.max(15_000, this.config.startupTimeoutMs)
        : Math.max(25_000, this.config.startupTimeoutMs)

    return this.withDedicatedClient(
      maintenanceTimeoutMs,
      'APM rollup maintenance',
      async (client) => {
        const lockRes = await client.query(
          'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
          [ROLLUP_LOCK_KEY],
        )
      if (!lockRes.rows[0]?.locked) {
        return { lockAcquired: false, partitionsCreated: 0, partitionsDropped: 0 }
      }

      try {
        const rlReady = await this.checkRlSchemaReady(client, { forceRefresh: this.rlSchemaReady !== true })
        const todayStart = startOfUtcDayMs(nowMs)

        // Compute exact UTC target-bucket aligned bounds so ON CONFLICT DO UPDATE SET
        // never truncates leading buckets during mid-5m or mid-hour runs.
        const fiveMinFromMs = floorUtc5m(nowMs - 15 * 60_000)
        const fiveMinToMs = nowMs - 2 * 60_000
        const oneHourFromMs = floorUtc1h(nowMs - 3 * ONE_HOUR_MS)
        const oneHourToMs = nowMs - 5 * 60_000

        const fiveMinFromIso = new Date(fiveMinFromMs).toISOString()
        const fiveMinToIso = new Date(fiveMinToMs).toISOString()
        const oneHourFromIso = new Date(oneHourFromMs).toISOString()
        const oneHourToIso = new Date(oneHourToMs).toISOString()

        // Ensure partitions cover rollup windows AND today through +3 days ahead (UTC)
        const daySet = new Set<number>([
          startOfUtcDayMs(fiveMinFromMs),
          startOfUtcDayMs(oneHourFromMs),
        ])
        for (let offset = 0; offset <= PARTITION_HORIZON_DAYS; offset += 1) {
          daySet.add(todayStart + offset * DAY_MS)
        }
        let partitionsCreated = await this.ensurePartitionsForDays(
          client,
          Array.from(daySet),
          this.getActivePartitionedTables(rlReady),
        )

        // Rollups inside a single bounded transaction (10 s statement_timeout)
        await client.query('BEGIN')
        try {
          await client.query(`SET LOCAL statement_timeout = '10000ms'`)

          // 1. HTTP 1m -> 5m
          await client.query(
            `INSERT INTO apm_http_buckets_5m (
               bucket_ts, route_key, module_id,
               req_count, ok_count, err_5xx_count, conflict_409_count,
               slo_met, slo_total, apdex_s, apdex_t, apdex_f,
               buckets_all, buckets_ok
             )
             SELECT
               to_timestamp(floor(extract(epoch FROM bucket_ts) / 300) * 300) AS bucket_5m,
               route_key,
               MAX(module_id) AS module_id,
               SUM(req_count)::int4,
               SUM(ok_count)::int4,
               SUM(err_5xx_count)::int4,
               SUM(conflict_409_count)::int4,
               SUM(slo_met)::int4,
               SUM(slo_total)::int4,
               SUM(apdex_s)::int4,
               SUM(apdex_t)::int4,
               SUM(apdex_f)::int4,
               apm_sum_hist(buckets_all),
               apm_sum_hist(buckets_ok)
             FROM apm_http_buckets_1m
             WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
             GROUP BY 1, route_key
             ON CONFLICT (bucket_ts, route_key) DO UPDATE SET
               module_id = EXCLUDED.module_id,
               req_count = EXCLUDED.req_count,
               ok_count = EXCLUDED.ok_count,
               err_5xx_count = EXCLUDED.err_5xx_count,
               conflict_409_count = EXCLUDED.conflict_409_count,
               slo_met = EXCLUDED.slo_met,
               slo_total = EXCLUDED.slo_total,
               apdex_s = EXCLUDED.apdex_s,
               apdex_t = EXCLUDED.apdex_t,
               apdex_f = EXCLUDED.apdex_f,
               buckets_all = EXCLUDED.buckets_all,
               buckets_ok = EXCLUDED.buckets_ok`,
            [fiveMinFromIso, fiveMinToIso],
          )

          // 2. Signal 1m -> 5m (exact pod_count = COUNT(DISTINCT instance_id))
          await client.query(
            `INSERT INTO apm_signal_buckets_5m (
               bucket_ts, series_id, signal_type, metric_name, target_key, variant,
               sample_count, pod_count, val_sum, val_min, val_max, hist
             )
             SELECT
               to_timestamp(floor(extract(epoch FROM bucket_ts) / 300) * 300) AS bucket_5m,
               series_id,
               MAX(signal_type),
               MAX(metric_name),
               MAX(target_key),
               MAX(variant),
               SUM(sample_count)::int4,
               COUNT(DISTINCT instance_id)::int4,
               SUM(val_sum),
               MIN(val_min),
               MAX(val_max),
               apm_sum_hist(hist)
             FROM apm_signal_buckets_1m
             WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
             GROUP BY 1, series_id
             ON CONFLICT (bucket_ts, series_id) DO UPDATE SET
               sample_count = EXCLUDED.sample_count,
               pod_count = EXCLUDED.pod_count,
               val_sum = EXCLUDED.val_sum,
               val_min = EXCLUDED.val_min,
               val_max = EXCLUDED.val_max,
               hist = EXCLUDED.hist`,
            [fiveMinFromIso, fiveMinToIso],
          )

          // 3. Tenant Health raw_5m -> 5m
          await client.query(
            `INSERT INTO apm_tenant_health_5m (
               bucket_ts, tenant_id,
               req_count, err_5xx_count, conflict_409_count,
               slo_met, slo_total, buckets_all,
               queue_jobs, queue_failed, queue_ms_sum
             )
             SELECT
               to_timestamp(floor(extract(epoch FROM bucket_ts) / 300) * 300) AS bucket_5m,
               tenant_id,
               SUM(req_count)::int4,
               SUM(err_5xx_count)::int4,
               SUM(conflict_409_count)::int4,
               SUM(slo_met)::int4,
               SUM(slo_total)::int4,
               apm_sum_hist(buckets_all),
               SUM(queue_jobs)::int4,
               SUM(queue_failed)::int4,
               SUM(queue_ms_sum)
             FROM apm_tenant_health_raw_5m
             WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
             GROUP BY 1, tenant_id
             ON CONFLICT (bucket_ts, tenant_id) DO UPDATE SET
               req_count = EXCLUDED.req_count,
               err_5xx_count = EXCLUDED.err_5xx_count,
               conflict_409_count = EXCLUDED.conflict_409_count,
               slo_met = EXCLUDED.slo_met,
               slo_total = EXCLUDED.slo_total,
               buckets_all = EXCLUDED.buckets_all,
               queue_jobs = EXCLUDED.queue_jobs,
               queue_failed = EXCLUDED.queue_failed,
               queue_ms_sum = EXCLUDED.queue_ms_sum`,
            [fiveMinFromIso, fiveMinToIso],
          )

          // 4. HTTP 1m -> 1h (UTC hour-aligned)
          await client.query(
            `INSERT INTO apm_http_buckets_1h (
               bucket_ts, route_key, module_id,
               req_count, ok_count, err_5xx_count, conflict_409_count,
               slo_met, slo_total, apdex_s, apdex_t, apdex_f,
               buckets_all, buckets_ok
             )
             SELECT
               date_trunc('hour', bucket_ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_1h,
               route_key,
               MAX(module_id) AS module_id,
               SUM(req_count)::int4,
               SUM(ok_count)::int4,
               SUM(err_5xx_count)::int4,
               SUM(conflict_409_count)::int4,
               SUM(slo_met)::int4,
               SUM(slo_total)::int4,
               SUM(apdex_s)::int4,
               SUM(apdex_t)::int4,
               SUM(apdex_f)::int4,
               apm_sum_hist(buckets_all),
               apm_sum_hist(buckets_ok)
             FROM apm_http_buckets_1m
             WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
             GROUP BY 1, route_key
             ON CONFLICT (bucket_ts, route_key) DO UPDATE SET
               module_id = EXCLUDED.module_id,
               req_count = EXCLUDED.req_count,
               ok_count = EXCLUDED.ok_count,
               err_5xx_count = EXCLUDED.err_5xx_count,
               conflict_409_count = EXCLUDED.conflict_409_count,
               slo_met = EXCLUDED.slo_met,
               slo_total = EXCLUDED.slo_total,
               apdex_s = EXCLUDED.apdex_s,
               apdex_t = EXCLUDED.apdex_t,
               apdex_f = EXCLUDED.apdex_f,
               buckets_all = EXCLUDED.buckets_all,
               buckets_ok = EXCLUDED.buckets_ok`,
            [oneHourFromIso, oneHourToIso],
          )

          // 5. Signal 1m -> 1h (exact pod_count = COUNT(DISTINCT instance_id), UTC hour-aligned)
          await client.query(
            `INSERT INTO apm_signal_buckets_1h (
               bucket_ts, series_id, signal_type, metric_name, target_key, variant,
               sample_count, pod_count, val_sum, val_min, val_max, hist
             )
             SELECT
               date_trunc('hour', bucket_ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_1h,
               series_id,
               MAX(signal_type),
               MAX(metric_name),
               MAX(target_key),
               MAX(variant),
               SUM(sample_count)::int4,
               COUNT(DISTINCT instance_id)::int4,
               SUM(val_sum),
               MIN(val_min),
               MAX(val_max),
               apm_sum_hist(hist)
             FROM apm_signal_buckets_1m
             WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
             GROUP BY 1, series_id
             ON CONFLICT (bucket_ts, series_id) DO UPDATE SET
               sample_count = EXCLUDED.sample_count,
               pod_count = EXCLUDED.pod_count,
               val_sum = EXCLUDED.val_sum,
               val_min = EXCLUDED.val_min,
               val_max = EXCLUDED.val_max,
               hist = EXCLUDED.hist`,
            [oneHourFromIso, oneHourToIso],
          )

          // 6. Tenant Health raw_5m -> 1h (UTC hour-aligned)
          await client.query(
            `INSERT INTO apm_tenant_health_1h (
               bucket_ts, tenant_id,
               req_count, err_5xx_count, conflict_409_count,
               slo_met, slo_total, buckets_all,
               queue_jobs, queue_failed, queue_ms_sum
             )
             SELECT
               date_trunc('hour', bucket_ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_1h,
               tenant_id,
               SUM(req_count)::int4,
               SUM(err_5xx_count)::int4,
               SUM(conflict_409_count)::int4,
               SUM(slo_met)::int4,
               SUM(slo_total)::int4,
               apm_sum_hist(buckets_all),
               SUM(queue_jobs)::int4,
               SUM(queue_failed)::int4,
               SUM(queue_ms_sum)
             FROM apm_tenant_health_raw_5m
             WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
             GROUP BY 1, tenant_id
             ON CONFLICT (bucket_ts, tenant_id) DO UPDATE SET
               req_count = EXCLUDED.req_count,
               err_5xx_count = EXCLUDED.err_5xx_count,
               conflict_409_count = EXCLUDED.conflict_409_count,
               slo_met = EXCLUDED.slo_met,
               slo_total = EXCLUDED.slo_total,
               buckets_all = EXCLUDED.buckets_all,
               queue_jobs = EXCLUDED.queue_jobs,
               queue_failed = EXCLUDED.queue_failed,
               queue_ms_sum = EXCLUDED.queue_ms_sum`,
            [oneHourFromIso, oneHourToIso],
          )

          // 7. Completeness 1m -> 1h (UTC hour-aligned)
          if (rlReady) {
            await client.query(
              `INSERT INTO apm_completeness_1h (
                 bucket_ts, dropped_events, flush_failures, breaker_open_seconds,
                 route_overflow_hits, tenant_overflow_hits, conflict_dropped_rows,
                 rl_overflow_hits, rl_shed_rows
               )
               SELECT
                 date_trunc('hour', bucket_ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_1h,
                 SUM(dropped_events)::int4,
                 SUM(flush_failures)::int4,
                 SUM(breaker_open_seconds)::int4,
                 SUM(route_overflow_hits)::int4,
                 SUM(tenant_overflow_hits)::int4,
                 SUM(conflict_dropped_rows)::int4,
                 SUM(rl_overflow_hits)::int4,
                 SUM(rl_shed_rows)::int4
               FROM apm_completeness_1m
               WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
               GROUP BY 1
               ON CONFLICT (bucket_ts) DO UPDATE SET
                 dropped_events = EXCLUDED.dropped_events,
                 flush_failures = EXCLUDED.flush_failures,
                 breaker_open_seconds = EXCLUDED.breaker_open_seconds,
                 route_overflow_hits = EXCLUDED.route_overflow_hits,
                 tenant_overflow_hits = EXCLUDED.tenant_overflow_hits,
                 conflict_dropped_rows = EXCLUDED.conflict_dropped_rows,
                 rl_overflow_hits = EXCLUDED.rl_overflow_hits,
                 rl_shed_rows = EXCLUDED.rl_shed_rows`,
              [oneHourFromIso, oneHourToIso],
            )
          } else {
            await client.query(
              `INSERT INTO apm_completeness_1h (
                 bucket_ts, dropped_events, flush_failures, breaker_open_seconds,
                 route_overflow_hits, tenant_overflow_hits, conflict_dropped_rows
               )
               SELECT
                 date_trunc('hour', bucket_ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_1h,
                 SUM(dropped_events)::int4,
                 SUM(flush_failures)::int4,
                 SUM(breaker_open_seconds)::int4,
                 SUM(route_overflow_hits)::int4,
                 SUM(tenant_overflow_hits)::int4,
                 SUM(conflict_dropped_rows)::int4
               FROM apm_completeness_1m
               WHERE bucket_ts >= $1::timestamptz AND bucket_ts < $2::timestamptz
               GROUP BY 1
               ON CONFLICT (bucket_ts) DO UPDATE SET
                 dropped_events = EXCLUDED.dropped_events,
                 flush_failures = EXCLUDED.flush_failures,
                 breaker_open_seconds = EXCLUDED.breaker_open_seconds,
                 route_overflow_hits = EXCLUDED.route_overflow_hits,
                 tenant_overflow_hits = EXCLUDED.tenant_overflow_hits,
                 conflict_dropped_rows = EXCLUDED.conflict_dropped_rows`,
              [oneHourFromIso, oneHourToIso],
            )
          }

          // 8. Prune old heartbeats (> 7 days unseen)
          const heartbeatCutoffIso = new Date(nowMs - 7 * DAY_MS).toISOString()
          await client.query(
            'DELETE FROM apm_instance_heartbeats WHERE last_seen_at < $1::timestamptz',
            [heartbeatCutoffIso],
          )

          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined)
          throw sanitizeApmError(error, 'APM rollup maintenance failed')
        }

        // 8b. Isolated rate-limit rollup transaction (never rolls back core 001 rollups or skips partition pruning)
        if (rlReady) {
          try {
            const rlState = await readRlRollupState(client)
            const rlPlan = planRlRollupWindows(rlState, this.config, nowMs)
            if (rlPlan.requiredDayStartsMs.length > 0) {
              for (const spec of RL_PARTITIONED_TABLES) {
                const retentionCutoff = todayStart - spec.retentionDays(this.config) * DAY_MS
                const nonExpiredDays = rlPlan.requiredDayStartsMs.filter((dayStart) => dayStart >= retentionCutoff)
                if (nonExpiredDays.length > 0) {
                  partitionsCreated += await this.ensurePartitionsForDays(client, nonExpiredDays, [spec])
                }
              }
            }
            await client.query('BEGIN')
            try {
              await client.query(`SET LOCAL statement_timeout = '10000ms'`)
              await executeRlRollupsInTransaction(client, rlPlan)
              await client.query('COMMIT')
            } catch (innerError) {
              await client.query('ROLLBACK').catch(() => undefined)
              throw innerError
            }
          } catch (rlError) {
            logger.warn('APM rate-limit rollup transaction failed; core APM rollups preserved', {
              err: sanitizeApmError(rlError, 'apm_rl_maintenance_failed'),
            })
            safeReportError(rlError, 'apm.rl_maintenance_failed')
          }
        }

        // 9. Drop expired daily partitions outside transaction lock contention
        const partitionsDropped = await this.dropExpiredPartitions(client, todayStart, rlReady)

        return { lockAcquired: true, partitionsCreated, partitionsDropped }
      } catch (error) {
        logger.error('APM maintenance run failed', { err: sanitizeApmError(error, 'apm_maintenance_failed') })
        safeReportError(error, 'apm.maintenance_failed')
        throw sanitizeApmError(error, 'APM maintenance run failed')
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [ROLLUP_LOCK_KEY]).catch(() => undefined)
      }
    })
  }

  private async dropExpiredPartitions(
    client: PgQueryClientLike,
    todayStartMs: number,
    rlReady = false,
  ): Promise<number> {
    let dropped = 0
    for (const spec of this.getActivePartitionedTables(rlReady)) {
      const retentionDays = spec.retentionDays(this.config)
      const cutoffDayStartMs = todayStartMs - retentionDays * DAY_MS
      const res = await client.query(
        `SELECT c.relname AS part_name
         FROM pg_inherits i
         JOIN pg_class p ON p.oid = i.inhparent
         JOIN pg_class c ON c.oid = i.inhrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE p.relname = $1 AND n.nspname = current_schema()`,
        [spec.name],
      )
      for (const row of res.rows) {
        const partName = String(row.part_name ?? '')
        const match = /_p_(\d{4})(\d{2})(\d{2})$/.exec(partName)
        if (!match) continue
        const partDayMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
        if (partDayMs < cutoffDayStartMs) {
          if (/^[a-z0-9_]+$/.test(partName)) {
            await client.query(`DROP TABLE IF EXISTS ${partName}`)
            this.ensuredPartitionKeys.delete(`${spec.name}:${match[1]}${match[2]}${match[3]}`)
            dropped += 1
          }
        }
      }
    }
    return dropped
  }

  async probe(): Promise<ApmProbeResult> {
    if (!this.config.databaseUrl || !this.pool) {
      return {
        configured: false,
        ok: false,
        latencyMs: 0,
        isolationState: 'unconfigured',
        clusterIdentityVerified: null,
        partitionHorizonDays: null,
      }
    }

    const startedAt = Date.now()
    if (this.isolationState === 'permanently_disabled_isolation_violation') {
      return {
        configured: true,
        ok: false,
        latencyMs: 0,
        isolationState: this.isolationState,
        clusterIdentityVerified: this.clusterIdentityVerified,
        partitionHorizonDays: null,
        detail: 'APM storage disabled due to database isolation violation',
      }
    }

    try {
      if (this.isolationState === 'unverified_pending_probe') {
        await this.verifyIsolation({ deferOnUnavailable: true })
        const nextState = this.getIsolationState()
        if (nextState !== 'ready' && nextState !== 'migration_pending') {
          return {
            configured: true,
            ok: false,
            latencyMs: Date.now() - startedAt,
            isolationState: nextState,
            clusterIdentityVerified: this.clusterIdentityVerified,
            partitionHorizonDays: null,
            detail:
              nextState === 'permanently_disabled_isolation_violation'
                ? 'APM storage disabled due to database isolation violation'
                : 'APM database isolation check pending',
          }
        }
      }

      if (this.isolationState === 'migration_pending') {
        return {
          configured: true,
          ok: false,
          latencyMs: Date.now() - startedAt,
          isolationState: this.isolationState,
          clusterIdentityVerified: this.clusterIdentityVerified,
          partitionHorizonDays: null,
          detail: 'APM database migration pending',
        }
      }

      const partitionHorizonDays = await this.withClient(async (client) => {
        await client.query('SELECT 1')
        const res = await client.query(
          `SELECT c.relname AS part_name
           FROM pg_inherits i
           JOIN pg_class p ON p.oid = i.inhparent
           JOIN pg_class c ON c.oid = i.inhrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE p.relname = 'apm_http_buckets_1m' AND n.nspname = current_schema()`,
        )
        const todayStart = startOfUtcDayMs(Date.now())
        let maxDayMs: number | null = null
        for (const row of res.rows) {
          const match = /_p_(\d{4})(\d{2})(\d{2})$/.exec(String(row.part_name ?? ''))
          if (!match) continue
          const partDayMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
          if (maxDayMs === null || partDayMs > maxDayMs) {
            maxDayMs = partDayMs
          }
        }
        if (maxDayMs === null) return 0
        return Math.max(0, Math.floor((maxDayMs - todayStart) / DAY_MS))
      })

      return {
        configured: true,
        ok: true,
        latencyMs: Date.now() - startedAt,
        isolationState: this.isolationState,
        clusterIdentityVerified: this.clusterIdentityVerified,
        partitionHorizonDays,
      }
    } catch (error) {
      return {
        configured: true,
        ok: false,
        latencyMs: Date.now() - startedAt,
        isolationState: this.isolationState,
        clusterIdentityVerified: this.clusterIdentityVerified,
        partitionHorizonDays: null,
        detail: getSanitizedApmErrorDetail(error, 'APM storage probe failed'),
      }
    }
  }

  async queryOverview(range: ApmRange, nowMs = Date.now()): Promise<ApmOverviewRawData> {
    if (this.isolationState === 'unverified_pending_probe') {
      await this.verifyIsolation({ deferOnUnavailable: true })
    }
    if (this.isolationState !== 'ready' && this.isolationState !== 'migration_pending') {
      throw new Error(`[internal] APM storage unavailable (state: ${this.isolationState})`)
    }

    const durationMs = RANGE_DURATION_MS[range]
    const windowStartIso = new Date(nowMs - durationMs).toISOString()
    const windowEndIso = new Date(nowMs).toISOString()
    const liveTailStartIso = new Date(nowMs - FIVE_MIN_MS).toISOString()
    const heartbeatCutoffIso = new Date(nowMs - 15 * 60_000).toISOString()

    return this.withClient(async (client) => {
      const primaryHttpTable = range === '1h' ? 'apm_http_buckets_1m' : range === '6h' || range === '24h' ? 'apm_http_buckets_5m' : 'apm_http_buckets_1h'
      const primarySignalTable = range === '1h' ? 'apm_signal_buckets_1m' : range === '6h' || range === '24h' ? 'apm_signal_buckets_5m' : 'apm_signal_buckets_1h'
      const primaryTenantTable = range === '7d' || range === '30d' ? 'apm_tenant_health_1h' : 'apm_tenant_health_5m'
      const primaryCompletenessTable = range === '7d' || range === '30d' ? 'apm_completeness_1h' : 'apm_completeness_1m'

      let httpTable = primaryHttpTable
      let signalTable = primarySignalTable
      let usedColdStartFallback = false

      let httpSeriesRes = await this.queryHttpSeries(client, httpTable, windowStartIso, windowEndIso)
      if (httpSeriesRes.length === 0 && primaryHttpTable !== 'apm_http_buckets_1m') {
        const fallbackRows = await this.queryHttpSeries(client, 'apm_http_buckets_1m', windowStartIso, windowEndIso)
        if (fallbackRows.length > 0) {
          httpTable = 'apm_http_buckets_1m'
          signalTable = 'apm_signal_buckets_1m'
          httpSeriesRes = fallbackRows
          usedColdStartFallback = true
        }
      }

      const liveTailHttp = await this.queryHttpSeries(client, 'apm_http_buckets_1m', liveTailStartIso, windowEndIso)
      const topEndpoints = await this.queryTopEndpoints(client, httpTable, windowStartIso, windowEndIso)
      const liveSignals = await this.querySignalSummary(client, 'apm_signal_buckets_1m', liveTailStartIso, windowEndIso)
      const windowSignals = await this.querySignalSummary(client, signalTable, windowStartIso, windowEndIso)
      const runtimeSeries = await this.queryRuntimeSeries(client, signalTable, windowStartIso, windowEndIso)
      const tenantHealthPrimary = await this.queryTenantHealth(client, primaryTenantTable, windowStartIso, windowEndIso)
      const instancesRes = await client.query(
        `SELECT instance_id, role, hostname, pid, app_version, started_at, last_seen_at, stopped_at
         FROM apm_instance_heartbeats
         WHERE last_seen_at >= $1::timestamptz
         ORDER BY last_seen_at DESC
         LIMIT 200`,
        [heartbeatCutoffIso],
      )
      const rlReady = await this.checkRlSchemaReady(client, { forceRefresh: this.rlSchemaReady !== true })
      const completenessPrimary = await this.queryCompleteness(client, primaryCompletenessTable, windowStartIso, windowEndIso, rlReady)

      let tenantTable = primaryTenantTable
      let tenantHealth = tenantHealthPrimary
      if (tenantHealth.length === 0) {
        tenantTable = 'apm_tenant_health_raw_5m'
        tenantHealth = await this.queryTenantHealth(client, tenantTable, windowStartIso, windowEndIso)
      }
      const tenantHealthSummary = await this.queryTenantHealthSummary(client, tenantTable, windowStartIso, windowEndIso)

      let completeness = completenessPrimary
      if (
        primaryCompletenessTable === 'apm_completeness_1h'
        && completeness.droppedEvents === 0
        && completeness.flushFailures === 0
        && completeness.breakerOpenSeconds === 0
        && completeness.routeOverflowHits === 0
        && completeness.tenantOverflowHits === 0
        && completeness.conflictDroppedRows === 0
        && (completeness.rlOverflowHits ?? 0) === 0
        && (completeness.rlShedRows ?? 0) === 0
      ) {
        completeness = await this.queryCompleteness(client, 'apm_completeness_1m', windowStartIso, windowEndIso, rlReady)
      }

      const rateLimits = rlReady ? await queryOverviewRateLimits(client, range, nowMs) : undefined

      return {
        range,
        windowStartIso,
        windowEndIso,
        httpSeries: httpSeriesRes,
        liveTailHttp,
        topEndpoints,
        liveSignals,
        windowSignals,
        runtimeSeries,
        tenantHealth,
        tenantHealthSummary,
        instances: normalizeInstanceRows(instancesRes.rows),
        completeness,
        usedColdStartFallback,
        rateLimits,
      }
    })
  }

  async queryRateLimits(
    range: ApmRange,
    filters?: ApmRateLimitsFilters,
    nowMs = Date.now(),
  ): Promise<ApmRateLimitsRawData> {
    if (this.isolationState === 'unverified_pending_probe') {
      await this.verifyIsolation({ deferOnUnavailable: true })
    }
    if (this.isolationState !== 'ready' && this.isolationState !== 'migration_pending') {
      throw new Error(`[internal] APM storage unavailable (state: ${this.isolationState})`)
    }

    return this.withClient(async (client) => {
      const rlReady = await this.checkRlSchemaReady(client, { forceRefresh: this.rlSchemaReady !== true })
      return queryRateLimitsData(client, range, filters, nowMs, rlReady)
    })
  }

  private async queryHttpSeries(
    client: PgClientLike,
    table: string,
    fromIso: string,
    toIso: string,
  ): Promise<ApmNormalizedHttpSeriesRow[]> {
    const res = await client.query(
      `SELECT
         bucket_ts,
         SUM(req_count) AS req_count,
         SUM(ok_count) AS ok_count,
         SUM(err_5xx_count) AS err_5xx_count,
         SUM(conflict_409_count) AS conflict_409_count,
         SUM(slo_met) AS slo_met,
         SUM(slo_total) AS slo_total,
         SUM(apdex_s) AS apdex_s,
         SUM(apdex_t) AS apdex_t,
         SUM(apdex_f) AS apdex_f,
         apm_sum_hist(buckets_all) AS buckets_all,
         apm_sum_hist(buckets_ok) AS buckets_ok
       FROM ${table}
       WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz
       GROUP BY bucket_ts
       ORDER BY bucket_ts ASC`,
      [fromIso, toIso],
    )
    return normalizeHttpSeriesRows(res.rows)
  }

  private async queryTopEndpoints(
    client: PgClientLike,
    table: string,
    fromIso: string,
    toIso: string,
  ): Promise<ApmNormalizedEndpointRow[]> {
    const res = await client.query(
      `WITH agg AS (
         SELECT
           route_key,
           MAX(module_id) AS module_id,
           SUM(req_count) AS req_count,
           SUM(err_5xx_count) AS err_5xx_count,
           SUM(conflict_409_count) AS conflict_409_count,
           SUM(slo_met) AS slo_met,
           SUM(slo_total) AS slo_total,
           apm_sum_hist(buckets_all) AS buckets_all
         FROM ${table}
         WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz
         GROUP BY route_key
       ),
       scored AS (
         SELECT
           a.*,
           CASE WHEN a.req_count > 0 THEN a.err_5xx_count::float8 / a.req_count::float8 ELSE 0 END AS err_5xx_rate,
           COALESCE(p.p95_est_ms, -1) AS p95_est_ms,
           COALESCE(p.p50_est_ms, 0) AS p50_est_ms
         FROM agg a
         LEFT JOIN LATERAL (
           WITH vals AS (
             SELECT
               idx,
               COALESCE(val, 0)::float8 AS cnt,
               SUM(COALESCE(val, 0)::float8) OVER (ORDER BY idx) AS cum,
               SUM(COALESCE(val, 0)::float8) OVER () AS total,
               (ARRAY[5,10,25,50,100,150,200,250,300,400,500,750,1000,1500,2000,3000,5000,10000,30000,60000,300000,300000]::float8[])[idx] AS upper_ms,
               (ARRAY[0,5,10,25,50,100,150,200,250,300,400,500,750,1000,1500,2000,3000,5000,10000,30000,60000,300000]::float8[])[idx] AS lower_ms
             FROM unnest(a.buckets_all) WITH ORDINALITY AS t(val, idx)
           )
           SELECT
             (
               SELECT CASE
                 WHEN total < 20 THEN NULL
                 WHEN idx >= 22 THEN 300000::float8
                 WHEN cnt > 0 THEN lower_ms + LEAST(1.0, GREATEST(0.0, (total * 0.95 - (cum - cnt)) / cnt)) * (upper_ms - lower_ms)
                 ELSE upper_ms
               END
               FROM vals
               WHERE total >= 20 AND cum >= total * 0.95
               ORDER BY idx ASC
               LIMIT 1
             ) AS p95_est_ms,
             (
               SELECT CASE
                 WHEN total < 1 THEN NULL
                 WHEN idx >= 22 THEN 300000::float8
                 WHEN cnt > 0 THEN lower_ms + LEAST(1.0, GREATEST(0.0, (total * 0.50 - (cum - cnt)) / cnt)) * (upper_ms - lower_ms)
                 ELSE upper_ms
               END
               FROM vals
               WHERE total >= 1 AND cum >= total * 0.50
               ORDER BY idx ASC
               LIMIT 1
             ) AS p50_est_ms
         ) p ON true
       ),
       candidates AS (
         (SELECT route_key FROM scored ORDER BY p95_est_ms DESC, req_count DESC LIMIT 50)
         UNION
         (SELECT route_key FROM scored ORDER BY (CASE WHEN p95_est_ms >= 0 THEN p95_est_ms ELSE p50_est_ms END) * req_count DESC, req_count DESC LIMIT 50)
         UNION
         (SELECT route_key FROM scored ORDER BY err_5xx_rate DESC, req_count DESC LIMIT 50)
         UNION
         (SELECT route_key FROM scored ORDER BY req_count DESC LIMIT 50)
       )
       SELECT
         s.route_key,
         s.module_id,
         s.req_count,
         s.err_5xx_count,
         s.conflict_409_count,
         s.slo_met,
         s.slo_total,
         s.buckets_all
       FROM scored s
       JOIN candidates c ON c.route_key = s.route_key
       ORDER BY s.req_count DESC`,
      [fromIso, toIso],
    )
    return normalizeEndpointRows(res.rows)
  }

  private async querySignalSummary(
    client: PgClientLike,
    table: string,
    fromIso: string,
    toIso: string,
  ): Promise<ApmNormalizedSignalSummaryRow[]> {
    const res = await client.query(
      `SELECT
         signal_type,
         metric_name,
         target_key,
         variant,
         SUM(sample_count) AS sample_count,
         SUM(val_sum) AS val_sum,
         MIN(val_min) AS val_min,
         MAX(val_max) AS val_max,
         apm_sum_hist(hist) AS hist
       FROM ${table}
       WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz
       GROUP BY signal_type, metric_name, target_key, variant`,
      [fromIso, toIso],
    )
    return normalizeSignalSummaryRows(res.rows)
  }

  private async queryRuntimeSeries(
    client: PgClientLike,
    table: string,
    fromIso: string,
    toIso: string,
  ): Promise<ApmNormalizedRuntimePointRow[]> {
    const res = await client.query(
      `SELECT
         bucket_ts,
         metric_name,
         target_key,
         variant,
         SUM(sample_count) AS sample_count,
         SUM(val_sum) AS val_sum,
         MAX(val_max) AS val_max
       FROM ${table}
       WHERE bucket_ts >= $1::timestamptz
         AND bucket_ts <= $2::timestamptz
         AND signal_type IN ('runtime', 'db_pool')
         AND metric_name IN (
           'apm.runtime.eventloop.delay.p99',
           'apm.runtime.heap.used_mb',
           'om.db.pool.connections',
           'om.db.pool.pending_requests'
         )
       GROUP BY bucket_ts, metric_name, target_key, variant
       ORDER BY bucket_ts ASC`,
      [fromIso, toIso],
    )
    return normalizeRuntimeSeriesRows(res.rows)
  }

  private async queryTenantHealth(
    client: PgClientLike,
    table: string,
    fromIso: string,
    toIso: string,
  ): Promise<ApmNormalizedTenantRow[]> {
    const res = await client.query(
      `WITH per_tenant AS (
         SELECT
           tenant_id,
           SUM(req_count) AS req_count,
           SUM(err_5xx_count) AS err_5xx_count,
           SUM(conflict_409_count) AS conflict_409_count,
           SUM(slo_met) AS slo_met,
           SUM(slo_total) AS slo_total,
           apm_sum_hist(buckets_all) AS buckets_all,
           SUM(queue_jobs) AS queue_jobs,
           SUM(queue_failed) AS queue_failed,
           SUM(queue_ms_sum) AS queue_ms_sum
         FROM ${table}
         WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz
         GROUP BY tenant_id
       ),
       scored AS (
         SELECT
           p.*,
           (
             p.tenant_id NOT IN ('__unscoped__', '__other__')
             AND (
               (p.slo_total > 0 AND ROUND((p.slo_met::numeric / p.slo_total::numeric) * 100, 2) < $3::numeric)
               OR (p.req_count > 0 AND ROUND((p.err_5xx_count::numeric / p.req_count::numeric) * 100, 2) >= $4::numeric)
             )
           ) AS is_breaching,
           CASE WHEN p.req_count > 0 THEN p.err_5xx_count::float8 / p.req_count::float8 ELSE 0.0 END AS err_5xx_ratio,
           CASE WHEN p.slo_total > 0 THEN (p.slo_met::float8 / p.slo_total::float8) * 100.0 ELSE 100.0 END AS slo_pct
         FROM per_tenant p
       ),
       candidates AS (
         (
           SELECT tenant_id
           FROM scored
           WHERE is_breaching
           ORDER BY err_5xx_ratio DESC, slo_pct ASC, req_count DESC, tenant_id ASC
           LIMIT 50
         )
         UNION
         (
           SELECT tenant_id
           FROM scored
           ORDER BY req_count + queue_jobs DESC, tenant_id ASC
           LIMIT 100
         )
       )
       SELECT
         s.tenant_id,
         s.req_count,
         s.err_5xx_count,
         s.conflict_409_count,
         s.slo_met,
         s.slo_total,
         s.buckets_all,
         s.queue_jobs,
         s.queue_failed,
         s.queue_ms_sum
       FROM scored s
       INNER JOIN candidates c ON c.tenant_id = s.tenant_id
       ORDER BY s.is_breaching DESC, s.req_count + s.queue_jobs DESC, s.tenant_id ASC`,
      [fromIso, toIso, this.config.sloTargetPct, this.config.critical5xxPct],
    )
    return normalizeTenantRows(res.rows)
  }

  private async queryTenantHealthSummary(
    client: PgClientLike,
    table: string,
    fromIso: string,
    toIso: string,
  ): Promise<ApmTenantHealthSummary> {
    const res = await client.query(
      `WITH per_tenant AS (
         SELECT
           tenant_id,
           SUM(req_count) AS req_count,
           SUM(err_5xx_count) AS err_5xx_count,
           SUM(slo_met) AS slo_met,
           SUM(slo_total) AS slo_total
         FROM ${table}
         WHERE bucket_ts >= $1::timestamptz
           AND bucket_ts <= $2::timestamptz
           AND tenant_id NOT IN ('__unscoped__', '__other__')
         GROUP BY tenant_id
       )
       SELECT
         COUNT(*) AS observed_tenant_count,
         COUNT(*) FILTER (
           WHERE (slo_total > 0 AND ROUND((slo_met::numeric / slo_total::numeric) * 100, 2) < $3::numeric)
              OR (req_count > 0 AND ROUND((err_5xx_count::numeric / req_count::numeric) * 100, 2) >= $4::numeric)
         ) AS degraded_tenant_count
       FROM per_tenant`,
      [fromIso, toIso, this.config.sloTargetPct, this.config.critical5xxPct],
    )
    const row = res.rows[0]
    return {
      observedTenantCount: Math.max(0, Math.trunc(toFiniteNumber(row?.observed_tenant_count))),
      degradedTenantCount: Math.max(0, Math.trunc(toFiniteNumber(row?.degraded_tenant_count))),
    }
  }

  private async queryCompleteness(
    client: PgClientLike,
    table: string,
    fromIso: string,
    toIso: string,
    includeRlColumns = true,
  ): Promise<ApmNormalizedCompletenessTotals> {
    const baseQuery = `SELECT
         COALESCE(SUM(dropped_events), 0) AS dropped_events,
         COALESCE(SUM(flush_failures), 0) AS flush_failures,
         COALESCE(SUM(breaker_open_seconds), 0) AS breaker_open_seconds,
         COALESCE(SUM(route_overflow_hits), 0) AS route_overflow_hits,
         COALESCE(SUM(tenant_overflow_hits), 0) AS tenant_overflow_hits,
         COALESCE(SUM(conflict_dropped_rows), 0) AS conflict_dropped_rows
       FROM ${table}
       WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz`

    if (!includeRlColumns) {
      const res = await client.query(baseQuery, [fromIso, toIso])
      return normalizeCompletenessRow(res.rows[0])
    }

    try {
      const res = await client.query(
        `SELECT
           COALESCE(SUM(dropped_events), 0) AS dropped_events,
           COALESCE(SUM(flush_failures), 0) AS flush_failures,
           COALESCE(SUM(breaker_open_seconds), 0) AS breaker_open_seconds,
           COALESCE(SUM(route_overflow_hits), 0) AS route_overflow_hits,
           COALESCE(SUM(tenant_overflow_hits), 0) AS tenant_overflow_hits,
           COALESCE(SUM(conflict_dropped_rows), 0) AS conflict_dropped_rows,
           COALESCE(SUM(rl_overflow_hits), 0) AS rl_overflow_hits,
           COALESCE(SUM(rl_shed_rows), 0) AS rl_shed_rows
         FROM ${table}
         WHERE bucket_ts >= $1::timestamptz AND bucket_ts <= $2::timestamptz`,
        [fromIso, toIso],
      )
      return normalizeCompletenessRow(res.rows[0])
    } catch (error) {
      if (isPgUndefinedSchemaError(error)) {
        const res = await client.query(baseQuery, [fromIso, toIso])
        return normalizeCompletenessRow(res.rows[0])
      }
      throw error
    }
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.pool) {
      await this.pool.end().catch(() => undefined)
    }
  }
}

export function createPostgresApmStorage(options: PostgresApmStorageOptions): PostgresApmStorage {
  return new PostgresApmStorage(options)
}
