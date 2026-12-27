/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Notification, NotificationTypeOverride } from '../data/entities'
import { createNotificationService } from '../lib/notificationService'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('notification recipient scope against PostgreSQL', () => {
  const statements: string[] = []
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'notifications', POSTGRES_USER: 'notifications', POSTGRES_PASSWORD: 'notifications' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      debug: ['query'],
      logger: (statement) => statements.push(statement),
      entities: [Notification, NotificationTypeOverride, User, Role, UserRole, UserAcl, RoleAcl],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'notifications',
      user: 'notifications',
      password: 'notifications',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('persists only eligible recipients and batches role authorization reads', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const em = orm.em.fork()
    const tenantId = randomUUID()
    const foreignTenantId = randomUUID()
    const organizationId = randomUUID()
    const parentId = randomUUID()
    const otherOrgId = randomUUID()
    const role = em.create(Role, { tenantId, name: 'notification-recipients' })
    const globalRole = em.create(Role, { tenantId, name: 'global-notification-recipients' })
    const feature = 'test.notifications.receive'
    const createUser = (name: string, userTenantId: string, homeOrgId: string) =>
      em.create(User, { email: `${name}@example.test`, tenantId: userTenantId, organizationId: homeOrgId })
    const local = createUser('local', tenantId, organizationId)
    const ancestor = createUser('ancestor', tenantId, parentId)
    const global = createUser('global', tenantId, otherOrgId)
    const denied = createUser('denied', tenantId, otherOrgId)
    const foreign = createUser('foreign', foreignTenantId, otherOrgId)
    em.create(RoleAcl, { tenantId, role, organizationsJson: [parentId], featuresJson: [feature] })
    em.create(RoleAcl, { tenantId, role: globalRole, organizationsJson: null, featuresJson: [feature] })
    em.create(UserAcl, { tenantId, user: denied, organizationsJson: [otherOrgId], featuresJson: [feature] })
    for (const user of [local, ancestor, global, denied, foreign]) em.create(UserRole, { user, role })
    em.create(UserRole, { user: global, role: globalRole })
    await em.flush()

    const rbac = new RbacService(em, undefined, { resolveAncestorIds: async () => [parentId] })
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const container = { resolve: (name: string) => name === 'rbacService' ? rbac : undefined }
    const service = createNotificationService({ em, eventBus, container })
    const containerless = createNotificationService({ em, eventBus })
    const scope = { tenantId, organizationId }
    const persistedRecipients = async (type: string) => {
      const rows = await orm?.em.fork().find(Notification, { tenantId, organizationId, type })
      return rows?.map((row) => row.recipientUserId).sort()
    }

    statements.length = 0
    await service.createForRole({ type: 'test.role', title: 'Role', roleId: role.id }, scope)
    const aclReads = statements.filter((statement) => /select.*"(?:users|user_acls|user_roles|role_acls)"/i.test(statement))
    expect(aclReads).toHaveLength(4)
    expect(await persistedRecipients('test.role')).toEqual([local.id, ancestor.id, global.id].sort())

    await containerless.createForRole({ type: 'test.role-containerless', title: 'Role', roleId: role.id }, scope)
    expect(await persistedRecipients('test.role-containerless')).toEqual([local.id])

    const featureInput = { title: 'Feature', requiredFeature: feature }
    await service.createForFeature({ ...featureInput, type: 'test.feature-default' }, scope)
    expect(await persistedRecipients('test.feature-default')).toEqual([local.id, ancestor.id, global.id].sort())
    await service.createForFeature({
      ...featureInput, type: 'test.feature-tenant', restrictRecipientsToOrganization: false,
    }, scope)
    expect(await persistedRecipients('test.feature-tenant')).toEqual([local.id, ancestor.id, global.id, denied.id].sort())
    await containerless.createForFeature({ ...featureInput, type: 'test.feature-containerless' }, scope)
    expect(await persistedRecipients('test.feature-containerless')).toEqual([])
  }, 30_000)

  it('delivers default organization-scoped fan-out across multiple authorization batches', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const em = orm.em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const otherOrgId = randomUUID()
    const feature = 'test.notifications.large_fanout'
    const otherRole = em.create(Role, { tenantId, name: 'other-organization' })
    em.create(RoleAcl, { tenantId, role: otherRole, organizationsJson: [otherOrgId], featuresJson: [feature] })
    for (let index = 0; index < 201; index++) {
      const user = em.create(User, { email: `candidate-${index}@example.test`, tenantId, organizationId: otherOrgId })
      em.create(UserRole, { user, role: otherRole })
    }

    const allowed = em.create(User, { email: 'allowed@example.test', tenantId, organizationId })
    em.create(UserAcl, { tenantId, user: allowed, organizationsJson: [organizationId], featuresJson: [feature] })
    const restrictedAdminRole = em.create(Role, { tenantId, name: 'selected-organization-admin' })
    em.create(RoleAcl, { tenantId, role: restrictedAdminRole, organizationsJson: [organizationId], isSuperAdmin: true })
    const restrictedAdmin = em.create(User, { email: 'restricted-admin@example.test', tenantId, organizationId })
    em.create(UserRole, { user: restrictedAdmin, role: restrictedAdminRole })
    const overriddenAdmin = em.create(User, { email: 'overridden-admin@example.test', tenantId, organizationId })
    em.create(UserRole, { user: overriddenAdmin, role: restrictedAdminRole })
    em.create(UserAcl, { tenantId, user: overriddenAdmin, organizationsJson: [organizationId], featuresJson: [] })
    await em.flush()

    const rbac = new RbacService(em)
    const service = createNotificationService({
      em,
      eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
      container: { resolve: (name: string) => name === 'rbacService' ? rbac : undefined },
    })
    const type = 'test.feature-large-fanout'

    statements.length = 0
    await service.createForFeature({ type, title: 'Scoped feature fan-out', requiredFeature: feature }, { tenantId, organizationId })
    const ownershipReads = statements.filter((statement) => /select.*from "users"/i.test(statement))
    expect(ownershipReads).toHaveLength(2)
    const rows = await orm.em.fork().find(Notification, { tenantId, organizationId, type })
    expect(rows.map((row) => row.recipientUserId).sort()).toEqual([allowed.id, restrictedAdmin.id].sort())
  }, 30_000)

  it('never persists notifications for deactivated or deleted recipients (#13980)', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const em = orm.em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const feature = 'test.notifications.active_only'
    const role = em.create(Role, { tenantId, name: 'active-only-recipients' })
    em.create(RoleAcl, { tenantId, role, organizationsJson: null, featuresJson: [feature] })
    const active = em.create(User, { email: 'active@example.test', tenantId, organizationId })
    const inactive = em.create(User, { email: 'inactive@example.test', tenantId, organizationId, isConfirmed: false })
    const deleted = em.create(User, { email: 'deleted@example.test', tenantId, organizationId, deletedAt: new Date() })
    for (const user of [active, inactive, deleted]) em.create(UserRole, { user, role })
    em.create(UserAcl, { tenantId, user: inactive, organizationsJson: null, featuresJson: [feature] })
    await em.flush()

    const rbac = new RbacService(em)
    const service = createNotificationService({
      em,
      eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
      container: { resolve: (name: string) => name === 'rbacService' ? rbac : undefined },
    })
    const scope = { tenantId, organizationId }
    const persistedRecipients = async (type: string) => {
      const rows = await orm?.em.fork().find(Notification, { tenantId, organizationId, type })
      return rows?.map((row) => row.recipientUserId).sort()
    }

    await service.createForRole({ type: 'test.active.role', title: 'Role', roleId: role.id }, scope)
    expect(await persistedRecipients('test.active.role')).toEqual([active.id])

    await service.createForFeature({ type: 'test.active.feature', title: 'Feature', requiredFeature: feature }, scope)
    expect(await persistedRecipients('test.active.feature')).toEqual([active.id])

    await service.createBatch({ type: 'test.active.batch', title: 'Batch', recipientUserIds: [active.id, inactive.id] }, scope)
    expect(await persistedRecipients('test.active.batch')).toEqual([active.id])

    await expect(service.create({ type: 'test.active.single', title: 'Single', recipientUserId: inactive.id }, scope))
      .rejects.toMatchObject({ status: 404 })
    await expect(service.create({ type: 'test.active.single', title: 'Single', recipientUserId: deleted.id }, scope))
      .rejects.toMatchObject({ status: 404 })
    expect(await persistedRecipients('test.active.single')).toEqual([])

    await service.create({ type: 'test.active.single-control', title: 'Single', recipientUserId: active.id }, scope)
    expect(await persistedRecipients('test.active.single-control')).toEqual([active.id])
  }, 30_000)
})
