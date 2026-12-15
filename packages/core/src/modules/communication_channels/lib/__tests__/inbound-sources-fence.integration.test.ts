import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { ChannelIngestDeadLetter, CommunicationChannel } from '../../data/entities'
import { writeIngestDeadLetter } from '../dead-letter'
import { withLockedChannel } from '../channel-state-write'
import {
  InboundSourcesWritesFrozenError,
  assertInboundSourcesVersion,
  assertInboundSourcesWritesOpen,
  inboundSourcesWriterLock,
  withInboundSourcesFence,
} from '../inbound-sources-fence'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const STARTING_VERSION = new Date('2026-11-01T00:00:00.000Z')
const NARROWED_VERSION = new Date('2026-11-02T00:00:00.000Z')
const WRITES_FREEZE_KEY = 'communication_channels:inbound_sources:writes'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('[internal] condition not reached')
    await sleep(10)
  }
}

describeWithPostgres('inbound sources ingest fence against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  const connection = () => ({
    host: postgres!.getHost(),
    port: postgres!.getMappedPort(5432),
    dbName: 'channels', user: 'channels', password: 'channels',
  })

  beforeAll(async () => {
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'channels', POSTGRES_USER: 'channels', POSTGRES_PASSWORD: 'channels' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({ driver: PostgreSqlDriver, entities: [CommunicationChannel, ChannelIngestDeadLetter], ...connection() })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    // The pool never gets back the client whose session the session-loss case
    // terminates, so closing it would wait forever; the container goes anyway.
    await Promise.race([orm?.close(true), sleep(5_000)])
    await postgres?.stop()
  }, 30_000)

  async function createChannel(em: EntityManager, version: Date | null): Promise<CommunicationChannel> {
    const channel = em.create(CommunicationChannel, {
      tenantId: randomUUID(), organizationId: null, providerKey: 'imap', channelType: 'email',
      displayName: 'Fence fixture', inboundSources: ['Offers'], inboundSourcesUpdatedAt: version,
    })
    await em.flush()
    return channel
  }

  function narrow(em: EntityManager, channel: CommunicationChannel, order?: string[]) {
    return withLockedChannel(em, channel, async (current, transaction) => {
      current.inboundSources = ['Invoices']
      current.inboundSourcesUpdatedAt = NARROWED_VERSION
      await transaction.flush()
      order?.push('saved')
    }, {
      beforeLock: async (transaction) => {
        await assertInboundSourcesWritesOpen(transaction)
        await inboundSourcesWriterLock(transaction, channel.id)
      },
    })
  }

  function insertProbe(transaction: EntityManager, channel: CommunicationChannel, displayName: string) {
    transaction.create(CommunicationChannel, {
      tenantId: channel.tenantId, organizationId: null, providerKey: 'probe', channelType: 'email', displayName,
    })
    return transaction.flush()
  }

  async function probes(channel: CommunicationChannel): Promise<string[]> {
    const rows = await orm!.em.fork({ clear: true }).find(CommunicationChannel, { tenantId: channel.tenantId, providerKey: 'probe' })
    return rows.map((row) => row.displayName ?? '')
  }

  async function cleanup(channel: CommunicationChannel): Promise<void> {
    await orm!.em.fork({ clear: true }).nativeDelete(CommunicationChannel, { tenantId: channel.tenantId })
  }

  it('makes a save wait for a write past its check and stops writes that check after the save', async () => {
    const em = orm!.em.fork() as EntityManager
    const channel = await createChannel(em, STARTING_VERSION)
    const order: string[] = []
    const releaseWrite = deferred()
    try {
      const write = em.fork({ clear: true }).transactional(async (transaction) => {
        await assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())
        order.push('checked')
        await releaseWrite.promise
        await insertProbe(transaction, channel, 'ingested from Offers')
        order.push('persisted')
      })
      await waitFor(() => order.includes('checked'))
      const save = narrow(em, channel, order)
      await sleep(300)
      expect(order).toEqual(['checked'])
      releaseWrite.resolve()
      await write
      await save
      expect(order).toEqual(['checked', 'persisted', 'saved'])

      await expect(
        em.fork({ clear: true }).transactional(async (transaction) => {
          await assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())
          await insertProbe(transaction, channel, 'stale write')
        }),
      ).rejects.toMatchObject({ code: 'inbound_sources_changed', reason: 'changed' })
      expect(await probes(channel)).toEqual(['ingested from Offers'])
    } finally {
      await cleanup(channel)
    }
  }, 30_000)

  it('loses the write together with its lock when the database ends the session, so the narrowing is never followed by a stale write', async () => {
    const em = orm!.em.fork() as EntityManager
    const channel = await createChannel(em, STARTING_VERSION)
    const order: string[] = []
    const releaseWrite = deferred()
    let writePid: number | undefined
    try {
      const write = em.fork({ clear: true }).transactional(async (transaction) => {
        await assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())
        writePid = (await transaction.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid'))[0]?.pid
        order.push('checked')
        await releaseWrite.promise
        await insertProbe(transaction, channel, 'written after the session was lost')
        order.push('persisted')
      })
      const writeOutcome = write.then(() => 'committed', () => 'failed')
      await waitFor(() => order.includes('checked'))
      const save = narrow(em, channel, order)
      await sleep(200)
      expect(order).toEqual(['checked'])

      await orm!.em.fork().execute('select pg_terminate_backend(?)', [writePid])
      await save
      expect(order).toEqual(['checked', 'saved'])

      releaseWrite.resolve()
      await expect(writeOutcome).resolves.toBe('failed')
      expect(order).not.toContain('persisted')
      expect(await probes(channel)).toEqual([])

      await expect(
        em.fork({ clear: true }).transactional(async (transaction) => {
          await assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())
          await insertProbe(transaction, channel, 'retried stale write')
        }),
      ).rejects.toMatchObject({ code: 'inbound_sources_changed' })
      expect(await probes(channel)).toEqual([])
    } finally {
      await cleanup(channel)
    }
  }, 30_000)

  it('does not let writes that check while a save waits starve that save', async () => {
    const em = orm!.em.fork() as EntityManager
    const channel = await createChannel(em, STARTING_VERSION)
    const order: string[] = []
    const releaseFirst = deferred()
    try {
      const first = em.fork({ clear: true }).transactional(async (transaction) => {
        await assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())
        order.push('first checked')
        await releaseFirst.promise
        order.push('first written')
      })
      await waitFor(() => order.includes('first checked'))
      const save = narrow(em, channel, order)
      await sleep(200)
      const second = em.fork({ clear: true }).transactional(async (transaction) => {
        await assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())
        order.push('second written')
      })
      await sleep(200)
      expect(order).toEqual(['first checked'])
      releaseFirst.resolve()
      await first
      await save
      await expect(second).rejects.toMatchObject({ code: 'inbound_sources_changed' })
      expect(order).toEqual(['first checked', 'first written', 'saved'])
    } finally {
      await cleanup(channel)
    }
  }, 30_000)

  it('ingests with a one-connection pool, because no connection is held across writes', async () => {
    const single = await MikroORM.init({ driver: PostgreSqlDriver, entities: [CommunicationChannel, ChannelIngestDeadLetter], ...connection(), pool: { min: 0, max: 1 } })
    const em = single.em.fork() as EntityManager
    const channel = await createChannel(em, null)
    try {
      const outcome = await Promise.race([
        withInboundSourcesFence(em, channel, null, async () => {
          await em.fork({ clear: true }).transactional(async (transaction) => {
            await assertInboundSourcesVersion(transaction, channel, null)
            await insertProbe(transaction, channel, 'conversation write')
          })
          await em.fork({ clear: true }).transactional(async (transaction) => {
            await assertInboundSourcesVersion(transaction, channel, null)
            await insertProbe(transaction, channel, 'message write')
          })
          return 'ingested'
        }),
        sleep(10_000).then(() => 'timed out'),
      ])
      expect(outcome).toEqual({ current: true, value: 'ingested' })
      expect((await probes(channel)).sort()).toEqual(['conversation write', 'message write'])
    } finally {
      await cleanup(channel)
      await single.close(true)
    }
  }, 30_000)

  it('makes a save wait for a dead-letter past its check, and stores no dead-letter after the save', async () => {
    const em = orm!.em.fork() as EntityManager
    const channel = await createChannel(em, STARTING_VERSION)
    const order: string[] = []
    const releaseCheck = deferred()
    const deadLetter = (externalMessageId: string, guard: (transaction: EntityManager) => Promise<void>) =>
      writeIngestDeadLetter({
        em: em.fork({ clear: true }) as EntityManager,
        scope: { tenantId: channel.tenantId, organizationId: null },
        channel: { id: channel.id, providerKey: 'imap' },
        message: { externalMessageId, body: 'content from Offers' } as never,
        err: new Error('malformed MIME body'),
        errorMessage: 'malformed MIME body',
        guard,
      })
    const stored = async () =>
      (await orm!.em.fork({ clear: true }).find(ChannelIngestDeadLetter, { channelId: channel.id })).map((row) => row.externalMessageId)
    try {
      const first = deadLetter('before-save', async (transaction) => {
        await assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())
        order.push('checked')
        await releaseCheck.promise
      })
      await waitFor(() => order.includes('checked'))
      const save = narrow(em, channel, order)
      await sleep(200)
      expect(order).toEqual(['checked'])
      releaseCheck.resolve()
      await first
      await save
      expect(order).toEqual(['checked', 'saved'])
      expect(await stored()).toEqual(['before-save'])

      await expect(
        deadLetter('after-save', (transaction) => assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())),
      ).rejects.toMatchObject({ code: 'inbound_sources_changed' })
      expect(await stored()).toEqual(['before-save'])
    } finally {
      await orm!.em.fork({ clear: true }).nativeDelete(ChannelIngestDeadLetter, { channelId: channel.id })
      await cleanup(channel)
    }
  }, 30_000)

  it('sees no pending change for a loaded, unchanged row, so an empty guarded flush is skipped', async () => {
    const em = orm!.em.fork() as EntityManager
    const channel = await createChannel(em, STARTING_VERSION)
    try {
      const reader = orm!.em.fork({ clear: true }) as EntityManager
      const loaded = await reader.findOneOrFail(CommunicationChannel, { id: channel.id })
      const unitOfWork = reader.getUnitOfWork()
      unitOfWork.computeChangeSets()
      expect(unitOfWork.getChangeSets()).toHaveLength(0)
      loaded.displayName = 'changed'
      unitOfWork.computeChangeSets()
      expect(unitOfWork.getChangeSets()).toHaveLength(1)
    } finally {
      await cleanup(channel)
    }
  }, 30_000)

  it('treats a channel paused since the run started as stale', async () => {
    const em = orm!.em.fork() as EntityManager
    const channel = await createChannel(em, STARTING_VERSION)
    try {
      await orm!.em.fork().execute('update communication_channels set is_active = false where id = ?', [channel.id])
      await expect(
        em.fork({ clear: true }).transactional(async (transaction) => {
          await assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())
          await insertProbe(transaction, channel, 'written to a paused channel')
        }),
      ).rejects.toMatchObject({ code: 'inbound_sources_changed', reason: 'missing' })
      expect(await probes(channel)).toEqual([])
    } finally {
      await cleanup(channel)
    }
  }, 30_000)

  it('turns a stale write inside a worker page into a stale result and skips a page that starts after the save', async () => {
    const em = orm!.em.fork() as EntityManager
    const channel = await createChannel(em, STARTING_VERSION)
    try {
      await narrow(em, channel)
      const work = jest.fn(async () => 'should not run')
      await expect(withInboundSourcesFence(em, channel, STARTING_VERSION.getTime(), work)).resolves.toEqual({ current: false, reason: 'changed' })
      expect(work).not.toHaveBeenCalled()
      await expect(
        withInboundSourcesFence(em, channel, NARROWED_VERSION.getTime(), () =>
          em.fork({ clear: true }).transactional(async (transaction) => {
            await assertInboundSourcesVersion(transaction, channel, STARTING_VERSION.getTime())
          }),
        ),
      ).resolves.toEqual({ current: false, reason: 'changed' })
    } finally {
      await cleanup(channel)
    }
  }, 30_000)

  it('freezes changes for a rollback: the freeze waits for a change in flight, then refuses new ones', async () => {
    const em = orm!.em.fork() as EntityManager
    const channel = await createChannel(em, STARTING_VERSION)
    const order: string[] = []
    const releaseSave = deferred()
    const releaseFreeze = deferred()
    try {
      const inFlight = withLockedChannel(em, channel, async (current, transaction) => {
        order.push('save in flight')
        await releaseSave.promise
        current.inboundSourcesUpdatedAt = NARROWED_VERSION
        await transaction.flush()
        order.push('save committed')
      }, {
        beforeLock: async (transaction) => {
          await assertInboundSourcesWritesOpen(transaction)
          await inboundSourcesWriterLock(transaction, channel.id)
        },
      })
      await waitFor(() => order.includes('save in flight'))
      const freeze = em.fork({ clear: true }).transactional(async (session) => {
        await session.execute('select pg_advisory_lock(hashtextextended(?, 0))', [WRITES_FREEZE_KEY])
        order.push('frozen')
        await releaseFreeze.promise
        await session.execute('select pg_advisory_unlock(hashtextextended(?, 0))', [WRITES_FREEZE_KEY])
      })
      await sleep(200)
      expect(order).toEqual(['save in flight'])
      releaseSave.resolve()
      await inFlight
      await waitFor(() => order.includes('frozen'))
      expect(order).toEqual(['save in flight', 'save committed', 'frozen'])

      await expect(narrow(em, channel)).rejects.toBeInstanceOf(InboundSourcesWritesFrozenError)
      releaseFreeze.resolve()
      await freeze
      await expect(narrow(em, channel)).resolves.not.toBeNull()
    } finally {
      releaseSave.resolve()
      releaseFreeze.resolve()
      await cleanup(channel)
    }
  }, 30_000)
})
