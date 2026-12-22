/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Notification, NotificationPreference, NotificationTypeOverride } from '../data/entities'
import { NOTIFICATION_SSE_EVENTS } from '../lib/events'
import { createNotificationService } from '../lib/notificationService'
import { createNotificationsPrivacyHandler } from '../lib/privacy'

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
      entities: [
        Notification, NotificationPreference, NotificationTypeOverride, User, Role, UserRole, UserAcl, RoleAcl, CustomerUser,
      ],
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

  describe('portal bell entries for customer users', () => {
    const type = 'test.portal'
    const content = { type, titleKey: 'test.portal.title', sourceModule: 'notifications' }

    async function seedCustomerUsers() {
      if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
      const em = orm.em.fork()
      const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
      const createCustomerUser = (overrides: Partial<CustomerUser> = {}) => {
        const id = randomUUID()
        return em.create(CustomerUser, {
          id, ...scope, email: `${id}@example.test`, emailHash: id, displayName: id, ...overrides,
        } as CustomerUser)
      }
      const users = {
        recipient: createCustomerUser(),
        otherRecipient: createCustomerUser(),
        foreignOrganization: createCustomerUser({ organizationId: randomUUID() }),
        foreignTenant: createCustomerUser({ tenantId: randomUUID() }),
        foreignTenantAndOrganization: createCustomerUser({ tenantId: randomUUID(), organizationId: randomUUID() }),
        deleted: createCustomerUser({ deletedAt: new Date() }),
        inactive: createCustomerUser({ isActive: false }),
      }
      const staff = em.create(User, { ...scope, email: `${randomUUID()}@example.test` })
      await em.flush()
      const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
      const service = createNotificationService({ em, eventBus })
      const recipientRows = async (recipientIds: string[]) =>
        orm!.em.fork().find(Notification, { recipientUserId: { $in: recipientIds } })
      return { em, scope, users: { ...users, staff }, eventBus, service, recipientRows }
    }

    it.each([
      'foreignOrganization',
      'foreignTenant',
      'foreignTenantAndOrganization',
      'deleted',
      'inactive',
      'staff',
    ] as const)('rejects a valid recipient mixed with a %s one before writing or announcing anything', async (kind) => {
      const { scope, users, eventBus, service, recipientRows } = await seedCustomerUsers()
      const recipientCustomerUserIds = [users.recipient.id, users[kind].id]

      await expect(
        service.createForCustomerUsers!({ ...content, recipientCustomerUserIds }, scope),
      ).rejects.toMatchObject({ status: 404 })

      expect(await recipientRows(recipientCustomerUserIds)).toEqual([])
      expect(eventBus.emit).not.toHaveBeenCalled()
    })

    it('writes one row per valid recipient and addresses the live events to them', async () => {
      const { scope, users, eventBus, service, recipientRows } = await seedCustomerUsers()
      const recipientCustomerUserIds = [users.recipient.id, users.otherRecipient.id]

      const created = await service.createForCustomerUsers!({ ...content, recipientCustomerUserIds }, scope)

      const rows = await recipientRows(recipientCustomerUserIds)
      expect(rows.map((row) => row.id).sort()).toEqual(created.map((row) => row.id).sort())
      expect(rows).toHaveLength(2)
      for (const row of rows) expect(row).toMatchObject({ ...scope, channels: ['in_app'], status: 'unread' })
      expect(eventBus.emit).toHaveBeenCalledWith(
        NOTIFICATION_SSE_EVENTS.BATCH_CREATED,
        expect.objectContaining({ ...scope, recipientUserIds: recipientCustomerUserIds, count: 2 }),
        expect.anything(),
      )
    })

    it('exports and erases only the requested customer user inside the requested scope', async () => {
      const { em, scope, users, service, recipientRows } = await seedCustomerUsers()
      await service.createForCustomerUsers!(
        {
          ...content,
          titleVariables: { guest: 'Ada' },
          recipientCustomerUserIds: [users.recipient.id, users.otherRecipient.id],
        },
        scope,
      )
      const handler = createNotificationsPrivacyHandler(em)
      const subject = { kind: 'customer_accounts:user', id: users.recipient.id }
      const request = { scope, subject, lookup: {} }

      const exported = await handler.exportSubject(request)
      expect(exported.sections).toEqual([
        { key: 'notifications', records: [expect.objectContaining({ titleVariables: { guest: 'Ada' } })] },
      ])

      for (const foreignScope of [
        { ...scope, organizationId: randomUUID() },
        { ...scope, tenantId: randomUUID() },
      ]) {
        const foreignRequest = { ...request, scope: foreignScope }
        expect((await handler.exportSubject(foreignRequest)).sections).toEqual([])
        expect((await handler.eraseSubject!(foreignRequest, { dryRun: false })).deleted).toBe(0)
      }
      expect(await recipientRows([users.recipient.id])).toHaveLength(1)

      expect((await handler.eraseSubject!(request, { dryRun: false })).deleted).toBe(1)
      expect(await recipientRows([users.recipient.id])).toEqual([])
      expect(await recipientRows([users.otherRecipient.id])).toHaveLength(1)
    })
  })
})
