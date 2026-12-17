import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Session, User } from '@open-mercato/core/modules/auth/data/entities'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { CustomerUser, CustomerUserSession } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const alreadyDeletedAt = new Date('2024-01-01T00:00:00Z')
const expiredAt = new Date('2024-02-01T00:00:00Z')

function createSessions(em: EntityManager, tenantId: string, expiresAt = new Date(Date.now() + 60_000)) {
  const organizationId = randomUUID()
  const user = em.create(User, { tenantId, organizationId, email: `${randomUUID()}@example.test` })
  const customer = em.create(CustomerUser, {
    tenantId, organizationId, email: `${randomUUID()}@example.test`, emailHash: randomUUID(), displayName: 'Fixture',
  })
  const staffSession = em.create(Session, { user, token: randomUUID(), expiresAt })
  const portalSession = em.create(CustomerUserSession, { user: customer, tokenHash: randomUUID(), expiresAt })
  const deletedSession = em.create(CustomerUserSession, {
    user: customer, tokenHash: randomUUID(), expiresAt: expiredAt, deletedAt: alreadyDeletedAt,
  })
  em.persist([staffSession, portalSession, deletedSession])
  return { customer, staffSession, portalSession, deletedSession }
}

describeWithPostgres('bulk session revocation against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'revocation_test', POSTGRES_USER: 'fixture', POSTGRES_PASSWORD: 'fixture' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'revocation_test',
      user: 'fixture',
      password: 'fixture',
      entities: [User, Session, CustomerUser, CustomerUserSession],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  beforeEach(async () => {
    await orm!.schema.clear()
  })

  it('revokes both stores by owning tenant, then clears the remaining installation sessions', async () => {
    const em = orm!.em.fork()
    const auth = new AuthService(em)
    const customer = new CustomerSessionService(em)
    const tenantId = randomUUID()
    const first = createSessions(em, tenantId)
    const second = createSessions(em, randomUUID(), expiredAt)
    const customerWithoutSession = em.create(CustomerUser, {
      tenantId,
      organizationId: randomUUID(),
      email: 'no-session@example.test',
      emailHash: randomUUID(),
      displayName: 'Fixture',
    })
    const tenantlessStaff = em.create(User, { email: 'tenantless@example.test' })
    em.persist([
      customerWithoutSession,
      em.create(Session, { user: tenantlessStaff, token: randomUUID(), expiresAt: expiredAt }),
    ])
    await em.flush()
    em.clear()

    await em.transactional(async (transaction) => {
      expect(await auth.deleteSessionsInScope(tenantId, transaction)).toBe(1)
      expect(await customer.revokeSessionsInScope(tenantId, transaction)).toBe(1)
    })

    expect(await em.count(Session, { id: first.staffSession.id })).toBe(0)
    expect(await em.count(Session, { id: second.staffSession.id })).toBe(1)
    const revokedSession = await em.findOneOrFail(CustomerUserSession, first.portalSession.id)
    const revokedUser = await em.findOneOrFail(CustomerUser, first.customer.id)
    expect(revokedUser.sessionsRevokedAt).toEqual(expect.any(Date))
    expect(revokedSession.deletedAt).toEqual(revokedUser.sessionsRevokedAt)
    expect((await em.findOneOrFail(CustomerUser, customerWithoutSession.id)).sessionsRevokedAt)
      .toEqual(revokedUser.sessionsRevokedAt)
    expect((await em.findOneOrFail(CustomerUserSession, first.deletedSession.id)).deletedAt).toEqual(alreadyDeletedAt)
    expect((await em.findOneOrFail(CustomerUserSession, second.portalSession.id)).deletedAt).toBeNull()
    expect((await em.findOneOrFail(CustomerUser, second.customer.id)).sessionsRevokedAt).toBeNull()
    em.clear()

    await em.transactional(async (transaction) => {
      expect(await auth.deleteSessionsInScope(null, transaction)).toBe(2)
      expect(await customer.revokeSessionsInScope(null, transaction)).toBe(1)
    })

    expect(await em.count(Session, {})).toBe(0)
    expect(await em.count(CustomerUserSession, { deletedAt: null })).toBe(0)
    expect((await em.findOneOrFail(CustomerUser, second.customer.id)).sessionsRevokedAt).toEqual(expect.any(Date))
    await em.transactional(async (transaction) => {
      expect(await auth.deleteSessionsInScope(null, transaction)).toBe(0)
      expect(await customer.revokeSessionsInScope(null, transaction)).toBe(0)
    })
  })

  it('rolls back staff deletion, portal deletion and the JWT cutoff together on failure', async () => {
    const em = orm!.em.fork()
    const auth = new AuthService(em)
    const customer = new CustomerSessionService(em)
    const tenantId = randomUUID()
    const fixture = createSessions(em, tenantId)
    await em.flush()
    em.clear()

    await expect(em.transactional(async (transaction) => {
      expect(await auth.deleteSessionsInScope(tenantId, transaction)).toBe(1)
      expect(await customer.revokeSessionsInScope(tenantId, transaction)).toBe(1)
      throw new Error('Fixture transaction failure')
    })).rejects.toThrow('Fixture transaction failure')

    expect(await em.count(Session, { id: fixture.staffSession.id })).toBe(1)
    expect((await em.findOneOrFail(CustomerUserSession, fixture.portalSession.id)).deletedAt).toBeNull()
    expect((await em.findOneOrFail(CustomerUser, fixture.customer.id)).sessionsRevokedAt).toBeNull()
  })
})
