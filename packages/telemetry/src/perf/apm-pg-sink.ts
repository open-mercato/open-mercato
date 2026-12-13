/**
 * Dedicated PostgreSQL sink for the Phase 0 APM PoC (poc/apm-phase0 branch only).
 *
 * - Own `pg.Pool` (max 2): it is never passed to `observePoolQueries`, so the
 *   APM observer does not see its own writes; in OTel+APM mode writes run under
 *   `suppressTracing` so `PgInstrumentation` does not trace them either.
 * - Schema is created on first write (`CREATE TABLE IF NOT EXISTS`), no
 *   migrations and no partitions in the PoC.
 * - Guard L1 (§8.4): refuses a database that holds core tables
 *   (`mikro_orm_migrations`, `tenants`, `users`).
 * - Batch multi-row `INSERT … ON CONFLICT DO NOTHING`; a retried batch after a
 *   partial success is idempotent on `(bucket_ts, instance_id, series_id)` and
 *   `sample_id`.
 */
import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmBatch, BucketRow, SampleRow } from './apm-collector'
import type { ApmSink } from './apm-flusher'

export const APM_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS apm_buckets_1m (
    bucket_ts timestamptz NOT NULL,
    instance_id text NOT NULL,
    series_id bigint NOT NULL,
    signal_type text NOT NULL,
    metric_name text NOT NULL,
    target_key text NOT NULL,
    variant text NOT NULL,
    count bigint NOT NULL,
    sum double precision NOT NULL,
    min double precision,
    max double precision,
    buckets int4[],
    partial boolean NOT NULL DEFAULT false,
    inserted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (bucket_ts, instance_id, series_id)
  )`,
  `CREATE TABLE IF NOT EXISTS apm_slow_samples (
    sample_id uuid PRIMARY KEY,
    occurred_at timestamptz NOT NULL,
    instance_id text NOT NULL,
    kind text NOT NULL,
    target_key text NOT NULL,
    duration_ms double precision NOT NULL,
    status integer,
    db_union_ms double precision,
    query_count integer,
    trace_id text,
    inserted_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS apm_slow_samples_occurred_at_idx ON apm_slow_samples (occurred_at)`,
]

const GUARD_SQL = `SELECT current_database() AS database,
  (to_regclass('public.mikro_orm_migrations') IS NOT NULL
    OR to_regclass('public.tenants') IS NOT NULL
    OR to_regclass('public.users') IS NOT NULL) AS has_core_tables`

const BUCKET_COLUMNS = ['bucket_ts', 'instance_id', 'series_id', 'signal_type', 'metric_name', 'target_key', 'variant', 'count', 'sum', 'min', 'max', 'buckets', 'partial'] as const
const SAMPLE_COLUMNS = ['sample_id', 'occurred_at', 'instance_id', 'kind', 'target_key', 'duration_ms', 'status', 'db_union_ms', 'query_count', 'trace_id'] as const
const MAX_ROWS_PER_STATEMENT = 500

export class ApmGuardError extends Error {}

type PoolConfig = Record<string, string | number | boolean>
type PoolClient = {
  query<Row = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: Row[] }>
  release(error?: Error): void
}
type Pool = {
  connect(): Promise<PoolClient>
  on(event: 'error', listener: (error: Error) => void): unknown
  end(): Promise<void>
}
type PgModule = { default: { Pool: new (config: PoolConfig) => Pool } }

type SqlValue = string | number | boolean | Date | number[] | null

export function buildInsert(
  table: string,
  columns: readonly string[],
  rows: SqlValue[][],
  conflictTarget: string,
): { text: string; values: SqlValue[] } {
  const values: SqlValue[] = []
  const tuples = rows.map((row) => {
    const placeholders = row.map((value) => {
      values.push(value)
      return `$${values.length}`
    })
    return `(${placeholders.join(', ')})`
  })
  return {
    text: `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')} ON CONFLICT (${conflictTarget}) DO NOTHING`,
    values,
  }
}

function bucketValues(row: BucketRow, instanceId: string): SqlValue[] {
  return [
    new Date(row.bucketTs), instanceId, row.seriesId, row.signalType, row.metricName, row.targetKey, row.variant,
    row.count, row.sum, row.min, row.max, row.buckets, row.partial,
  ]
}

function sampleValues(row: SampleRow, instanceId: string): SqlValue[] {
  return [
    row.sampleId, new Date(row.occurredAt), instanceId, row.kind, row.targetKey, row.durationMs, row.status,
    row.dbUnionMs, row.queryCount, row.traceId,
  ]
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size))
  return chunks
}

type Untraced = <T>(fn: () => Promise<T>) => Promise<T>

async function resolveUntracedRunner(): Promise<Untraced> {
  if (!isTelemetryBackendEnabled()) return (fn) => fn()
  try {
    const [{ context }, { suppressTracing }] = await Promise.all([
      import('@opentelemetry/api'),
      import('@opentelemetry/core'),
    ])
    return (fn) => context.with(suppressTracing(context.active()), fn)
  } catch {
    return (fn) => fn()
  }
}

export type PgApmSinkOptions = {
  connectionString: string
  instanceId: string
  ioTimeoutMs: number
  poolMax: number
  onPoolError?: (error: Error) => void
  createPool?: (config: PoolConfig) => Pool | Promise<Pool>
}

export function createPgApmSink(options: PgApmSinkOptions): ApmSink & { guardFailed(): boolean } {
  let poolPromise: Promise<Pool> | null = null
  let schemaReady = false
  let guardFailure: ApmGuardError | null = null
  let untracedPromise: Promise<Untraced> | null = null

  const getPool = (): Promise<Pool> => {
    poolPromise ??= (async () => {
      const config: PoolConfig = {
        connectionString: options.connectionString,
        max: options.poolMax,
        connectionTimeoutMillis: options.ioTimeoutMs,
        idleTimeoutMillis: 30_000,
        statement_timeout: options.ioTimeoutMs,
        query_timeout: options.ioTimeoutMs,
        application_name: 'open-mercato-apm',
        allowExitOnIdle: true,
      }
      const pool = options.createPool
        ? await options.createPool(config)
        : new ((await import('pg')) as PgModule).default.Pool(config)
      pool.on('error', (error) => options.onPoolError?.(error))
      return pool
    })()
    return poolPromise
  }

  const ensureSchema = async (client: PoolClient) => {
    if (schemaReady) return
    const guard = await client.query<{ database: string; has_core_tables: boolean }>(GUARD_SQL)
    if (guard.rows[0]?.has_core_tables) {
      guardFailure = new ApmGuardError(
        `[internal] OM_APM_DATABASE_URL points at a database with Open Mercato core tables (${guard.rows[0].database}); APM writes refused (guard L1)`,
      )
      throw guardFailure
    }
    for (const statement of APM_SCHEMA_SQL) await client.query(statement)
    schemaReady = true
  }

  const write = async (batch: ApmBatch): Promise<void> => {
    if (guardFailure) throw guardFailure
    if (batch.buckets.length === 0 && batch.samples.length === 0) return
    untracedPromise ??= resolveUntracedRunner()
    const untraced = await untracedPromise
    await untraced(async () => {
      const pool = await getPool()
      const client = await pool.connect()
      let broken: Error | undefined
      try {
        await ensureSchema(client)
        for (const rows of chunk(batch.buckets, MAX_ROWS_PER_STATEMENT)) {
          const insert = buildInsert('apm_buckets_1m', BUCKET_COLUMNS, rows.map((row) => bucketValues(row, options.instanceId)), 'bucket_ts, instance_id, series_id')
          await client.query(insert.text, insert.values)
        }
        for (const rows of chunk(batch.samples, MAX_ROWS_PER_STATEMENT)) {
          const insert = buildInsert('apm_slow_samples', SAMPLE_COLUMNS, rows.map((row) => sampleValues(row, options.instanceId)), 'sample_id')
          await client.query(insert.text, insert.values)
        }
      } catch (error) {
        broken = error instanceof Error ? error : new Error(String(error))
        throw error
      } finally {
        client.release(broken)
      }
    })
  }

  const close = async () => {
    if (!poolPromise) return
    const pool = await poolPromise.catch(() => null)
    poolPromise = null
    await pool?.end().catch(() => undefined)
  }

  return { write, close, guardFailed: () => guardFailure !== null }
}
