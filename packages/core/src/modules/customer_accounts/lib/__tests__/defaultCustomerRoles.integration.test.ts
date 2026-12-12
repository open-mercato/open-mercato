import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { Tenant, Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerRole, CustomerRoleAcl, CustomerUser, CustomerUserAcl, CustomerUserRole } from '../../data/entities'
import { Migration20261207120000_customer_accounts } from '../../migrations/Migration20261207120000_customer_accounts'
import { CustomerRbacService } from '../../services/customerRbacService'
import { setup } from '../../setup'
import { syncDefaultCustomerRoleAcls } from '../customerRoleAclSync'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const modules = [{
  id: 'example',
  setup: {
    defaultCustomerRoleFeatures: {
      buyer: ['portal.example.view'],
      constructor: ['portal.example.custom'],
    },
  },
}]

describeWithPostgres('default customer roles by organization', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'roles_test', POSTGRES_USER: 'roles_test', POSTGRES_PASSWORD: 'roles_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [Tenant, Organization, CustomerRole, CustomerRoleAcl, CustomerUser, CustomerUserAcl, CustomerUserRole],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'roles_test',
      user: 'roles_test',
      password: 'roles_test',
    })
    await orm.schema.create()
    registerModules(modules)
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  async function createOrganizations(prefix: string) {
    const em = orm.em.fork()
    const tenant = em.create(Tenant, { name: prefix })
    const first = em.create(Organization, { tenant, name: `${prefix} First` })
    const second = em.create(Organization, { tenant, name: `${prefix} Second` })
    await em.flush()
    return {
      em,
      first: { tenantId: tenant.id, organizationId: first.id },
      second: { tenantId: tenant.id, organizationId: second.id },
    }
  }

  it('provisions all defaults for a new organization and keeps edits across retries', async () => {
    const { em, first, second } = await createOrganizations('Setup')
    const onTenantCreated = setup.onTenantCreated!
    const onOrganizationCreated = setup.onOrganizationCreated!
    const setupContext = { ...second, container: {} as Parameters<typeof onOrganizationCreated>[0]['container'] }
    await onTenantCreated({ em, ...first })
    await Promise.all([
      onOrganizationCreated({ em: em.fork(), ...setupContext }),
      onOrganizationCreated({ em: em.fork(), ...setupContext }),
    ])

    const roles = await em.find(CustomerRole, second)
    expect(roles.map((role) => role.name).sort()).toEqual(['Buyer', 'Portal Admin', 'Viewer'])
    const buyer = await em.findOneOrFail(CustomerRole, { ...second, isDefault: true })
    expect(buyer.slug).toBe(`buyer:${second.organizationId}`)
    expect(await em.findOneOrFail(CustomerRole, { ...first, isDefault: true })).toMatchObject({ slug: 'buyer' })
    const acl = await em.findOneOrFail(CustomerRoleAcl, { tenantId: second.tenantId, role: buyer.id })
    expect(acl.featuresJson).toContain('portal.example.view')
    expect(acl.featuresJson).not.toContain('portal.example.custom')

    buyer.isDefault = false
    acl.featuresJson = ['portal.custom.view']
    await em.flush()
    await onOrganizationCreated({ em: em.fork(), ...setupContext })
    expect(await em.count(CustomerRole, { ...second, isDefault: true })).toBe(0)
    expect(await em.findOneOrFail(CustomerRoleAcl, { tenantId: second.tenantId, role: buyer.id })).toMatchObject({
      featuresJson: ['portal.custom.view'],
    })
  })

  it('backfills missing roles while preserving existing assignments and ACLs', async () => {
    const { em, first, second } = await createOrganizations('Upgrade')
    const legacy = em.create(CustomerRole, {
      ...first, slug: 'buyer', name: 'Buyer', isDefault: true, isSystem: true,
    })
    const editedAcl = em.create(CustomerRoleAcl, {
      tenantId: first.tenantId, role: legacy, featuresJson: ['portal.custom.view'],
    })
    const customer = em.create(CustomerUser, {
      ...second, email: 'legacy@example.test', emailHash: 'legacy', displayName: 'Existing buyer',
    })
    em.create(CustomerUserRole, { user: customer, role: legacy })
    const localViewer = em.create(CustomerRole, { ...second, slug: 'viewer', name: 'Edited viewer' })
    const viewerAcl = em.create(CustomerRoleAcl, {
      tenantId: second.tenantId, role: localViewer, featuresJson: ['portal.custom.viewer'],
    })
    const editedCustomer = em.create(CustomerUser, {
      ...second, email: 'edited@example.test', emailHash: 'edited', displayName: 'Assigned viewer',
    })
    em.create(CustomerUserRole, { user: editedCustomer, role: legacy })
    em.create(CustomerUserRole, { user: editedCustomer, role: localViewer })
    await em.flush()
    const migration = new Migration20261207120000_customer_accounts(orm.em.getDriver(), orm.config)
    migration.up()
    for (const sql of migration.getQueries()) {
      await em.execute(sql)
      await em.execute(sql)
    }
    em.clear()

    const roles = await em.find(CustomerRole, second)
    expect(roles.map((role) => role.name).sort()).toEqual(['Buyer', 'Edited viewer', 'Portal Admin'])
    const buyer = await em.findOneOrFail(CustomerRole, { ...second, isDefault: true })
    expect(await em.findOneOrFail(CustomerUserRole, { user: customer.id, role: legacy.id })).toBeDefined()
    expect(await em.count(CustomerUserRole, { user: customer.id, role: buyer.id })).toBe(0)
    expect(await em.findOneOrFail(CustomerRoleAcl, editedAcl.id)).toMatchObject({ featuresJson: ['portal.custom.view'] })
    expect(await em.findOneOrFail(CustomerRoleAcl, viewerAcl.id)).toMatchObject({ featuresJson: ['portal.custom.viewer'] })

    const rbac = new CustomerRbacService(em)
    expect(await rbac.loadAcl(customer.id, second)).toEqual({ features: [], isPortalAdmin: false })
    expect(await rbac.loadAcl(editedCustomer.id, second)).toEqual({
      features: ['portal.custom.viewer'],
      isPortalAdmin: false,
    })

    await syncDefaultCustomerRoleAcls(em, second.tenantId, modules)
    const buyerAcl = await em.findOneOrFail(CustomerRoleAcl, { tenantId: second.tenantId, role: buyer.id })
    expect(buyerAcl.featuresJson).toEqual(expect.arrayContaining(['portal.orders.view', 'portal.example.view']))
    expect(await rbac.loadAcl(customer.id, second)).toEqual({ features: [], isPortalAdmin: false })
  })

  it('synchronizes grants only in the requested tenant and organization', async () => {
    const { em, first, second } = await createOrganizations('Scoped sync')
    const { first: otherTenant } = await createOrganizations('Other tenant')
    for (const scope of [first, second, otherTenant]) {
      await setup.onTenantCreated!({ em, ...scope })
    }

    await syncDefaultCustomerRoleAcls(em, second.tenantId, [{
      id: 'scope-check',
      setup: { defaultCustomerRoleFeatures: { buyer: ['portal.example.scoped'] } },
    }], second.organizationId)
    em.clear()

    for (const scope of [first, second, otherTenant]) {
      const buyer = await em.findOneOrFail(CustomerRole, { ...scope, isDefault: true })
      const acl = await em.findOneOrFail(CustomerRoleAcl, { tenantId: scope.tenantId, role: buyer.id })
      expect(acl.isPortalAdmin).toBe(false)
      expect(acl.featuresJson?.includes('portal.example.scoped')).toBe(scope === second)
    }
  })
})
