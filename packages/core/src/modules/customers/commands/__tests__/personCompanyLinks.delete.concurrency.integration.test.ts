/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import * as customerEntities from '../../data/entities'
import { CustomerEntity, CustomerPersonCompanyLink, CustomerPersonProfile } from '../../data/entities'
import '../personCompanyLinks'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
  emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>
type Fixture = { tenantId: string; organizationId: string; personId: string; companyIds: string[]; linkIds: string[] }

describeWithPostgres('person-company unlink observes the state committed by a concurrent lock holder', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'unlink_race', POSTGRES_USER: 'unlink_race', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'unlink_race',
      user: 'unlink_race',
      password,
      entities: Object.values(customerEntities),
      pool: { min: 0, max: 8 },
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  async function createFixture(): Promise<Fixture> {
    const fixture: Fixture = {
      tenantId: randomUUID(), organizationId: randomUUID(), personId: randomUUID(),
      companyIds: [randomUUID(), randomUUID()], linkIds: [randomUUID(), randomUUID()],
    }
    const em = orm.em.fork()
    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const person = em.create(CustomerEntity, { ...scope, id: fixture.personId, kind: 'person', displayName: 'Unlink race' })
    const companies = fixture.companyIds.map((id) => em.create(CustomerEntity, { ...scope, id, kind: 'company', displayName: id }))
    em.create(CustomerPersonProfile, { ...scope, entity: person, company: companies[0] })
    for (const [index, company] of companies.entries()) {
      em.create(CustomerPersonCompanyLink, { ...scope, id: fixture.linkIds[index], person, company, isPrimary: index === 0 })
    }
    await em.flush()
    return fixture
  }

  function unlink(fixture: Fixture): Promise<unknown> {
    const command = commandRegistry.get('customers.personCompanyLinks.delete')
    if (!command) throw new Error('[internal] Unlink command is not registered')
    const context = {
      auth: { sub: randomUUID(), tenantId: fixture.tenantId, orgId: fixture.organizationId, roles: [] },
      selectedOrganizationId: fixture.organizationId,
      organizationIds: [fixture.organizationId],
      container: { resolve: (name: string) => {
        if (name === 'em') return orm.em.fork()
        if (name === 'dataEngine') return {}
        throw new Error(`[internal] Unexpected service ${name}`)
      } },
    } as unknown as CommandRuntimeContext
    return command.execute({ tenantId: fixture.tenantId, organizationId: fixture.organizationId, linkId: fixture.linkIds[1] }, context)
  }

  async function waitForUnlinkLock(blockerPid: number, pending: Promise<unknown>): Promise<void> {
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    const observer = orm.em.fork()
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const rows = await observer.execute<Array<{ waiting: number }>>(
        `select count(*)::int as waiting from pg_stat_activity
         where ? = any(pg_blocking_pids(pid)) and query ilike '%customer_entities%'`,
        [blockerPid],
      )
      if (rows[0].waiting > 0) return
      if (settled) throw new Error('[internal] Unlink completed before acquiring the person lock')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('[internal] Unlink did not wait for the person lock')
  }

  async function withConcurrentWrite(fixture: Fixture, write: (blocker: EntityManager) => Promise<void>): Promise<PromiseSettledResult<unknown>> {
    const blocker = orm.em.fork()
    let pending: Promise<unknown> | undefined
    await blocker.begin()
    try {
      await blocker.execute('select id from customer_entities where id = ? for no key update', [fixture.personId])
      const [{ pid }] = await blocker.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      pending = unlink(fixture)
      const settled = Promise.allSettled([pending])
      await waitForUnlinkLock(pid, pending)
      await write(blocker)
      await blocker.commit()
      return (await settled)[0]
    } finally {
      if (blocker.isInTransaction()) await blocker.rollback()
      if (pending) await Promise.allSettled([pending])
    }
  }

  it('deletes the newly promoted link, restores the fallback and returns 404 on a retry', async () => {
    const fixture = await createFixture()
    const result = await withConcurrentWrite(fixture, async (blocker) => {
      await blocker.execute('update customer_person_company_links set is_primary = (id = ?) where person_entity_id = ?', [fixture.linkIds[1], fixture.personId])
      await blocker.execute('update customer_people set company_entity_id = ? where entity_id = ?', [fixture.companyIds[1], fixture.personId])
    })
    expect(result.status).toBe('fulfilled')
    const em = orm.em.fork()
    const links = await em.find(CustomerPersonCompanyLink, { person: fixture.personId, deletedAt: null })
    expect(links.filter((link) => link.isPrimary).map((link) => link.id)).toEqual([fixture.linkIds[0]])
    const profile = await em.findOneOrFail(CustomerPersonProfile, { entity: fixture.personId }, { populate: ['company'] })
    expect(profile.company?.id).toBe(fixture.companyIds[0])
    await expect(unlink(fixture)).rejects.toMatchObject({ status: 404 })
    await em.refresh(profile, { populate: ['company'] })
    expect(profile.company?.id).toBe(fixture.companyIds[0])
  }, 30_000)

  it('rejects a link removed by the lock holder without altering the remaining primary', async () => {
    const fixture = await createFixture()
    const result = await withConcurrentWrite(fixture, async (blocker) => {
      await blocker.execute('update customer_person_company_links set deleted_at = now() where id = ?', [fixture.linkIds[1]])
    })
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 404 })
    await expect(unlink(fixture)).rejects.toMatchObject({ status: 404 })
    const profile = await orm.em.fork().findOneOrFail(CustomerPersonProfile, { entity: fixture.personId }, { populate: ['company'] })
    expect(profile.company?.id).toBe(fixture.companyIds[0])
  }, 30_000)
})
