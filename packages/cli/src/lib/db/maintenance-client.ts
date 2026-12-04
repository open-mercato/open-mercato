import { AsyncLocalStorage } from 'node:async_hooks'
import { Client, Pool } from 'pg'
import { configureDatabasePool, isDatabaseRuntimeEnabled, resolveDatabaseConnectionUrl, runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { getSslConfig } from '@open-mercato/shared/lib/db/ssl'

export async function createCliMaintenanceClient(connectionString: string | undefined, options?: { pinned?: boolean }) {
  if (!isDatabaseRuntimeEnabled()) {
    const client = new Client({ connectionString, ssl: getSslConfig(), ...getPgSessionConfig(), ...(options?.pinned ? { keepAlive: true } : {}) })
    if (options?.pinned) client.on('error', () => undefined)
    return client
  }
  if (!connectionString) throw new Error('[internal] Database maintenance requires a configured connection')
  const pool = new Pool({ connectionString: resolveDatabaseConnectionUrl('maintenance', connectionString), ssl: getSslConfig(), ...getPgSessionConfig(), max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 30_000, ...(options?.pinned ? { keepAlive: true } : {}) })
  const lifecycle = await (async () => {
    try { return configureDatabasePool(pool, { id: 'cli.maintenance', purpose: 'maintenance', tables: [] }) } catch (error) { await pool.end(); throw error }
  })()
  const invoke = <Result>(callback: () => Promise<Result>) => runWithFreshDatabaseExecutionContext({ kind: 'maintenance', tenantId: null, source: 'cli', operation: 'database-maintenance' }, callback)
  const end = async () => { try { await pool.end() } finally { lifecycle.dispose() } }
  if (options?.pinned) {
    const connection = Promise.withResolvers<Pool['query']>()
    const closed = Promise.withResolvers<void>()
    let lease: Promise<void> | undefined
    return {
      connect: async () => {
        lease ??= invoke(async () => {
          await lifecycle.ready()
          const client = await pool.connect()
          const runInOwnerScope = AsyncLocalStorage.snapshot()
          try {
            client.on('error', () => undefined)
            connection.resolve(((...args: unknown[]) => runInOwnerScope(() => Reflect.apply(client.query, client, args))) as Pool['query'])
            await closed.promise
          } finally {
            client.release(true)
          }
        }).catch(connection.reject)
        await connection.promise
      },
      query: (async (...args: unknown[]) => Reflect.apply(await connection.promise, undefined, args)) as Pool['query'],
      end: async () => {
        closed.resolve()
        try { await lease } finally { await end() }
      },
    }
  }
  return {
    connect: () => invoke(() => lifecycle.ready()),
    query: ((...arguments_: unknown[]) => invoke(async () => {
      await lifecycle.ready()
      return Reflect.apply(pool.query, pool, arguments_)
    })) as Pool['query'],
    end,
  }
}
