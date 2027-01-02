import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { OnboardingRequest } from '../modules/onboarding/data/entities'
import { OnboardingService } from '../modules/onboarding/lib/service'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('ready email delivery ownership', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'ready_email_lease', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      dbName: 'ready_email_lease', user: 'postgres', password,
      entities: [OnboardingRequest], pool: { min: 0, max: 5 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try { await orm?.close(true) } finally { await postgres?.stop() }
  }, 30_000)

  async function readyRequest() {
    const em = orm.em.fork()
    const request = em.create(OnboardingRequest, {
      email: `${randomUUID()}@example.com`, emailHash: randomUUID(), tokenHash: randomUUID(),
      firstName: 'QA', lastName: 'Lease', organizationName: 'QA Workspace',
      termsAccepted: true, expiresAt: new Date(Date.now() + 60_000),
      tenantId: randomUUID(), organizationId: randomUUID(), status: 'completed',
      preparationCompletedAt: new Date(), readyEmailSentAt: null, processingStartedAt: null,
    })
    await em.flush()
    return request
  }

  it('allows one sender while keeping the database transaction closed during provider I/O', async () => {
    const request = await readyRequest()
    const entered = Promise.withResolvers<void>()
    const delivery = Promise.withResolvers<void>()
    const deliver = jest.fn(async () => { entered.resolve(); await delivery.promise })
    const pending = new OnboardingService(orm.em.fork()).deliverReadyEmailOnce(request, deliver)
    try {
      await entered.promise
      const rows = await orm.em.fork().execute<Array<{ count: number }>>(
        "select count(*)::int as count from pg_stat_activity where datname = current_database() and state = 'idle in transaction'",
      )
      expect(rows[0]?.count).toBe(0)
      const duplicate = await new OnboardingService(orm.em.fork()).deliverReadyEmailOnce(request, deliver)
      expect(duplicate).toBe(false)
      expect(deliver).toHaveBeenCalledTimes(1)
    } finally { delivery.resolve(); await pending }
    expect(await pending).toBe(true)
    const persisted = await orm.em.fork().findOneOrFail(OnboardingRequest, { id: request.id })
    expect(persisted.readyEmailSentAt).toBeInstanceOf(Date)
    expect(persisted.processingStartedAt).toBeNull()
  })

  it('releases a failed attempt for retry without marking the email delivered', async () => {
    const request = await readyRequest()
    const service = new OnboardingService(orm.em.fork())
    await expect(service.deliverReadyEmailOnce(request, async () => { throw new Error('test delivery failure') })).rejects.toThrow('test delivery failure')
    const failed = await orm.em.fork().findOneOrFail(OnboardingRequest, { id: request.id })
    expect(failed.readyEmailSentAt).toBeNull()
    expect(failed.processingStartedAt).toBeNull()
    expect(await service.deliverReadyEmailOnce(request, async () => undefined)).toBe(true)
  })

  it('fences an expired sender from completing or clearing a replacement lease', async () => {
    const request = await readyRequest()
    const replacement = new Date(Date.now() + 60_000)
    const service = new OnboardingService(orm.em.fork())
    await expect(service.deliverReadyEmailOnce(request, async () => {
      await orm.em.fork().nativeUpdate(OnboardingRequest, { id: request.id }, { processingStartedAt: replacement })
    })).rejects.toThrow('PROVISIONING_LEASE_LOST')
    const current = await orm.em.fork().findOneOrFail(OnboardingRequest, { id: request.id })
    expect(current.processingStartedAt?.getTime()).toBe(replacement.getTime())
    expect(current.readyEmailSentAt).toBeNull()
  })

  it('does not send for a stale request generation or a different organization', async () => {
    const request = await readyRequest()
    const deliver = jest.fn()
    const service = new OnboardingService(orm.em.fork())
    const changedGeneration = Object.assign(new OnboardingRequest(), request, { tokenHash: randomUUID() })
    const changedOrganization = Object.assign(new OnboardingRequest(), request, { organizationId: randomUUID() })
    expect(await service.deliverReadyEmailOnce(changedGeneration, deliver)).toBe(false)
    expect(await service.deliverReadyEmailOnce(changedOrganization, deliver)).toBe(false)
    expect(deliver).not.toHaveBeenCalled()
  })
})
