import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test } from '@playwright/test'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { createTillioLock, tillioOperatorLockKey, tillioPullLockKey } from '../lib/locking'
import { detachOperator } from '../lib/operators'
import { TILLIO_OPERATORS_INTEGRATION_ID, type TillioCredentialsService } from '../lib/operators-store'

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(appDir, '.env') })
}

type PgClient = InstanceType<typeof Client>
type Latch = { promise: Promise<void>; release: () => void }
type LockRows = { granted: number; waiting: number }

const OBSERVATION_TIMEOUT_MS = 10_000
const CONNECTION_TIMEOUT_MS = 2_000

function databaseUrl(): string {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('[internal] DATABASE_URL is required for TC-PHONE-006')
  return connectionString
}

function createOrm(poolMax: number) {
  return MikroORM.init({
    clientUrl: databaseUrl(),
    discovery: { warnWhenNoEntities: false },
    pool: { min: 0, max: poolMax },
    driverOptions: {
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      statement_timeout: OBSERVATION_TIMEOUT_MS,
    },
  })
}

function createLatch(): Latch {
  let release: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function observeFirstCommit(em: EntityManager): () => boolean {
  let committed = false
  em.getEventManager().registerSubscriber({
    afterTransactionCommit() { committed = true },
  })
  return () => committed
}

function scopedKey(): string {
  return tillioPullLockKey({ tenantId: randomUUID(), organizationId: randomUUID() })
}

async function readLockRows(client: PgClient, key: string): Promise<LockRows> {
  const result = await client.query<LockRows>(
    `select count(*) filter (where granted)::int as granted,
            count(*) filter (where not granted)::int as waiting
       from pg_locks
      where locktype = 'advisory'
        and objsubid = 1
        and database = (select oid from pg_database where datname = current_database())
        and ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
    [key],
  )
  return result.rows[0]
}

async function expectLockRows(client: PgClient, key: string, expected: LockRows, message: string): Promise<void> {
  await expect.poll(() => readLockRows(client, key), { message, timeout: OBSERVATION_TIMEOUT_MS }).toEqual(expected)
}

/**
 * TC-PHONE-006 — the Tillio scope lock excludes a second contender until the holder's
 * transaction ends.
 *
 * The tests use a private pool and random keys. A separate connection observes which
 * transactions hold the key and verifies that contenders do not queue in PostgreSQL.
 */
test.describe('TC-PHONE-006: Tillio advisory lock', () => {
  let orm: Awaited<ReturnType<typeof createOrm>>
  let observer: PgClient

  test.slow()

  test.beforeEach(async () => {
    orm = await createOrm(4)
    observer = new Client({
      connectionString: databaseUrl(),
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      statement_timeout: OBSERVATION_TIMEOUT_MS,
    })
    await observer.connect()
  })

  test.afterEach(async () => {
    await Promise.all([observer?.end(), orm?.close(true)])
  })

  test('a new contender waits while another session holds the same scope', async () => {
    const key = scopedKey()
    const em = orm.em.fork({ freshEventManager: true })
    const attempted = observeFirstCommit(em)
    let entered = false
    let contender: Promise<string> | undefined

    await observer.query('begin')
    try {
      await observer.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
      contender = createTillioLock(em, key)(async () => {
        entered = true
        return 'new'
      })
      await expect.poll(attempted, { timeout: OBSERVATION_TIMEOUT_MS }).toBe(true)
      expect(entered).toBe(false)
      expect(await readLockRows(observer, key)).toEqual({ granted: 1, waiting: 0 })

      await observer.query('commit')
      await expect(contender).resolves.toBe('new')
      await expectLockRows(observer, key, { granted: 0, waiting: 0 }, 'both transactions released the key')
    } finally {
      await observer.query('rollback')
      await Promise.allSettled([contender])
    }
  })

  test('a rollback releases the key to the waiting contender and to a later retry', async () => {
    const em = orm.em
    const key = scopedKey()
    const order: string[] = []
    const failure = new Error('[internal] TC-PHONE-006 deliberate rollback')
    const aEntered = createLatch()
    const aRelease = createLatch()
    let runA: Promise<string> | null = null
    let runB: Promise<string> | null = null

    try {
      runA = createTillioLock(em.fork(), key)(async () => {
        order.push('A:start')
        aEntered.release()
        await aRelease.promise
        order.push('A:throw')
        throw failure
      })
      const settledA = runA.catch((error: unknown) => error)
      await aEntered.promise
      expect(await readLockRows(observer, key), 'A holds the key before it fails').toEqual({ granted: 1, waiting: 0 })

      const contenderEm = em.fork({ freshEventManager: true })
      const attempted = observeFirstCommit(contenderEm)
      runB = createTillioLock(contenderEm, key)(async () => {
        order.push('B:start')
        return 'B'
      })
      await expect.poll(attempted, { timeout: OBSERVATION_TIMEOUT_MS }).toBe(true)
      expect(order).toEqual(['A:start'])

      aRelease.release()
      expect(await settledA, 'the critical-section failure propagates').toBe(failure)
      await expect(runB).resolves.toBe('B')
      expect(order).toEqual(['A:start', 'A:throw', 'B:start'])

      const retry = await createTillioLock(em.fork(), key)(async () => readLockRows(observer, key))
      expect(retry, 'a retry reacquires the key on its own').toEqual({ granted: 1, waiting: 0 })
      await expectLockRows(observer, key, { granted: 0, waiting: 0 }, 'the retry released the key')
    } finally {
      aEntered.release()
      aRelease.release()
      await Promise.allSettled([runA, runB].filter((run): run is Promise<string> => run !== null))
    }
  })

  test('shares exclusion with legacy hashtext replicas during a rolling deploy', async () => {
    const key = scopedKey()
    const em = orm.em.fork({ freshEventManager: true })
    const attempted = observeFirstCommit(em)
    const entered = createLatch()
    const release = createLatch()
    let contenderEntered = false
    let contender: Promise<void> | undefined

    await observer.query('begin')
    try {
      await observer.query('select pg_advisory_xact_lock(hashtext($1::text))', [key])
      contender = createTillioLock(em, key)(async () => {
        contenderEntered = true
        entered.release()
        await release.promise
      })
      await expect.poll(() => attempted() || contenderEntered, { timeout: OBSERVATION_TIMEOUT_MS }).toBe(true)
      expect(contenderEntered).toBe(false)
      await expectLockRows(observer, key, { granted: 0, waiting: 0 }, 'legacy-key retries release the shared key')

      await observer.query('commit')
      await entered.promise
      const legacy = await observer.query<{ locked: boolean }>(
        'select pg_try_advisory_xact_lock(hashtext($1::text)) as locked',
        [key],
      )
      expect(legacy.rows[0].locked).toBe(false)
    } finally {
      release.release()
      await observer.query('rollback')
      await Promise.allSettled([contender])
    }
  })

  test('an unrelated scope proceeds while a holder and contender share another key', async () => {
    const em = orm.em
    const heldKey = scopedKey()
    const otherKey = scopedKey()
    const aEntered = createLatch()
    const aRelease = createLatch()
    let aFinished = false
    let contenderEntered = false
    let runA: Promise<string> | null = null
    let contender: Promise<string> | undefined

    try {
      runA = createTillioLock(em.fork(), heldKey)(async () => {
        aEntered.release()
        await aRelease.promise
        aFinished = true
        return 'A'
      })
      await aEntered.promise
      expect(await readLockRows(observer, heldKey), 'A holds its own scope').toEqual({ granted: 1, waiting: 0 })

      const contenderEm = em.fork({ freshEventManager: true })
      const attempted = observeFirstCommit(contenderEm)
      contender = createTillioLock(contenderEm, heldKey)(async () => {
        contenderEntered = true
        return 'contender'
      })
      await expect.poll(attempted, { timeout: OBSERVATION_TIMEOUT_MS }).toBe(true)
      expect(await readLockRows(observer, heldKey), 'the same-key waiter consumes no connection').toEqual({ granted: 1, waiting: 0 })

      const other = await createTillioLock(em.fork(), otherKey)(async () => readLockRows(observer, otherKey))
      expect(other, 'the unrelated scope takes its own key').toEqual({ granted: 1, waiting: 0 })
      expect(aFinished, 'the unrelated scope finished while A still held its key').toBe(false)
      expect(contenderEntered, 'the same-key contender is still waiting').toBe(false)
      expect(await readLockRows(observer, heldKey), 'A still holds its scope untouched').toEqual({ granted: 1, waiting: 0 })

      aRelease.release()
      await expect(runA).resolves.toBe('A')
      await expect(contender).resolves.toBe('contender')
    } finally {
      aEntered.release()
      aRelease.release()
      await Promise.allSettled([runA, contender])
    }
  })

  test('competing detaches leave a connection for credential writes and unrelated work', async () => {
    const smallOrm = await createOrm(2)
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const key = tillioOperatorLockKey(scope)
    const table = `tillio_qa_${randomUUID().replaceAll('-', '')}`
    const operatorId = 'ringostat-fixture'
    const initial = {
      operators: [{
        id: operatorId,
        plugin: 'Ringostat',
        token: 'fixture-token',
        config: {},
        tenantDomain: 'fixture.example',
        envFingerprint: 'fixture-fingerprint',
      }],
      defaultOperatorId: operatorId,
    }
    const storeEm = smallOrm.em.fork({ disableContextResolution: true, useContext: false })
    const credentialsService: TillioCredentialsService = {
      getRaw: async (id) => {
        const result = await storeEm.execute<Array<{ value: Record<string, unknown> }>>(
          `select value from "${table}" where id = ?`, [id],
        )
        return result[0]?.value ?? null
      },
      save: async (id, value) => {
        await storeEm.execute(`update "${table}" set value = ?::jsonb where id = ?`, [JSON.stringify(value), id])
      },
    }
    const holderEntered = createLatch()
    const persist = createLatch()
    const detach = () => detachOperator({ credentialsService, scope }, operatorId, { force: true })
    const outstanding: Promise<unknown>[] = []
    let canPersist = false
    const detachIfReady = async () => canPersist ? detach() : undefined

    try {
      await observer.query(`create table "${table}" (id text primary key, value jsonb not null)`)
      await observer.query(`insert into "${table}" (id, value) values ($1, $2)`, [
        TILLIO_OPERATORS_INTEGRATION_ID,
        JSON.stringify(initial),
      ])
      const holder = createTillioLock(smallOrm.em.fork(), key)(async () => {
        holderEntered.release()
        await persist.promise
        return detachIfReady()
      })
      outstanding.push(holder)
      await holderEntered.promise

      const contenders = [
        createTillioLock(smallOrm.em.fork(), key)(detachIfReady),
        createTillioLock(smallOrm.em.fork(), key)(detachIfReady),
      ]
      outstanding.push(...contenders)

      let unrelated = false
      const query = smallOrm.em.fork({ disableContextResolution: true, useContext: false })
        .execute('select 1 as available')
        .then(() => { unrelated = true })
      outstanding.push(query)
      await expect.poll(() => unrelated, { timeout: 2_000 }).toBe(true)

      canPersist = true
      persist.release()
      await expect(holder).resolves.toEqual({ ok: true, detached: true, revoked: false })
      await expect(Promise.all(contenders)).resolves.toEqual([
        { ok: true, detached: false, revoked: false },
        { ok: true, detached: false, revoked: false },
      ])
      await expect(credentialsService.getRaw(TILLIO_OPERATORS_INTEGRATION_ID, scope))
        .resolves.toEqual({ operators: [], defaultOperatorId: null })
      await expectLockRows(observer, key, { granted: 0, waiting: 0 }, 'all detach attempts released the lock')
    } finally {
      persist.release()
      await Promise.allSettled(outstanding)
      await smallOrm.close(true)
      await observer.query(`drop table if exists "${table}"`)
    }
  })

})

test.describe('TC-PHONE-006: Tillio lock pool budget', () => {
  for (const poolMax of [2, 4]) {
    test(`completes operator and pull work with a pool of ${poolMax}`, async () => {
      const orm = await createOrm(poolMax)
      try {
        const requests = Array.from({ length: poolMax + 1 }, (_, index) => {
          const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
          const key = index % 2 === 0 ? tillioOperatorLockKey(scope) : tillioPullLockKey(scope)
          const serviceEm = orm.em.fork()
          return createTillioLock(orm.em.fork(), key)(async () => {
            const [row] = await serviceEm.execute<Array<{ holds_lock: boolean }>>(
              `select exists (select 1 from pg_locks where locktype = 'advisory'
                and pid = pg_backend_pid()) as holds_lock`,
            )
            return row.holds_lock
          })
        })

        const results = await Promise.allSettled(requests)
        expect(results).toEqual(
          Array.from({ length: poolMax + 1 }, () => ({ status: 'fulfilled', value: false })),
        )
      } finally {
        await orm.close(true)
      }
    })
  }
})
