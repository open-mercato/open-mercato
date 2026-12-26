/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, type CommandExecuteResult, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import * as customerEntities from '../../data/entities'
import { CustomerAddress, CustomerEntity } from '../../data/entities'
import { ADDRESS_OWNER_CHANGED_ERROR_CODE } from '../../data/validators'
import '../addresses'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
  emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>
type Fixture = { tenantId: string; organizationId: string; ownerId: string; otherId: string; addressId: string }
type StoredAddress = { entityId: string; city: string | null }

describeWithPostgres('customers.addresses.update with an expected owner on real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'address_owner', POSTGRES_USER: 'address_owner', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'address_owner',
      user: 'address_owner',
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
      tenantId: randomUUID(), organizationId: randomUUID(), ownerId: randomUUID(), otherId: randomUUID(), addressId: randomUUID(),
    }
    const em = orm.em.fork()
    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const owner = em.create(CustomerEntity, { ...scope, id: fixture.ownerId, kind: 'company', displayName: 'Owner' })
    em.create(CustomerEntity, { ...scope, id: fixture.otherId, kind: 'company', displayName: 'Other' })
    em.create(CustomerAddress, { ...scope, id: fixture.addressId, entity: owner, addressLine1: '1 High Street', city: 'Leeds', isPrimary: false })
    await em.flush()
    return fixture
  }

  function updateAddress(fixture: Fixture, input: Record<string, unknown>): Promise<CommandExecuteResult<unknown>> {
    const context = {
      auth: { sub: randomUUID(), tenantId: fixture.tenantId, orgId: fixture.organizationId, roles: [] },
      selectedOrganizationId: fixture.organizationId,
      organizationIds: [fixture.organizationId],
      container: {
        hasRegistration: (name: string) => name === 'em' || name === 'dataEngine' || name === 'tenantEncryptionService',
        resolve: (name: string) => {
          if (name === 'em') return orm.em.fork()
          if (name === 'dataEngine') return {}
          if (name === 'tenantEncryptionService') return undefined
          throw new Error(`[internal] Unexpected service ${name}`)
        },
      },
    } as unknown as CommandRuntimeContext
    return new CommandBus().execute('customers.addresses.update', {
      input: { id: fixture.addressId, tenantId: fixture.tenantId, organizationId: fixture.organizationId, ...input },
      ctx: context,
    })
  }

  async function readAddress(fixture: Fixture): Promise<StoredAddress> {
    const rows = await orm.em.fork().execute<Array<{ entity_id: string; city: string | null }>>(
      'select entity_id, city from customer_addresses where id = ?',
      [fixture.addressId],
    )
    return { entityId: rows[0].entity_id, city: rows[0].city }
  }

  async function waitUntilBlockedBy(blockerPid: number, pending: Promise<unknown>): Promise<void> {
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    const observer = orm.em.fork()
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const rows = await observer.execute<Array<{ waiting: number }>>(
        `select count(*)::int as waiting from pg_stat_activity
         where ? = any(pg_blocking_pids(pid)) and query ilike '%customer_addresses%'`,
        [blockerPid],
      )
      if (rows[0].waiting > 0) return
      if (settled) throw new Error('[internal] The update finished without waiting for the address row')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('[internal] The update never waited for the address row')
  }

  async function updateWhileRowIsMoved(fixture: Fixture, input: Record<string, unknown>): Promise<PromiseSettledResult<CommandExecuteResult<unknown>>> {
    const mover = orm.em.fork()
    let pending: Promise<CommandExecuteResult<unknown>> | undefined
    await mover.begin()
    try {
      await mover.execute('update customer_addresses set entity_id = ? where id = ?', [fixture.otherId, fixture.addressId])
      const [{ pid }] = await mover.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      pending = updateAddress(fixture, input)
      const settled = Promise.allSettled([pending])
      await waitUntilBlockedBy(pid, pending)
      await mover.commit()
      return (await settled)[0]
    } finally {
      if (mover.isInTransaction()) await mover.rollback()
      if (pending) await Promise.allSettled([pending])
    }
  }

  it('rejects the update with the owner-changed conflict when the row moves while the update waits for it', async () => {
    const fixture = await createFixture()

    const result = await updateWhileRowIsMoved(fixture, { expectedEntityId: fixture.ownerId, city: 'London' })

    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') {
      expect(result.reason).toMatchObject({ status: 409, body: { code: ADDRESS_OWNER_CHANGED_ERROR_CODE } })
    }
    expect(await readAddress(fixture)).toEqual({ entityId: fixture.otherId, city: 'Leeds' })
  }, 30_000)

  it('rejects the update when the row already belongs to another customer', async () => {
    const fixture = await createFixture()
    await orm.em.fork().execute('update customer_addresses set entity_id = ? where id = ?', [fixture.otherId, fixture.addressId])

    await expect(updateAddress(fixture, { expectedEntityId: fixture.ownerId, city: 'London' }))
      .rejects.toMatchObject({ status: 409, body: { code: ADDRESS_OWNER_CHANGED_ERROR_CODE } })
    expect(await readAddress(fixture)).toEqual({ entityId: fixture.otherId, city: 'Leeds' })
  }, 30_000)

  it('applies the update when the row still belongs to the expected customer', async () => {
    const fixture = await createFixture()

    await updateAddress(fixture, { expectedEntityId: fixture.ownerId, city: 'London' })

    expect(await readAddress(fixture)).toEqual({ entityId: fixture.ownerId, city: 'London' })
  }, 30_000)

  it('keeps the update without an expected owner unchanged: it writes the row wherever it moved', async () => {
    const fixture = await createFixture()

    const result = await updateWhileRowIsMoved(fixture, { city: 'London' })

    if (result.status === 'rejected') throw result.reason
    expect(await readAddress(fixture)).toEqual({ entityId: fixture.otherId, city: 'London' })
  }, 30_000)
})
