import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test } from '@playwright/test'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createTillioLock, tillioOperatorLockKey, tillioPullLockKey } from '../lib/locking'
import { detachOperator } from '../lib/operators'
import { TILLIO_OPERATORS_INTEGRATION_ID, type TillioCredentialsService } from '../lib/operators-store'

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(appDir, '.env') })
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

/**
 * TC-PHONE-006 — the Tillio scope lock excludes a second contender until the holder's
 * transaction ends.
 *
 * Pull and operator writes read state, call Tillio and write back under `createTillioLock`.
 * The lock is only real when `pg_advisory_xact_lock` runs on the transaction's own connection;
 * taken anywhere else it is released at once and both contenders run the critical section
 * together. The scenario drives the real lock with two forked EntityManagers, so each contender
 * owns its own transaction and pooled connection, and reads `pg_locks` from a third connection
 * to observe who holds the key and who is queued on it. No Tillio credentials or requests are
 * involved: the key is generated per test, so nothing else can contend for it.
 */
test.describe('TC-PHONE-006: Tillio advisory lock', () => {
  let em: EntityManager
  let observer: PgClient

  test.slow()

  test.beforeEach(async () => {
    const connectionString = process.env.DATABASE_URL
    if (!connectionString) throw new Error('[internal] DATABASE_URL is required for TC-PHONE-006')
    if (!em) {
      await bootstrapFromAppRoot(runtimeAppRoot)
      const container = await createRequestContainer()
      em = container.resolve<EntityManager>('em')
    }
    observer = new Client({ connectionString })
    await observer.connect()
  })

  test.afterEach(async () => {
    await observer?.end()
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
      runA = createTillioLock(em.fork(), key)(async () => {
        order.push('A:start')
        aEntered.release()
        await aRelease.promise
        order.push('A:end')
        return 'A'
      })
      await aEntered.promise
      expect(await readLockRows(observer, key), 'A holds the key inside its critical section').toEqual({ granted: 1, waiting: 0 })

      runB = createTillioLock(em.fork(), key)(async () => {
        bEntered = true
        order.push('B:start')
        order.push('B:end')
        return 'B'
      })
      await expectLockRows(observer, key, { granted: 1, waiting: 1 }, 'B queues on the key A holds')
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

      runB = createTillioLock(em.fork(), key)(async () => {
        order.push('B:start')
        return 'B'
      })
      await expectLockRows(observer, key, { granted: 1, waiting: 1 }, 'B queues on the key A holds')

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

  test('a different tenant and organization proceeds while another scope is held', async () => {
    const heldKey = scopedKey()
    const otherKey = scopedKey()
    const aEntered = createLatch()
    const aRelease = createLatch()
    let aFinished = false
    let runA: Promise<string> | null = null

    try {
      runA = createTillioLock(em.fork(), heldKey)(async () => {
        aEntered.release()
        await aRelease.promise
        aFinished = true
        return 'A'
      })
      await aEntered.promise
      expect(await readLockRows(observer, heldKey), 'A holds its own scope').toEqual({ granted: 1, waiting: 0 })

      const other = await createTillioLock(em.fork(), otherKey)(async () => readLockRows(observer, otherKey))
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
