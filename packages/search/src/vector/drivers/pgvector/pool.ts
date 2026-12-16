import { Pool } from 'pg'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { instrumentDatabasePool } from '@open-mercato/shared/lib/db/pool-instrumentation'
import { resolveDatabaseConnectionUrl } from '@open-mercato/shared/lib/db/runtime'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { searchWarn } from '../../../lib/debug'
import type { PgPool } from './index'

export const DEFAULT_PGVECTOR_POOL_MAX = 4
export const DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS = 5_000
export const DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS = 30_000

export type PgVectorPoolConfig = {
  max: number
  connectionTimeoutMillis: number
  idleTimeoutMillis: number
}

export function resolvePgVectorPoolConfig(env: NodeJS.ProcessEnv = process.env): PgVectorPoolConfig {
  return {
    max: parseNumberWithDefault(env.OM_SEARCH_VECTOR_DB_POOL_MAX, DEFAULT_PGVECTOR_POOL_MAX, { min: 1, integer: true }),
    connectionTimeoutMillis: parseNumberWithDefault(
      env.OM_SEARCH_VECTOR_DB_POOL_CONNECT_TIMEOUT_MS,
      DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS,
      { min: 1, integer: true },
    ),
    idleTimeoutMillis: parseNumberWithDefault(
      env.OM_SEARCH_VECTOR_DB_POOL_IDLE_TIMEOUT_MS,
      DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS,
      { min: 1, integer: true },
    ),
  }
}

type ErrorEventEmitter = {
  on?: (event: string, listener: (arg: unknown) => void) => unknown
}

export function createPgVectorPool(connectionString: string, env: NodeJS.ProcessEnv = process.env): PgPool {
  const { max, connectionTimeoutMillis, idleTimeoutMillis } = resolvePgVectorPoolConfig(env)
  const pool = new Pool({
    connectionString: resolveDatabaseConnectionUrl('runtime', connectionString),
    ...getPgSessionConfig(env),
    max,
    connectionTimeoutMillis,
    idleTimeoutMillis,
  })
  const emitter = pool as unknown as ErrorEventEmitter
  if (typeof emitter.on === 'function') {
    emitter.on('error', (err: unknown) => {
      searchWarn('vector.pgvector', 'Idle pgvector pool client error (connection reaped/terminated)', { err })
    })
    emitter.on('connect', (client: unknown) => {
      const clientEmitter = client as ErrorEventEmitter | undefined
      if (typeof clientEmitter?.on === 'function') {
        clientEmitter.on('error', (err: unknown) => {
          searchWarn('vector.pgvector', 'pgvector client error (connection reaped/terminated)', { err })
        })
      }
    })
  }
  instrumentDatabasePool(pool, 'search.pgvector')
  return pool as unknown as PgPool
}
