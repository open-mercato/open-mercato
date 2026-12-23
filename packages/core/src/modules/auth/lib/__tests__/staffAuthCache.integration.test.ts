import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { Role, RoleAcl, Session, User, UserAcl, UserRole } from '../../data/entities'
import { AuthService } from '../../services/authService'
import { RbacService } from '../../services/rbacService'
import { resolveCanonicalStaffAuthContext } from '../sessionIntegrity'
import { invalidateStaffAuth } from '../staffAuthCache'

const postgresTest = process.env.OM_PG_INTEGRATION === '1' ? it : it.skip

postgresTest('reuses staff grants across request managers but honors invalidation and revocation immediately', async () => {
  const { GenericContainer, Wait } = await import('testcontainers')
  const password = randomUUID()
  const postgres = await new GenericContainer('postgres:16')
    .withEnvironment({ POSTGRES_PASSWORD: password })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start()
  const previous = process.env.OM_STAFF_AUTH_TTL_MS
  let close: (() => Promise<void>) | undefined
  try {
    process.env.OM_STAFF_AUTH_TTL_MS = '30000'
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      user: 'postgres',
      password,
      dbName: 'postgres',
      entities: [Tenant, Organization, User, Session, Role, UserRole, UserAcl, RoleAcl],
    })
    close = () => orm.close(true)
    await orm.schema.create()
    const setup = orm.em.fork()
    const createdAt = new Date()
    const tenantId = randomUUID()
    const tenant = setup.create(Tenant, { id: tenantId, createdAt, updatedAt: createdAt, isActive: true, name: 'Test' })
    const user = setup.create(User, { tenantId, createdAt, isConfirmed: true, email: 'staff@example.test' })
    const role = setup.create(Role, { tenantId, createdAt, minActiveHolders: 0, name: 'staff' })
    const link = setup.create(UserRole, { user, role, createdAt })
    const session = setup.create(Session, { user, createdAt, token: randomUUID(), expiresAt: new Date(Date.now() + 60_000) })
    const other = setup.create(Session, { user, createdAt, token: randomUUID(), expiresAt: session.expiresAt })
    await setup.persist([tenant, user, role, link, session, other]).flush()
    const claims = { sub: user.id, sid: session.id, tenantId, orgId: null, roles: [] }
    const token = randomUUID()
    const resolve = (jwt = token) => resolveCanonicalStaffAuthContext(setup.fork(), claims, undefined, jwt)

    expect((await resolve())?.roles).toEqual(['staff'])
    await setup.nativeDelete(UserRole, { id: link.id })
    expect((await resolve())?.roles).toEqual(['staff'])
    expect((await resolve(randomUUID()))?.roles).toEqual([])
    await new RbacService(setup.fork()).invalidateUserCache(user.id)
    expect((await resolve())?.roles).toEqual([])

    await setup.nativeUpdate(Tenant, { id: tenantId }, { isActive: false })
    expect(await resolve()).toBeNull()
    await setup.nativeUpdate(Tenant, { id: tenantId }, { isActive: true })
    expect(await resolve()).toBeTruthy()
    await setup.nativeDelete(Session, { id: session.id })
    expect(await resolve()).toBeNull()
    const otherToken = randomUUID()
    const resolveOther = () => resolveCanonicalStaffAuthContext(setup.fork(), { ...claims, sid: other.id }, undefined, otherToken)
    expect(await resolveOther()).toBeTruthy()
    await new AuthService(setup.fork()).deleteAllUserSessions(user.id)
    expect(await resolveOther()).toBeNull()
  } finally {
    invalidateStaffAuth()
    if (previous === undefined) delete process.env.OM_STAFF_AUTH_TTL_MS
    else process.env.OM_STAFF_AUTH_TTL_MS = previous
    await close?.()
    await postgres.stop()
  }
}, 120_000)
