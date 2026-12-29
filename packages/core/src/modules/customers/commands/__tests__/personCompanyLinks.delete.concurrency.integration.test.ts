/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, type CommandExecuteResult, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { ActionLogCreateInput } from '@open-mercato/core/modules/audit_logs/data/validators'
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

  function createUnlink(fixture: Fixture, profileOnly = false) {
    const bus = new CommandBus()
    let savedLog: (ActionLogCreateInput & { id: string }) | null = null
    const actionLogService = {
      log: async (input: ActionLogCreateInput) => {
        savedLog = { ...input, id: randomUUID() }
        return savedLog
      },
      findByUndoToken: async (token: string) => savedLog?.undoToken === token ? savedLog : null,
      claimForUndo: async () => true,
      markUndone: async () => undefined,
    }
    const actorUserId = randomUUID()
    const allowsReplay = async (
      userId: string,
      required: readonly string[],
      checkScope?: { tenantId?: string | null; organizationId?: string | null },
    ) => (
      userId === actorUserId
      && checkScope?.tenantId === fixture.tenantId
      && checkScope?.organizationId === fixture.organizationId
      && required.every((feature) => feature === 'customers.people.manage')
    )
    const context = {
      auth: { sub: actorUserId, tenantId: fixture.tenantId, orgId: fixture.organizationId, roles: [] },
      selectedOrganizationId: fixture.organizationId,
      organizationIds: [fixture.organizationId],
      container: { hasRegistration: (name: string) => ['em', 'dataEngine', 'actionLogService', 'rbacService', 'tenantEncryptionService'].includes(name), resolve: (name: string) => {
        if (name === 'em') return orm.em.fork()
        if (name === 'dataEngine') return {}
        if (name === 'actionLogService') return actionLogService
        if (name === 'rbacService') return {
          userHasAllFeatures: allowsReplay,
          userHasAllFeaturesWithEntityManager: async (
            _em: unknown,
            userId: string,
            required: readonly string[],
            checkScope?: { tenantId?: string | null; organizationId?: string | null },
          ) => allowsReplay(userId, required, checkScope),
        }
        if (name === 'tenantEncryptionService') return undefined
        throw new Error(`[internal] Unexpected service ${name}`)
      } },
    } as unknown as CommandRuntimeContext
    return {
      execute: () => bus.execute('customers.personCompanyLinks.delete', {
        input: {
          tenantId: fixture.tenantId,
          organizationId: fixture.organizationId,
          ...(profileOnly
            ? { personEntityId: fixture.personId, companyEntityId: fixture.companyIds[1] }
            : { linkId: fixture.linkIds[1] }),
        },
        ctx: context,
      }),
      undo: (token: string) => bus.undo(token, context),
      savedLog: () => savedLog,
    }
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

  async function withConcurrentWrite(
    fixture: Fixture,
    execute: () => Promise<CommandExecuteResult<unknown>>,
    write: (blocker: EntityManager) => Promise<void>,
  ): Promise<PromiseSettledResult<CommandExecuteResult<unknown>>> {
    const blocker = orm.em.fork()
    let pending: Promise<CommandExecuteResult<unknown>> | undefined
    await blocker.begin()
    try {
      await blocker.execute('select id from customer_entities where id = ? for no key update', [fixture.personId])
      const [{ pid }] = await blocker.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      pending = execute()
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

  it('logs and restores the newly promoted link through command-bus undo', async () => {
    const fixture = await createFixture()
    const unlink = createUnlink(fixture)
    const result = await withConcurrentWrite(fixture, unlink.execute, async (blocker) => {
      await blocker.execute('update customer_person_company_links set is_primary = (id = ?) where person_entity_id = ?', [fixture.linkIds[1], fixture.personId])
      await blocker.execute('update customer_people set company_entity_id = ? where entity_id = ?', [fixture.companyIds[1], fixture.personId])
    })
    if (result.status === 'rejected') throw result.reason
    const { logEntry } = result.value
    expect(logEntry?.snapshotBefore).toMatchObject({ id: fixture.linkIds[1], isPrimary: true })
    const em = orm.em.fork()
    const links = await em.find(CustomerPersonCompanyLink, { person: fixture.personId, deletedAt: null })
    expect(links.filter((link) => link.isPrimary).map((link) => link.id)).toEqual([fixture.linkIds[0]])
    const profile = await em.findOneOrFail(CustomerPersonProfile, { entity: fixture.personId }, { populate: ['company'] })
    expect(profile.company?.id).toBe(fixture.companyIds[0])
    await expect(unlink.execute()).rejects.toMatchObject({ status: 404 })
    const undoToken = logEntry?.undoToken
    if (!undoToken) throw new Error('[internal] Unlink did not create an undo token')
    await unlink.undo(undoToken)
    const restored = orm.em.fork()
    const restoredLinks = await restored.find(CustomerPersonCompanyLink, { person: fixture.personId, deletedAt: null })
    expect(restoredLinks).toHaveLength(2)
    expect(restoredLinks.filter((link) => link.isPrimary).map((link) => link.id)).toEqual([fixture.linkIds[1]])
    const restoredProfile = await restored.findOneOrFail(CustomerPersonProfile, { entity: fixture.personId }, { populate: ['company'] })
    expect(restoredProfile.company?.id).toBe(fixture.companyIds[1])
  }, 30_000)

  it('rejects a link removed by the lock holder without altering the remaining primary', async () => {
    const fixture = await createFixture()
    const unlink = createUnlink(fixture)
    const result = await withConcurrentWrite(fixture, unlink.execute, async (blocker) => {
      await blocker.execute('update customer_person_company_links set deleted_at = now() where id = ?', [fixture.linkIds[1]])
    })
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 404 })
    await expect(unlink.execute()).rejects.toMatchObject({ status: 404 })
    const profile = await orm.em.fork().findOneOrFail(CustomerPersonProfile, { entity: fixture.personId }, { populate: ['company'] })
    expect(profile.company?.id).toBe(fixture.companyIds[0])
  }, 30_000)

  it('rejects a stale profile-only target when the lock holder creates a backing link', async () => {
    const fixture = await createFixture()
    const setup = orm.em.fork()
    await setup.nativeDelete(CustomerPersonCompanyLink, { person: fixture.personId })
    await setup.execute('update customer_people set company_entity_id = ? where entity_id = ?', [fixture.companyIds[1], fixture.personId])
    const unlink = createUnlink(fixture, true)
    const result = await withConcurrentWrite(fixture, unlink.execute, async (blocker) => {
      blocker.create(CustomerPersonCompanyLink, {
        id: fixture.linkIds[1], tenantId: fixture.tenantId, organizationId: fixture.organizationId,
        person: blocker.getReference(CustomerEntity, fixture.personId),
        company: blocker.getReference(CustomerEntity, fixture.companyIds[1]), isPrimary: true,
      })
      await blocker.flush()
    })
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 409 })
    expect(unlink.savedLog()).toBeNull()
    const em = orm.em.fork()
    const link = await em.findOneOrFail(CustomerPersonCompanyLink, { id: fixture.linkIds[1] })
    expect(link.deletedAt).toBeNull()
    expect(link.isPrimary).toBe(true)
    const profile = await em.findOneOrFail(CustomerPersonProfile, { entity: fixture.personId }, { populate: ['company'] })
    expect(profile.company?.id).toBe(fixture.companyIds[1])
    await expect(unlink.execute()).rejects.toMatchObject({ status: 409 })
  }, 30_000)

  it('checks the profile assignment after the person lock holder commits', async () => {
    const fixture = await createFixture()
    const setup = orm.em.fork()
    await setup.nativeDelete(CustomerPersonCompanyLink, { person: fixture.personId })
    await setup.execute('update customer_people set company_entity_id = ? where entity_id = ?', [fixture.companyIds[1], fixture.personId])
    const unlink = createUnlink(fixture, true)
    const result = await withConcurrentWrite(fixture, unlink.execute, async (blocker) => {
      await blocker.execute('update customer_people set company_entity_id = ? where entity_id = ?', [fixture.companyIds[0], fixture.personId])
    })
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 404 })
    const profile = await orm.em.fork().findOneOrFail(CustomerPersonProfile, { entity: fixture.personId }, { populate: ['company'] })
    expect(profile.company?.id).toBe(fixture.companyIds[0])
  }, 30_000)
})
