/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { EntityManager, MikroORM, PostgreSqlDriver, type FilterQuery } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { QueuedJob } from '@open-mercato/queue'
import { SystemEmailDelivery } from '../../data/entities'
import type { SystemEmailDeliveryJob } from '../../lib/system-email-queue'
import { Migration20261226164118_communication_channels } from '../../migrations/Migration20261226164118_communication_channels'
import handler from '../system-email-delivery'

const mockDeliver = jest.fn()
const mockEnqueue = jest.fn(async (..._args: unknown[]) => 'fixture-retry')
const mockAfterRead = jest.fn(async (_record: unknown) => undefined)

jest.mock('../../lib/system-email', () => ({
  deliverSystemEmail: (...args: unknown[]) => mockDeliver(...args),
}))
jest.mock('../../lib/queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: { systemEmail: 'communication-channels-system-email' },
  getCommunicationChannelsQueue: () => ({ enqueue: (...args: unknown[]) => mockEnqueue(...args) }),
}))
jest.mock('../../lib/system-email-provider-config', () => ({
  resolveSystemEmailProvider: () => 'fixture_email',
}))
jest.mock('../../events', () => ({ emitCommunicationChannelsEvent: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (
    em: EntityManager,
    entity: typeof SystemEmailDelivery,
    where: FilterQuery<SystemEmailDelivery>,
  ) => {
    const record = await em.findOne(entity, where)
    await mockAfterRead(record)
    return record
  },
}))

const manualDatabaseUrl = process.env.OM_SYSTEM_EMAIL_LEASE_TEST_DATABASE_URL
const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' || manualDatabaseUrl ? describe : describe.skip

function validateFixtureDatabaseUrl(value: string) {
  const url = new URL(value)
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.search
    || url.pathname !== '/system_email_lease_test'
  ) {
    throw new Error('[internal] System email claim regression requires an empty loopback PostgreSQL test database')
  }
  return value
}

function deferred<Value>() {
  let resolve: (value: Value) => void = () => { throw new Error('[internal] Deferred promise is not ready') }
  const promise = new Promise<Value>((resolvePromise) => { resolve = resolvePromise })
  return { promise, resolve }
}

describeWithPostgres('system email delivery claims against disposable PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  function manager(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL fixture is not initialized')
    return orm.em.fork()
  }

  async function seedDelivery(overrides: { attempts?: number; nextAttemptAt?: Date } = {}) {
    const em = manager()
    const delivery = em.create(SystemEmailDelivery, {
      tenantId: randomUUID(),
      organizationId: randomUUID(),
      recipient: 'recipient@fixture.invalid',
      subject: 'Fixture delivery',
      htmlBody: '<p>Fixture private content</p>',
      textBody: 'Fixture private content',
      attachments: '[]',
      replyTo: 'reply@fixture.invalid',
      fromAddress: 'sender@fixture.invalid',
      ...overrides,
    })
    em.persist(delivery)
    await em.flush()
    return delivery
  }

  function job(delivery: SystemEmailDelivery, attempt = delivery.attempts + 1): QueuedJob<SystemEmailDeliveryJob> {
    return {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      payload: {
        deliveryId: delivery.id,
        scope: { tenantId: delivery.tenantId, organizationId: delivery.organizationId ?? null },
        attempt,
      },
    }
  }

  function context() {
    const em = manager()
    return {
      jobId: randomUUID(),
      attemptNumber: 1,
      queueName: 'communication-channels-system-email',
      resolve: <Value = unknown>(name: string): Value => {
        if (name === 'em') return em as Value
        throw new Error(`[internal] Unexpected fixture service: ${name}`)
      },
    }
  }

  function readDelivery(id: string) {
    return manager().findOneOrFail(SystemEmailDelivery, { id })
  }

  function expectPurged(delivery: SystemEmailDelivery) {
    expect(delivery).toMatchObject({
      recipient: null, subject: null, htmlBody: null, textBody: null,
      attachments: null, replyTo: null, lastError: null,
      claimedUntil: null, nextAttemptAt: null,
    })
  }

  beforeAll(async () => {
    let clientUrl: string
    if (manualDatabaseUrl) {
      clientUrl = validateFixtureDatabaseUrl(manualDatabaseUrl)
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16')
        .withEnvironment({ POSTGRES_DB: 'system_email_lease_test', POSTGRES_USER: 'fixture', POSTGRES_PASSWORD: 'fixture' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
      clientUrl = `postgresql://fixture:fixture@${postgres.getHost()}:${postgres.getMappedPort(5432)}/system_email_lease_test`
    }
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      clientUrl,
      entities: [SystemEmailDelivery],
      debug: false,
    })
    await orm.schema.create()
    await manager().execute('alter table system_email_deliveries drop column claimed_until, drop column next_attempt_at')
    const statements: string[] = []
    const migration = Object.create(Migration20261226164118_communication_channels.prototype) as Migration20261226164118_communication_channels
    Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
    migration.up()
    for (const statement of statements) await manager().execute(statement)
  }, 120_000)

  beforeEach(() => {
    mockDeliver.mockReset()
    mockEnqueue.mockClear()
    mockAfterRead.mockReset()
    mockAfterRead.mockResolvedValue(undefined)
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    if (orm) await manager().nativeDelete(SystemEmailDelivery, {})
  })

  afterAll(async () => {
    try { await orm?.close(true) } finally { await postgres?.stop() }
  }, 30_000)

  it('lets only one of two workers send after both read the same unclaimed row', async () => {
    const delivery = await seedDelivery()
    const readsReady = deferred<void>()
    let readCount = 0
    mockAfterRead.mockImplementation(async () => {
      readCount += 1
      if (readCount === 2) readsReady.resolve()
      await readsReady.promise
    })
    mockDeliver.mockResolvedValue({ providerKey: 'fixture_email' })

    await Promise.all([handler(job(delivery), context()), handler(job(delivery), context())])

    expect(readCount).toBe(2)
    expect(mockDeliver).toHaveBeenCalledTimes(1)
    const stored = await readDelivery(delivery.id)
    expect(stored).toMatchObject({ status: 'sent', attempts: 1, providerKey: 'fixture_email' })
    expectPurged(stored)
  })

  it('renews the stored lease during transport and purges content after the renewed owner settles', async () => {
    const delivery = await seedDelivery()
    const started = deferred<void>()
    const transport = deferred<{ providerKey: string }>()
    const intervals = jest.spyOn(globalThis, 'setInterval')
    const cleared = jest.spyOn(globalThis, 'clearInterval')
    mockDeliver.mockImplementation(async () => {
      started.resolve()
      return transport.promise
    })
    const running = handler(job(delivery), context())
    try {
      await started.promise
      const claimed = await readDelivery(delivery.id)
      expect(claimed.claimedUntil).toBeInstanceOf(Date)
      const initialLease = claimed.claimedUntil!.getTime()
      const heartbeat = intervals.mock.calls.find(([, delay]) => delay === 60_000)?.[0]
      if (typeof heartbeat !== 'function') throw new Error('[internal] Delivery heartbeat was not registered')
      jest.spyOn(Date, 'now').mockReturnValue(initialLease - 4 * 60_000)
      heartbeat()
      let renewed = await readDelivery(delivery.id)
      for (let poll = 0; poll < 100 && renewed.claimedUntil!.getTime() <= initialLease; poll += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        renewed = await readDelivery(delivery.id)
      }
      expect(renewed.claimedUntil!.getTime()).toBeGreaterThan(initialLease)
    } finally {
      transport.resolve({ providerKey: 'fixture_email' })
      await running
    }
    expect(cleared).toHaveBeenCalled()
    const stored = await readDelivery(delivery.id)
    expect(stored).toMatchObject({ status: 'sent', attempts: 1 })
    expectPurged(stored)
  })

  it('prevents a late first worker from settling over a successor lease', async () => {
    const delivery = await seedDelivery()
    const started = deferred<void>()
    const transport = deferred<{ providerKey: string }>()
    mockDeliver.mockImplementation(async () => {
      started.resolve()
      return transport.promise
    })
    const running = handler(job(delivery), context())
    const successorLease = new Date(Date.now() + 10 * 60_000)
    try {
      await started.promise
      const claimed = await readDelivery(delivery.id)
      expect(await manager().nativeUpdate(SystemEmailDelivery, {
        id: delivery.id, claimedUntil: claimed.claimedUntil,
      }, { claimedUntil: successorLease })).toBe(1)
    } finally {
      transport.resolve({ providerKey: 'fixture_email' })
      await running
    }
    const stored = await readDelivery(delivery.id)
    expect(stored.status).toBe('pending')
    expect(stored.attempts).toBe(0)
    expect(stored.claimedUntil).toEqual(successorLease)
    expect(stored.htmlBody).toBe('<p>Fixture private content</p>')
  })

  it('persists retry deadlines, defers an early attempt and purges a terminal refusal', async () => {
    const delivery = await seedDelivery()
    const retryAt = new Date(Date.now() + 10 * 60_000)
    mockDeliver.mockRejectedValueOnce(Object.assign(new Error('fixture temporary refusal'), { transient: true, retryAt }))
    await handler(job(delivery), context())
    const retry = await readDelivery(delivery.id)
    expect(retry).toMatchObject({ status: 'pending', attempts: 1, claimedUntil: null })
    expect(retry.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(retryAt.getTime())
    expect(retry.htmlBody).toBe('<p>Fixture private content</p>')
    expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({ attempt: 2 }), expect.objectContaining({ delayMs: expect.any(Number) }))

    await handler(job(retry), context())
    expect(mockDeliver).toHaveBeenCalledTimes(1)
    const deadline = await readDelivery(delivery.id)
    expect(deadline.nextAttemptAt).toEqual(retry.nextAttemptAt)

    await manager().nativeUpdate(SystemEmailDelivery, { id: delivery.id }, { nextAttemptAt: new Date(Date.now() - 1_000) })
    mockDeliver.mockRejectedValueOnce(Object.assign(new Error('fixture permanent refusal'), { transient: false }))
    await handler(job(retry), context())
    const failed = await readDelivery(delivery.id)
    expect(failed).toMatchObject({ status: 'failed', attempts: 2 })
    expectPurged(failed)
  })
})
