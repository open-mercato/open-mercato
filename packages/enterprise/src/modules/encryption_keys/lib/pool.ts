import { Pool } from 'pg'
import { instrumentDatabasePool } from '@open-mercato/shared/lib/db/pool-instrumentation'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  probeOptionalKmsDatabaseBinding,
  registerKmsDatabaseBindingChecker,
  type KmsDatabaseBindingChecker,
  type KmsDatabaseBindingQueryRow,
} from '@open-mercato/shared/lib/encryption/kms-driver'

export type PgQueryRow = Record<string, unknown>

type PgPoolConfig = {
  connectionString?: string
  max?: number
  idleTimeoutMillis?: number
  connectionTimeoutMillis?: number
  statement_timeout?: number
  application_name?: string
}

type PgPoolClientLike = {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>
  release(err?: Error | boolean): void
  on(event: 'error', listener: (err: unknown) => void): unknown
}

export type PgPoolLike = {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>
  connect(): Promise<PgPoolClientLike>
  end(): Promise<void>
  on(event: 'error', listener: (err: unknown) => void): unknown
  on(event: 'connect', listener: (client: PgPoolClientLike) => void): unknown
}

export const KMS_KEYSTORE_POOL_MAX_ENV = 'OM_KMS_KEYSTORE_POOL_MAX'
export const KMS_KEYSTORE_QUERY_TIMEOUT_ENV = 'OM_KMS_KEYSTORE_QUERY_TIMEOUT_MS'
export const DEFAULT_KMS_KEYSTORE_POOL_MAX = 3
export const MAX_KMS_KEYSTORE_POOL_MAX = 10
export const DEFAULT_KMS_KEYSTORE_QUERY_TIMEOUT_MS = 5_000

const logger = createLogger('enterprise').child({ component: 'encryption_keys.pool' })

function attachKeyStorePoolErrorSinks(pool: PgPoolLike): void {
  pool.on('error', (err: unknown) => {
    logger.warn('Idle KMS key-store pg client error (connection reaped/terminated)', { err })
  })
  pool.on('connect', (client: PgPoolClientLike) => {
    client.on('error', (err: unknown) => {
      logger.warn('KMS key-store pg client error (connection reaped/terminated)', { err })
    })
  })
}

export type KeyStoreSqlClient = {
  query<Row extends PgQueryRow = PgQueryRow>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>
}

export type KeyStoreTransactionClient = KeyStoreSqlClient

export type KeyStorePoolHandle = {
  query<Row extends PgQueryRow = PgQueryRow>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>
  withTransaction<T>(fn: (client: KeyStoreTransactionClient) => Promise<T>): Promise<T>
  close(): Promise<void>
}

function readBoundedPoolMax(env: Record<string, string | undefined>): number {
  const raw = env[KMS_KEYSTORE_POOL_MAX_ENV]
  if (!raw?.trim()) return DEFAULT_KMS_KEYSTORE_POOL_MAX
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_KMS_KEYSTORE_POOL_MAX
  return Math.min(parsed, MAX_KMS_KEYSTORE_POOL_MAX)
}

function readQueryTimeoutMs(env: Record<string, string | undefined>): number {
  const raw = env[KMS_KEYSTORE_QUERY_TIMEOUT_ENV]
  if (!raw?.trim()) return DEFAULT_KMS_KEYSTORE_QUERY_TIMEOUT_MS
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(parsed) && parsed >= 250 ? parsed : DEFAULT_KMS_KEYSTORE_QUERY_TIMEOUT_MS
}

/**
 * Create a narrow, dedicated `pg.Pool` for the Enterprise KMS envelope key store, completely
 * separate from the application's MikroORM pool so encryption calls during an ORM flush never
 * deadlock waiting on a second connection from the application pool.
 */
export function createEnterpriseKeyStorePool(options: {
  connectionString?: string
  pool?: PgPoolLike
  max?: number
  queryTimeoutMs?: number
  env?: Record<string, string | undefined>
} = {}): KeyStorePoolHandle {
  const env = options.env ?? process.env
  const ownsPool = !options.pool
  const max = options.max ?? readBoundedPoolMax(env)
  const queryTimeoutMs = options.queryTimeoutMs ?? readQueryTimeoutMs(env)
  const connectionString = options.connectionString ?? env.DATABASE_URL
  const poolConfig: PgPoolConfig = {
    connectionString,
    max: Math.max(1, Math.min(max, MAX_KMS_KEYSTORE_POOL_MAX)),
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: queryTimeoutMs,
    statement_timeout: queryTimeoutMs,
    application_name: 'open-mercato-enterprise-kms-store',
  }
  const PoolCtor = Pool as unknown as new (config: PgPoolConfig) => PgPoolLike
  const pool: PgPoolLike = options.pool ?? new PoolCtor(poolConfig)
  let disposeInstrumentation: (() => void) | undefined
  if (ownsPool) {
    attachKeyStorePoolErrorSinks(pool)
    disposeInstrumentation = instrumentDatabasePool(pool, 'enterprise.kms')
  }

  return {
    async query<Row extends PgQueryRow = PgQueryRow>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<{ rows: Row[]; rowCount: number | null }> {
      const result = await pool.query(sql, params ? [...params] : undefined)
      return { rows: result.rows as Row[], rowCount: result.rowCount }
    },
    async withTransaction<T>(fn: (client: KeyStoreTransactionClient) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      let releaseError: Error | undefined
      try {
        await client.query('BEGIN')
        const value = await fn({
          async query<Row extends PgQueryRow = PgQueryRow>(
            sql: string,
            params?: readonly unknown[],
          ): Promise<{ rows: Row[]; rowCount: number | null }> {
            const result = await client.query(sql, params ? [...params] : undefined)
            return { rows: result.rows as Row[], rowCount: result.rowCount }
          },
        })
        await client.query('COMMIT')
        return value
      } catch (error) {
        await client.query('ROLLBACK').catch((rollbackError: unknown) => {
          releaseError = rollbackError instanceof Error ? rollbackError : new Error('[internal] ROLLBACK failed')
        })
        throw error
      } finally {
        client.release(releaseError)
      }
    },
    async close(): Promise<void> {
      if (ownsPool) {
        try {
          await pool.end()
        } finally {
          disposeInstrumentation?.()
          disposeInstrumentation = undefined
        }
      }
    },
  }
}

/**
 * Create a provider-neutral database binding checker backed by PostgreSQL using a narrow,
 * bounded connection. Safely returns `{ status: 'absent' }` if `enterprise_kms_bindings`
 * has not been migrated yet.
 */
export function createPostgresKmsBindingChecker(options: {
  connectionString?: string
  pool?: KeyStorePoolHandle
} = {}): KmsDatabaseBindingChecker {
  return async ({ env }) => {
    const conn = options.connectionString ?? env.DATABASE_URL
    if (!options.pool && !conn) {
      return { status: 'absent' }
    }
    const handle = options.pool ?? createEnterpriseKeyStorePool({ connectionString: conn, max: 1, env })
    try {
      return await probeOptionalKmsDatabaseBinding(async (sql, params) => {
        const result = await handle.query<KmsDatabaseBindingQueryRow>(sql, params)
        return result.rows
      })
    } finally {
      if (!options.pool) {
        await handle.close()
      }
    }
  }
}

export function registerEnterprisePostgresBindingChecker(options: {
  connectionString?: string
  pool?: KeyStorePoolHandle
} = {}): void {
  registerKmsDatabaseBindingChecker(createPostgresKmsBindingChecker(options))
}
