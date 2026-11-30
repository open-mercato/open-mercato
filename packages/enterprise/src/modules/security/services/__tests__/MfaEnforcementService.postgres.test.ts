import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { EnforcementScope, MfaEnforcementPolicy, UserMfaMethod } from '../../data/entities'
import { MfaEnforcementService } from '../MfaEnforcementService'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('MfaEnforcementService on PostgreSQL', () => {
  let postgres: StartedTestContainer
  let orm: Awaited<ReturnType<typeof MikroORM.init<PostgreSqlDriver>>>
  let userId: string
  let tenantId: string
  let organizationId: string
  let schemaCreated = false

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:17-alpine')
      .withEnvironment({ POSTGRES_USER: 'mfa_test', POSTGRES_PASSWORD: 'mfa_test', POSTGRES_DB: 'mfa_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .withStartupTimeout(60_000)
      .start()
    orm = await MikroORM.init({
      entities: [User, MfaEnforcementPolicy, UserMfaMethod],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      user: 'mfa_test',
      password: 'mfa_test',
      dbName: 'mfa_test',
    })
    await orm.schema.create()
    schemaCreated = true
  }, 90_000)

  beforeEach(async () => {
    userId = randomUUID()
    tenantId = randomUUID()
    organizationId = randomUUID()
    const em = orm.em.fork()
    em.persist(em.create(User, {
      id: userId,
      tenantId,
      organizationId,
      email: userId + '@example.test',
      isConfirmed: true,
      createdAt: new Date(),
    }))
    await em.flush()
  })

  afterEach(async () => {
    if (!schemaCreated) return
    const em = orm.em.fork()
    await em.nativeDelete(MfaEnforcementPolicy, { enforcedBy: userId })
    await em.nativeDelete(UserMfaMethod, { userId })
    await em.nativeDelete(User, { id: userId })
  })

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  test('reads current scoped enrollment and policy in one PostgreSQL statement', async () => {
    const em = orm.em.fork()
    const enforcement = new MfaEnforcementService(em)
    const deadline = new Date('2026-11-15T00:00:00Z')
    const now = new Date()
    const policyFields = { enforcedBy: userId, isEnforced: true, enforcementDeadline: deadline, createdAt: now, updatedAt: now }

    await expect(enforcement.checkUserCompliance(userId)).resolves.toEqual({ compliant: true, enforced: false })
    em.persist(em.create(MfaEnforcementPolicy, { ...policyFields, scope: EnforcementScope.PLATFORM, allowedMethods: [] }))
    const tenantPolicy = em.create(MfaEnforcementPolicy, {
      ...policyFields, scope: EnforcementScope.TENANT, tenantId, allowedMethods: ['passkey'],
    })
    const organizationPolicy = em.create(MfaEnforcementPolicy, {
      ...policyFields, scope: EnforcementScope.ORGANISATION, tenantId, organizationId, isEnforced: false,
    })
    const method = em.create(UserMfaMethod, { userId, tenantId, organizationId, type: 'totp', createdAt: now, updatedAt: now })
    em.persist([tenantPolicy, organizationPolicy, method])
    await em.flush()
    await expect(enforcement.checkUserCompliance(userId)).resolves.toEqual({ compliant: true, enforced: false })

    organizationPolicy.deletedAt = now
    await em.flush()
    const denied = { compliant: false, enforced: true, deadline }
    const admitted = { compliant: true, enforced: true, deadline }
    await expect(enforcement.checkUserCompliance(userId)).resolves.toEqual(denied)

    method.type = 'passkey'
    await em.flush()
    const debug = jest.spyOn(orm.config.getLogger(), 'logQuery')
    try {
      await expect(enforcement.checkUserCompliance(userId)).resolves.toEqual(admitted)
      expect(debug).toHaveBeenCalledTimes(1)
    } finally {
      debug.mockRestore()
    }

    tenantPolicy.deletedAt = now
    method.type = 'totp'
    await em.flush()
    await expect(enforcement.checkUserCompliance(userId)).resolves.toEqual(admitted)

    method.isActive = false
    await em.flush()
    await expect(enforcement.checkUserCompliance(userId)).resolves.toEqual(denied)
    await expect(enforcement.checkUserCompliance(randomUUID())).rejects.toMatchObject({ statusCode: 404 })
  })

  test('organization and tenant policies apply only to accounts within their scope', async () => {
    const em = orm.em.fork()
    const enforcement = new MfaEnforcementService(em)
    const otherUserId = randomUUID()
    const otherTenantId = randomUUID()
    const otherOrganizationId = randomUUID()
    const otherOrganizationInSameTenant = randomUUID()
    const now = new Date()
    const deadline = new Date('2026-11-15T00:00:00Z')
    const policyFields = { enforcedBy: userId, isEnforced: true, enforcementDeadline: deadline, createdAt: now, updatedAt: now }
    try {
      em.persist([
        em.create(User, {
          id: otherUserId, email: `${otherUserId}@example.test`, tenantId: otherTenantId,
          organizationId: otherOrganizationId, isConfirmed: true, createdAt: now,
        }),
        em.create(MfaEnforcementPolicy, {
          ...policyFields, scope: EnforcementScope.ORGANISATION, tenantId,
          organizationId: otherOrganizationInSameTenant,
        }),
        em.create(MfaEnforcementPolicy, {
          ...policyFields, scope: EnforcementScope.ORGANISATION, tenantId: otherTenantId,
          organizationId: otherOrganizationId, isEnforced: false,
        }),
        em.create(MfaEnforcementPolicy, { ...policyFields, scope: EnforcementScope.TENANT, tenantId: otherTenantId }),
      ])
      await em.flush()
      await expect(enforcement.checkUserCompliance(userId)).resolves.toEqual({ compliant: true, enforced: false })
      await expect(enforcement.checkUserCompliance(otherUserId)).resolves.toEqual({ compliant: true, enforced: false })

      await em.nativeDelete(MfaEnforcementPolicy, {
        scope: EnforcementScope.ORGANISATION, tenantId: otherTenantId, organizationId: otherOrganizationId,
      })
      await expect(enforcement.checkUserCompliance(otherUserId)).resolves.toEqual({ compliant: false, enforced: true, deadline })
      await expect(enforcement.checkUserCompliance(userId)).resolves.toEqual({ compliant: true, enforced: false })
    } finally {
      await orm.em.fork().nativeDelete(User, { id: otherUserId })
    }
  })

  test('a stored tenantless account remains unenforced when a platform policy exists', async () => {
    const em = orm.em.fork()
    await em.nativeUpdate(User, { id: userId }, { tenantId: null, organizationId: null })
    em.persist(em.create(MfaEnforcementPolicy, {
      scope: EnforcementScope.PLATFORM, isEnforced: true, enforcedBy: userId,
      createdAt: new Date(), updatedAt: new Date(),
    }))
    await em.flush()

    await expect(new MfaEnforcementService(em).checkUserCompliance(userId))
      .resolves.toEqual({ compliant: true, enforced: false })
  })
})
