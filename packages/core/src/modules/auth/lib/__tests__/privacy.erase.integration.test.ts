/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { EmailChangeRequest, LoginToken, Role, RoleAcl, Session, User, UserAcl, UserRole } from '../../data/entities'
import { createAuthPrivacyHandler } from '../privacy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('privacy root locking against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init<PostgreSqlDriver>>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'privacy_erase_test',
        POSTGRES_USER: 'privacy_erase_test',
        POSTGRES_PASSWORD: 'privacy_erase_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'privacy_erase_test',
      user: 'privacy_erase_test',
      password: 'privacy_erase_test',
      entities: [ApiKey, EmailChangeRequest, LoginToken, Role, RoleAcl, Session, User, UserAcl, UserRole],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  it('lets just one of two active protected-role holders lock their account', async () => {
    const setup = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const role = setup.create(Role, { name: 'admin', tenantId: scope.tenantId, minActiveHolders: 1 })
    const owners = ['first', 'second'].map((name) =>
      setup.create(User, { ...scope, email: `${name}@example.test` }),
    )
    for (const owner of owners) {
      setup.create(UserRole, { role, user: owner })
      setup.create(LoginToken, {
        user: owner,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        token: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
        expiresAt: new Date(Date.now() + 60_000),
        usedAt: null,
        embedded: false,
        createdAt: new Date(),
      })
    }
    await setup.flush()

    const gate = orm.em.fork()
    const observer = orm.em.fork()
    await gate.begin()
    await gate.execute('select id from roles where id = ? for update', [role.id])
    const contenders = owners.map(async (owner) => {
      const handler = createAuthPrivacyHandler(orm.em.fork())
      return handler.lockSubject!(
        { scope, subject: { kind: 'auth:user', id: owner.id }, lookup: {} },
        { runId: randomUUID(), receiptId: randomUUID(), leaseToken: randomUUID() },
      )
    })

    for (const contender of contenders) void contender.catch(() => undefined)

    try {
      const deadline = Date.now() + 5_000
      let waiters = 0
      while (Date.now() < deadline) {
        const [activity] = await observer.execute<Array<{ count: number }>>(
          "select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike '%from%roles%for update%'",
        )
        waiters = activity.count
        if (waiters === contenders.length) break
        await delay(25)
      }
      expect(waiters).toBe(contenders.length)
      await gate.commit()
      const results = await Promise.all(contenders)
      expect(results.filter((result) => result.locked)).toHaveLength(1)
      expect(results.find((result) => !result.locked)?.blockers).toEqual([
        expect.objectContaining({ reason: 'protected_role_floor' }),
      ])
      expect(await observer.count(User, { tenantId: scope.tenantId, isConfirmed: true })).toBe(1)
      expect(await observer.count(LoginToken, { tenantId: scope.tenantId })).toBe(1)
    } finally {
      if (gate.isInTransaction()) await gate.rollback()
      await Promise.allSettled(contenders)
    }
  }, 15_000)
})
