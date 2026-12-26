/**
 * Read-replica routing against a real PostgreSQL. The "replica" is the same
 * database reached through a second pool whose sessions are forced read-only
 * (`default_transaction_read_only=on`, exactly what production replica pools
 * get), so a write that leaked onto it would fail with SQLSTATE 25006.
 *
 * Gated on OM_READ_REPLICA_PG_URL (a throwaway database — the suite creates and
 * drops its own table). Example:
 *   docker run --rm -d -p 54329:5432 -e POSTGRES_PASSWORD=t postgres:16
 *   OM_READ_REPLICA_PG_URL=postgres://postgres:t@localhost:54329/postgres yarn jest replica-routing.pg
 */
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { EntitySchema, MikroORM } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { buildDriverOptions, resolvePoolConfig } from '../mikro'
import { hasRoutedReadsInScope, runReadWithFallback, withReadReplica } from '../read-routing'
import { createReplicaAwareDriver, ReplicaPostgreSqlConnection, type ReplicaAwarePostgreSqlDriver } from '../replica-driver'

const PG_URL = process.env.OM_READ_REPLICA_PG_URL
const maybe = PG_URL ? describe : describe.skip

const TABLE = 'om_read_replica_probe_rows'

type ProbeRow = { id: string; label: string }

const ProbeRowSchema = new EntitySchema<ProbeRow>({
  name: 'ReadReplicaProbeRow',
  tableName: TABLE,
  properties: {
    id: { type: 'uuid', primary: true },
    label: { type: 'string' },
  },
})

type TestOrm = MikroORM<ReplicaAwarePostgreSqlDriver, EntityManager<ReplicaAwarePostgreSqlDriver>>

function withHost(url: string, host: string, port?: string): string {
  const parsed = new URL(url)
  parsed.hostname = host
  if (port) parsed.port = port
  return parsed.toString()
}

async function startOrm(replicaUrl: string, moduleReplica?: { module: string; url: string }): Promise<TestOrm> {
  const poolConfig = resolvePoolConfig({ NODE_ENV: 'test', DB_POOL_ACQUIRE_TIMEOUT: '1500' } as NodeJS.ProcessEnv)
  const replicaEntries = [
    { name: 'replica:0', url: replicaUrl, module: undefined as string | undefined },
    ...(moduleReplica ? [{ name: `replica:${moduleReplica.module}:0`, url: moduleReplica.url, module: moduleReplica.module }] : []),
  ]
  return MikroORM.init({
    driver: createReplicaAwareDriver({
      sources: new Set(['api']),
      failureCooldownMs: 60_000,
      replicaModules: replicaEntries.map((entry) => entry.module),
    }),
    clientUrl: PG_URL,
    entities: [ProbeRowSchema],
    debug: false,
    preferReadReplicas: true,
    replicas: replicaEntries.map((entry) => ({
      name: entry.name,
      clientUrl: entry.url,
      driverOptions: { ...buildDriverOptions('replica', poolConfig, entry.url), max: 2, min: 0 },
    })),
    driverOptions: buildDriverOptions('primary', poolConfig),
  }) as unknown as Promise<TestOrm>
}

function api<T>(callback: () => Promise<T>): Promise<T> {
  return withReadReplica(callback, { source: 'api' })
}

async function sessionIsReadOnly(em: EntityManager<ReplicaAwarePostgreSqlDriver>): Promise<boolean> {
  return runReadWithFallback(async () => {
    const result = await sql<{ ro: string }>`select current_setting('transaction_read_only') as ro`.execute(em.getKysely({ type: 'read' }))
    return result.rows[0]?.ro === 'on'
  })
}

maybe('read replicas against PostgreSQL', () => {
  jest.setTimeout(60_000)
  let orm: TestOrm
  let replica: ReplicaPostgreSqlConnection
  let replicaExecute: jest.SpyInstance

  beforeAll(async () => {
    const replicaUrl = withHost(PG_URL!, new URL(PG_URL!).hostname === 'localhost' ? '127.0.0.1' : new URL(PG_URL!).hostname)
    orm = await startOrm(replicaUrl)
    await orm.em.getConnection('write').execute(`drop table if exists ${TABLE}`)
    await orm.em.getConnection('write').execute(`create table ${TABLE} (id uuid primary key, label text not null)`)
    replica = orm.driver.readReplicas()[0]
    replicaExecute = jest.spyOn(replica, 'execute')
  })

  afterAll(async () => {
    if (!orm) return
    await orm.em.getConnection('write').execute(`drop table if exists ${TABLE}`)
    await orm.close(true)
  })

  beforeEach(() => {
    replicaExecute.mockClear()
  })

  test('the replica pool is genuinely read-only and the primary is not', async () => {
    const em = orm.em.fork()
    expect(await sessionIsReadOnly(em)).toBe(false)
    expect(await api(() => sessionIsReadOnly(orm.em.fork()))).toBe(true)
  })

  test('reads outside a withReadReplica scope stay on the primary', async () => {
    await orm.em.fork().find(ProbeRowSchema, {})
    expect(replicaExecute).not.toHaveBeenCalled()
  })

  test('an ORM read inside an api scope is served by the replica', async () => {
    const id = randomUUID()
    await orm.em.fork().insert(ProbeRowSchema, { id, label: 'seeded' })
    const rows = await api(async () => {
      const found = await orm.em.fork().find(ProbeRowSchema, { id })
      expect(hasRoutedReadsInScope()).toBe(true)
      return found
    })
    expect(rows.map((row) => row.label)).toEqual(['seeded'])
    expect(replicaExecute).toHaveBeenCalled()
  })

  test('create-then-read in one scope succeeds: the write pins the scope to the primary', async () => {
    const id = randomUUID()
    const label = await api(async () => {
      const em = orm.em.fork()
      em.create(ProbeRowSchema, { id, label: 'created' })
      await em.flush()
      replicaExecute.mockClear()
      const found = await orm.em.fork().findOneOrFail(ProbeRowSchema, { id })
      expect(await sessionIsReadOnly(orm.em.fork())).toBe(false)
      return found.label
    })
    expect(label).toBe('created')
    expect(replicaExecute).not.toHaveBeenCalled()
  })

  test('a native insert pins the scope to the primary', async () => {
    const id = randomUUID()
    await api(async () => {
      await orm.em.fork().insert(ProbeRowSchema, { id, label: 'native' })
      replicaExecute.mockClear()
      await orm.em.fork().findOneOrFail(ProbeRowSchema, { id })
    })
    expect(replicaExecute).not.toHaveBeenCalled()
  })

  test('a write that reaches the replica is rejected there and re-run on the primary', async () => {
    const id = randomUUID()
    await api(async () => {
      const connection = orm.driver.getConnection('read')
      expect(connection).toBe(replica)
      await connection.execute(`insert into ${TABLE} (id, label) values ('${id}', 'leaked')`, [], 'run')
      expect(orm.driver.getConnection('read')).not.toBe(replica)
    })
    const stored = await orm.em.fork().findOneOrFail(ProbeRowSchema, { id })
    expect(stored.label).toBe('leaked')
    expect(replica.health.status).toBe('healthy')
  })

  test('an unreachable replica does not fail boot and its reads fall back to the primary', async () => {
    const unreachable = withHost(PG_URL!, '127.0.0.1', '1')
    const degraded = await startOrm(unreachable)
    try {
      const [down] = degraded.driver.readReplicas()
      const id = randomUUID()
      await degraded.em.fork().insert(ProbeRowSchema, { id, label: 'fallback' })
      const rows = await api(() => degraded.em.fork().find(ProbeRowSchema, { id }))
      expect(rows.map((row) => row.label)).toEqual(['fallback'])
      expect(down.health.status).toBe('cooling')
      const again = await api(async () => {
        expect(degraded.driver.getConnection('read')).toBe(degraded.driver.getConnection('write'))
        return degraded.em.fork().find(ProbeRowSchema, { id })
      })
      expect(again).toHaveLength(1)
      expect(await api(() => sessionIsReadOnly(degraded.em.fork()))).toBe(false)
    } finally {
      await degraded.close(true)
    }
  })

  test('a module with its own replica reads from it; other modules use the shared replica', async () => {
    const sharedUrl = withHost(PG_URL!, new URL(PG_URL!).hostname === 'localhost' ? '127.0.0.1' : new URL(PG_URL!).hostname)
    const moduleOrm = await startOrm(sharedUrl, { module: 'reports', url: PG_URL! })
    try {
      const [shared, reports] = moduleOrm.driver.readReplicas()
      const sharedExecute = jest.spyOn(shared, 'execute')
      const reportsExecute = jest.spyOn(reports, 'execute')
      const id = randomUUID()
      await moduleOrm.em.fork().insert(ProbeRowSchema, { id, label: 'module' })
      await withReadReplica(() => moduleOrm.em.fork().find(ProbeRowSchema, { id }), { source: 'api', module: 'reports' })
      expect(reportsExecute).toHaveBeenCalled()
      expect(sharedExecute).not.toHaveBeenCalled()
      reportsExecute.mockClear()
      await withReadReplica(() => moduleOrm.em.fork().find(ProbeRowSchema, { id }), { source: 'api', module: 'catalog' })
      expect(sharedExecute).toHaveBeenCalled()
      expect(reportsExecute).not.toHaveBeenCalled()
      expect(await withReadReplica(() => sessionIsReadOnly(moduleOrm.em.fork()), { source: 'api', module: 'reports' })).toBe(true)
    } finally {
      await moduleOrm.close(true)
    }
  })

  test('recycle drains an unqueried replica pool after failed readiness so strict pool disposal succeeds on recovery', async () => {
    const parsed = new URL(PG_URL!)
    const upstreamHost = parsed.hostname || '127.0.0.1'
    const upstreamPort = Number(parsed.port || '5432')
    let allowReplica = false
    const sockets = new Set<net.Socket>()
    const proxy = net.createServer((clientSocket) => {
      sockets.add(clientSocket)
      clientSocket.on('close', () => sockets.delete(clientSocket))
      if (!allowReplica) {
        clientSocket.destroy()
        return
      }
      const upstream = net.createConnection({ host: upstreamHost, port: upstreamPort })
      sockets.add(upstream)
      upstream.on('close', () => sockets.delete(upstream))
      clientSocket.on('error', () => upstream.destroy())
      upstream.on('error', () => clientSocket.destroy())
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(0, '127.0.0.1', () => {
        proxy.off('error', reject)
        resolve()
      })
    })
    const address = proxy.address()
    if (!address || typeof address !== 'object') throw new Error('Expected TCP proxy address')

    const replicaUrl = withHost(PG_URL!, '127.0.0.1', String(address.port))
    const poolConfig = resolvePoolConfig({ NODE_ENV: 'test', DB_POOL_ACQUIRE_TIMEOUT: '1500' } as NodeJS.ProcessEnv)
    const pools: Array<{ ended?: boolean; connect(): Promise<{ release(): void }> }> = []
    let disposedCount = 0
    let currentLifecycle: { ready(): Promise<void>; dispose(): void } | undefined

    const recoveryOrm = await MikroORM.init({
      driver: createReplicaAwareDriver({
        sources: new Set(['api']),
        failureCooldownMs: 60_000,
      }),
      clientUrl: PG_URL,
      entities: [ProbeRowSchema],
      debug: false,
      preferReadReplicas: true,
      replicas: [{
        name: 'replica:0',
        clientUrl: replicaUrl,
        driverOptions: {
          ...buildDriverOptions('replica', poolConfig, replicaUrl),
          max: 2,
          min: 0,
          onPoolCreated: (pool: { ended?: boolean; connect(): Promise<{ release(): void }> }) => {
            currentLifecycle?.dispose()
            pools.push(pool)
            currentLifecycle = {
              ready: async () => {
                const client = await pool.connect()
                client.release()
              },
              dispose: () => {
                if (pool.ended !== true) {
                  throw new Error('Pool must drain and close before disposal')
                }
                disposedCount += 1
              },
            }
          },
        },
      }],
      driverOptions: buildDriverOptions('primary', poolConfig),
    }) as unknown as TestOrm

    try {
      const [down] = recoveryOrm.driver.readReplicas()
      // Materialize pool via getClient() (matching verifyReplicaReadiness) before any Kysely query runs.
      down.getClient()
      expect(pools).toHaveLength(1)
      await expect(currentLifecycle!.ready()).rejects.toThrow()
      down.health.reportFailure('connection', new Error('connect ECONNRESET'))
      down.health.requireVerification(async () => {
        await down.recycle()
        await currentLifecycle!.ready()
      })
      expect(down.health.status).toBe('cooling')
      expect(await api(() => sessionIsReadOnly(recoveryOrm.em.fork()))).toBe(false)

      allowReplica = true
      await down.health.probe()
      expect(down.health.status).toBe('healthy')
      expect(pools).toHaveLength(2)
      expect(pools[0].ended).toBe(true)
      expect(disposedCount).toBe(1)
      expect(await api(() => sessionIsReadOnly(recoveryOrm.em.fork()))).toBe(true)
    } finally {
      await recoveryOrm.close(true)
      currentLifecycle?.dispose()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })
})
