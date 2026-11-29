import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CommunicationChannel } from '../../data/entities'
import { withLockedChannel } from '../channel-state-write'
import { inboundSourcesWriterLock, withInboundSourcesFence } from '../inbound-sources-fence'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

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

  beforeAll(async () => {
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'channels', POSTGRES_USER: 'channels', POSTGRES_PASSWORD: 'channels' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [CommunicationChannel],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'channels', user: 'channels', password: 'channels',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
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

  it('makes a save wait for the batch under the fence and stops batches that start after it', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const em = orm.em.fork() as EntityManager
    const startingVersion = new Date('2026-11-01T00:00:00.000Z')
    const channel = await createChannel(em, startingVersion)
    const order: string[] = []
    const releaseBatch = deferred()
    try {
      const batch = withInboundSourcesFence(em, channel, startingVersion.getTime(), async () => {
        order.push('checked')
        await releaseBatch.promise
        const writer = em.fork({ clear: true })
        writer.create(CommunicationChannel, {
          tenantId: channel.tenantId, organizationId: null, providerKey: 'probe', channelType: 'email', displayName: 'ingested from Offers',
        })
        await writer.flush()
        order.push('persisted')
        return 'ingested'
      })
      await waitFor(() => order.includes('checked'))

      const save = withLockedChannel(em, channel, async (current, transaction) => {
        current.inboundSources = ['Invoices']
        current.inboundSourcesUpdatedAt = new Date('2026-11-02T00:00:00.000Z')
        await transaction.flush()
        order.push('saved')
      }, { beforeLock: (transaction) => inboundSourcesWriterLock(transaction, channel.id) })
      await sleep(400)
      expect(order).toEqual(['checked'])

      releaseBatch.resolve()
      await expect(batch).resolves.toEqual({ current: true, value: 'ingested' })
      await save
      expect(order).toEqual(['checked', 'persisted', 'saved'])

      const lateWork = jest.fn(async () => 'should not run')
      await expect(withInboundSourcesFence(em, channel, startingVersion.getTime(), lateWork)).resolves.toEqual({ current: false, reason: 'changed' })
      expect(lateWork).not.toHaveBeenCalled()

      await expect(
        withInboundSourcesFence(em, channel, new Date('2026-11-02T00:00:00.000Z').getTime(), async () => 'new set'),
      ).resolves.toEqual({ current: true, value: 'new set' })
    } finally {
      await em.fork({ clear: true }).nativeDelete(CommunicationChannel, { tenantId: channel.tenantId })
    }
  }, 30_000)

  it('lets the ingest inside a batch commit on its own connection', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const em = orm.em.fork() as EntityManager
    const channel = await createChannel(em, null)
    try {
      const result = await withInboundSourcesFence(em, channel, null, async () => {
        const writer = em.fork({ clear: true })
        writer.create(CommunicationChannel, {
          tenantId: channel.tenantId, organizationId: null, providerKey: 'probe', channelType: 'email', displayName: 'committed inside the batch',
        })
        await writer.flush()
        const reader = orm!.em.fork({ clear: true })
        return reader.count(CommunicationChannel, { tenantId: channel.tenantId, providerKey: 'probe' })
      })
      expect(result).toEqual({ current: true, value: 1 })
    } finally {
      await em.fork({ clear: true }).nativeDelete(CommunicationChannel, { tenantId: channel.tenantId })
    }
  }, 30_000)

  it('rethrows a failed batch and leaves the channel usable for the next batch', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const em = orm.em.fork() as EntityManager
    const channel = await createChannel(em, null)
    try {
      await expect(
        withInboundSourcesFence(em, channel, null, async () => {
          throw new Error('transient ingest failure')
        }),
      ).rejects.toThrow('transient ingest failure')
      await expect(withInboundSourcesFence(em, channel, null, async () => 'next batch')).resolves.toEqual({ current: true, value: 'next batch' })
    } finally {
      await em.fork({ clear: true }).nativeDelete(CommunicationChannel, { tenantId: channel.tenantId })
    }
  }, 30_000)

  it('caps the number of fence holders per process', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const previous = process.env.OM_CHANNEL_INBOUND_FENCE_MAX_HOLDERS
    process.env.OM_CHANNEL_INBOUND_FENCE_MAX_HOLDERS = '1'
    const em = orm.em.fork() as EntityManager
    const first = await createChannel(em, null)
    const second = await createChannel(em, null)
    const order: string[] = []
    const releaseFirst = deferred()
    try {
      const firstBatch = withInboundSourcesFence(em, first, null, async () => {
        order.push('first started')
        await releaseFirst.promise
        order.push('first done')
      })
      await waitFor(() => order.includes('first started'))
      const secondBatch = withInboundSourcesFence(em, second, null, async () => {
        order.push('second started')
      })
      await sleep(200)
      expect(order).toEqual(['first started'])
      releaseFirst.resolve()
      await Promise.all([firstBatch, secondBatch])
      expect(order).toEqual(['first started', 'first done', 'second started'])
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_INBOUND_FENCE_MAX_HOLDERS
      else process.env.OM_CHANNEL_INBOUND_FENCE_MAX_HOLDERS = previous
      await em.fork({ clear: true }).nativeDelete(CommunicationChannel, { tenantId: first.tenantId })
      await em.fork({ clear: true }).nativeDelete(CommunicationChannel, { tenantId: second.tenantId })
    }
  }, 30_000)

  it('stops starting messages at the batch size or the time budget, but always starts one', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const previous = { size: process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_SIZE, budget: process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_BUDGET_MS }
    const em = orm.em.fork() as EntityManager
    const channel = await createChannel(em, null)
    try {
      process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_SIZE = '3'
      process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_BUDGET_MS = '60000'
      const bySize = await withInboundSourcesFence(em, channel, null, async (control) => {
        let started = 0
        while (control.canStartMessage()) started += 1
        return started
      })
      expect(bySize).toEqual({ current: true, value: 3 })

      process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_SIZE = '100'
      process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_BUDGET_MS = '50'
      const byBudget = await withInboundSourcesFence(em, channel, null, async (control) => {
        let started = 0
        while (control.canStartMessage()) {
          started += 1
          await sleep(30)
        }
        return started
      })
      expect(byBudget).toEqual({ current: true, value: 2 })
    } finally {
      if (previous.size === undefined) delete process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_SIZE
      else process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_SIZE = previous.size
      if (previous.budget === undefined) delete process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_BUDGET_MS
      else process.env.OM_CHANNEL_INBOUND_FENCE_BATCH_BUDGET_MS = previous.budget
      await em.fork({ clear: true }).nativeDelete(CommunicationChannel, { tenantId: channel.tenantId })
    }
  }, 30_000)

  it('does not let batches that start while a save waits starve that save', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const em = orm.em.fork() as EntityManager
    const startingVersion = new Date('2026-11-01T00:00:00.000Z')
    const channel = await createChannel(em, startingVersion)
    const order: string[] = []
    const releaseFirst = deferred()
    try {
      const first = withInboundSourcesFence(em, channel, startingVersion.getTime(), async () => {
        order.push('first checked')
        await releaseFirst.promise
        order.push('first written')
      })
      await waitFor(() => order.includes('first checked'))
      const save = withLockedChannel(em, channel, async (current, transaction) => {
        current.inboundSourcesUpdatedAt = new Date('2026-11-02T00:00:00.000Z')
        await transaction.flush()
        order.push('saved')
      }, { beforeLock: (transaction) => inboundSourcesWriterLock(transaction, channel.id) })
      await sleep(200)
      const second = withInboundSourcesFence(em, channel, startingVersion.getTime(), async () => {
        order.push('second written')
      })
      await sleep(200)
      expect(order).toEqual(['first checked'])
      releaseFirst.resolve()
      await first
      await save
      await expect(second).resolves.toEqual({ current: false, reason: 'changed' })
      expect(order).toEqual(['first checked', 'first written', 'saved'])
    } finally {
      await em.fork({ clear: true }).nativeDelete(CommunicationChannel, { tenantId: channel.tenantId })
    }
  }, 30_000)
})
