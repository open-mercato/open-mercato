import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test } from '@playwright/test'
import { MikroORM } from '@mikro-orm/postgresql'
import { createTillioLock, tillioOperatorLockKey, tillioPullLockKey } from '../lib/locking'
import { detachOperator } from '../lib/operators'
import { TILLIO_OPERATORS_INTEGRATION_ID, type TillioCredentialsService } from '../lib/operators-store'

if (!process.env.DATABASE_URL && !process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: fileURLToPath(new URL('../../../../../../apps/mercato/.env', import.meta.url)) })
}

type PgClient = InstanceType<typeof Client>
type Latch = { promise: Promise<void>; release: () => void }
type LockRows = { granted: number; waiting: number }

const OBSERVATION_TIMEOUT_MS = 10_000

function createLatch(): Latch {
  let release: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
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
        and ((classid::bigint << 32) | objid::bigint) = hashtext($1::text)::bigint`,
    [key],
  )
  return result.rows[0]
}

async function expectLockRows(client: PgClient, key: string, expected: LockRows, message: string): Promise<void> {
  await expect.poll(() => readLockRows(client, key), { message, timeout: OBSERVATION_TIMEOUT_MS }).toEqual(expected)
}

test.describe('TC-PHONE-006: Tillio advisory lock', () => {
  let orm: MikroORM
  let observer: PgClient
  let acquisitions: number

  test.slow()

  test.beforeEach(async () => {
    const connectionString = process.env.DATABASE_URL
    if (!connectionString) throw new Error('[internal] DATABASE_URL is required for TC-PHONE-006')
    acquisitions = 0
    orm = await MikroORM.init({
      clientUrl: connectionString,
      entities: [],
      discovery: { warnWhenNoEntities: false },
      pool: { min: 0, max: 2 },
      onQuery: (sql) => {
        if (sql.includes('advisory_xact_lock')) acquisitions += 1
        return sql
      },
    })
    observer = new Client({ connectionString })
    await observer.connect()
  })

  test.afterEach(async () => {
    try {
      await orm?.close(true)
    } finally {
      await observer?.end()
    }
  })

  test('a second contender for the same scope waits until the holder commits', async () => {
    const key = scopedKey()
    const order: string[] = []
    const aEntered = createLatch()
    const aRelease = createLatch()
    let bEntered = false
    let runA: Promise<string> | null = null
    let runB: Promise<string> | null = null

    try {
      runA = createTillioLock(orm.em.fork(), key)(async () => {
        order.push('A:start')
        aEntered.release()
        await aRelease.promise
        order.push('A:end')
        return 'A'
      })
      await aEntered.promise
      expect(await readLockRows(observer, key), 'A holds the key inside its critical section').toEqual({ granted: 1, waiting: 0 })

      runB = createTillioLock(orm.em.fork(), key)(async () => {
        bEntered = true
        order.push('B:start')
        order.push('B:end')
        return 'B'
      })
      await expect.poll(() => acquisitions).toBeGreaterThan(1)
      expect(await readLockRows(observer, key)).toEqual({ granted: 1, waiting: 0 })
      expect(bEntered, 'B cannot enter while A holds the key').toBe(false)

      aRelease.release()
      await expect(runA).resolves.toBe('A')
      await expect(runB).resolves.toBe('B')
      expect(order).toEqual(['A:start', 'A:end', 'B:start', 'B:end'])
      await expectLockRows(observer, key, { granted: 0, waiting: 0 }, 'both transactions released the key')
    } finally {
      aEntered.release()
      aRelease.release()
      await Promise.allSettled([runA, runB].filter((run): run is Promise<string> => run !== null))
    }
  })

  test('a rollback releases the key to the waiting contender and to a later retry', async () => {
    const key = scopedKey()
    const order: string[] = []
    const failure = new Error('[internal] TC-PHONE-006 deliberate rollback')
    const aEntered = createLatch()
    const aRelease = createLatch()
    let runA: Promise<string> | null = null
    let runB: Promise<string> | null = null

    try {
      runA = createTillioLock(orm.em.fork(), key)(async () => {
        order.push('A:start')
        aEntered.release()
        await aRelease.promise
        order.push('A:throw')
        throw failure
      })
      const settledA = runA.catch((error: unknown) => error)
      await aEntered.promise
      expect(await readLockRows(observer, key), 'A holds the key before it fails').toEqual({ granted: 1, waiting: 0 })

      runB = createTillioLock(orm.em.fork(), key)(async () => {
        order.push('B:start')
        return 'B'
      })
      await expect.poll(() => acquisitions).toBeGreaterThan(1)
      expect(await readLockRows(observer, key)).toEqual({ granted: 1, waiting: 0 })

      aRelease.release()
      expect(await settledA, 'the critical-section failure propagates').toBe(failure)
      await expect(runB).resolves.toBe('B')
      expect(order).toEqual(['A:start', 'A:throw', 'B:start'])

      const retry = await createTillioLock(orm.em.fork(), key)(async () => readLockRows(observer, key))
      expect(retry, 'a retry reacquires the key on its own').toEqual({ granted: 1, waiting: 0 })
      await expectLockRows(observer, key, { granted: 0, waiting: 0 }, 'the retry released the key')
    } finally {
      aEntered.release()
      aRelease.release()
      await Promise.allSettled([runA, runB].filter((run): run is Promise<string> => run !== null))
    }
  })

  test('a different tenant and organization proceeds while another scope is held', async () => {
    const heldKey = scopedKey()
    const otherKey = scopedKey()
    const aEntered = createLatch()
    const aRelease = createLatch()
    let aFinished = false
    let runA: Promise<string> | null = null

    try {
      runA = createTillioLock(orm.em.fork(), heldKey)(async () => {
        aEntered.release()
        await aRelease.promise
        aFinished = true
        return 'A'
      })
      await aEntered.promise
      expect(await readLockRows(observer, heldKey), 'A holds its own scope').toEqual({ granted: 1, waiting: 0 })

      const other = await createTillioLock(orm.em.fork(), otherKey)(async () => readLockRows(observer, otherKey))
      expect(other, 'the unrelated scope takes its own key').toEqual({ granted: 1, waiting: 0 })
      expect(aFinished, 'the unrelated scope finished while A still held its key').toBe(false)
      expect(await readLockRows(observer, heldKey), 'A still holds its scope untouched').toEqual({ granted: 1, waiting: 0 })

      aRelease.release()
      await expect(runA).resolves.toBe('A')
    } finally {
      aEntered.release()
      aRelease.release()
      await Promise.allSettled([runA].filter((run): run is Promise<string> => run !== null))
    }
  })
  test('competing detaches leave a connection for credential writes and unrelated work', async () => {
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
    const storeEm = orm.em.fork({ disableContextResolution: true, useContext: false })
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

    await observer.query(`create table "${table}" (id text primary key, value jsonb not null)`)
    try {
      await observer.query(`insert into "${table}" (id, value) values ($1, $2)`, [
        TILLIO_OPERATORS_INTEGRATION_ID,
        JSON.stringify(initial),
      ])
      const holder = createTillioLock(orm.em.fork(), key)(async () => {
        holderEntered.release()
        await persist.promise
        return detachIfReady()
      })
      outstanding.push(holder)
      await holderEntered.promise

      const contenders = [
        createTillioLock(orm.em.fork(), key)(detachIfReady),
        createTillioLock(orm.em.fork(), key)(detachIfReady),
      ]
      outstanding.push(...contenders)
      await expect.poll(() => acquisitions).toBeGreaterThan(1)

      let unrelated = false
      const query = orm.em.fork({ disableContextResolution: true, useContext: false })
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
      await observer.query(`drop table "${table}"`)
    }
  })

})
