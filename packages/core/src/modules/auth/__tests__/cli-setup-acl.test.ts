/** @jest-environment node */
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { registerCliModules } from '@open-mercato/shared/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import cli from '@open-mercato/core/modules/auth/cli'
import { RoleAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { createTransactionalEntityManagerDouble } from '../../../test-utils/transactionalEntityManagerDouble'

// Register modules so that ensureDefaultRoleAcls can read defaultRoleFeatures
const testModules: Module[] = [
  { id: 'auth', setup: { defaultRoleFeatures: { admin: ['auth.*'] } } },
  { id: 'entities', setup: { defaultRoleFeatures: { admin: ['entities.*'] } } },
  { id: 'attachments', setup: { defaultRoleFeatures: { admin: ['attachments.*', 'attachments.view', 'attachments.manage'] } } },
  { id: 'query_index', setup: { defaultRoleFeatures: { admin: ['query_index.*'] } } },
  { id: 'configs', setup: { defaultRoleFeatures: { admin: ['configs.system_status.view', 'configs.cache.view', 'configs.cache.manage', 'configs.manage'] } } },
  { id: 'directory', setup: { defaultRoleFeatures: { superadmin: ['directory.tenants.*'], admin: ['directory.organizations.view', 'directory.organizations.manage'] } } },
  { id: 'notifications', setup: { defaultRoleFeatures: { superadmin: ['notifications.*'], admin: ['notifications.*'], employee: ['notifications.view'] } } },
  { id: 'customers', setup: { defaultRoleFeatures: { admin: ['customers.*', 'customers.people.view', 'customers.people.manage', 'customers.companies.view', 'customers.companies.manage', 'customers.deals.view', 'customers.deals.manage'], employee: ['customers.*', 'customers.people.view', 'customers.people.manage', 'customers.companies.view', 'customers.companies.manage'] } } },
  { id: 'catalog', setup: { defaultRoleFeatures: { admin: ['catalog.*', 'catalog.variants.manage', 'catalog.pricing.manage'], employee: ['catalog.*', 'catalog.variants.manage', 'catalog.pricing.manage'] } } },
  { id: 'sales', setup: { defaultRoleFeatures: { admin: ['sales.*'], employee: ['sales.*'] } } },
  { id: 'dictionaries', setup: { defaultRoleFeatures: { admin: ['dictionaries.view', 'dictionaries.manage'], employee: ['dictionaries.view'] } } },
  { id: 'audit_logs', setup: { defaultRoleFeatures: { admin: ['audit_logs.*'], employee: ['audit_logs.undo_self'] } } },
  { id: 'dashboards', setup: { defaultRoleFeatures: { admin: ['dashboards.*', 'dashboards.admin.assign-widgets'], employee: ['dashboards.view', 'dashboards.configure'] } } },
  { id: 'api_keys', setup: { defaultRoleFeatures: { admin: ['api_keys.*'] } } },
  { id: 'perspectives', setup: { defaultRoleFeatures: { admin: ['perspectives.use', 'perspectives.role_defaults'], employee: ['perspectives.use'] } } },
  { id: 'feature_toggles', setup: { defaultRoleFeatures: { admin: ['feature_toggles.*'] } } },
  { id: 'business_rules', setup: { defaultRoleFeatures: { admin: ['business_rules.*'] } } },
  { id: 'workflows', setup: { defaultRoleFeatures: { admin: ['workflows.*'] } } },
  { id: 'search', setup: { defaultRoleFeatures: { admin: ['search.*', 'vector.*'], employee: ['vector.*'] } } },
  { id: 'currencies', setup: { defaultRoleFeatures: { admin: ['currencies.*'] } } },
  { id: 'planner', setup: { defaultRoleFeatures: { admin: ['planner.*'], employee: ['planner.view'] } } },
  { id: 'resources', setup: { defaultRoleFeatures: { admin: ['resources.*'] } } },
  { id: 'staff', setup: { defaultRoleFeatures: { admin: ['staff.*', 'staff.leave_requests.manage'], employee: ['staff.leave_requests.send', 'staff.my_availability.view', 'staff.my_availability.manage', 'staff.my_leave_requests.view', 'staff.my_leave_requests.send'] } } },
  { id: 'translations', setup: { defaultRoleFeatures: { admin: ['translations.*'], employee: ['translations.view', 'translations.manage'] } } },
  { id: 'example', setup: { defaultRoleFeatures: { admin: ['example.*'], employee: ['example.*', 'example.widgets.*'] } } },
]
registerModules(testModules)
registerCliModules(testModules)

// Mock DI container and EM.
// persistedEntities mirrors every entity passed through em.persist(x).flush()
// so tests can assert against persisted payloads.
const persistedEntities: any[] = []
const findOne = jest.fn()
const findOneOrFail = jest.fn()
const create = jest.fn((entity: any, data: any) => {
  if (entity?.name === 'Tenant') return { id: 'tenant-1', ...data }
  if (entity?.name === 'Organization') return { id: 'org-1', ...data }
  return { ...data }
})
const find = jest.fn(async () => [])
const persist = jest.fn(function persist(this: any, entity: any) {
  persistedEntities.push(entity)
  return this
})
const flush = jest.fn(async () => {})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (_: string) => {
    const baseEm = { findOne, findOneOrFail, create, find, persist, flush, execute: async () => [] }
    return createTransactionalEntityManagerDouble(baseEm)
  } }),
}))

describe('auth CLI setup seeds ACLs', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('creates role ACL rows for superadmin/admin/employee', async () => {
    const setup = cli.find((c: any) => c.command === 'setup')!

    // Arrange mocks: roles exist
    findOne.mockImplementation(async (Entity: any, where: any) => {
      const roleKey = where?.seededKey ?? where?.name
      if (roleKey === 'superadmin') return { id: 'r-superadmin', name: 'superadmin', seededKey: 'superadmin' }
      if (roleKey === 'admin') return { id: 'r-admin', name: 'admin', seededKey: 'admin' }
      if (roleKey === 'employee') return { id: 'r-employee', name: 'employee', seededKey: 'employee' }
      return null
    })
    findOneOrFail.mockImplementation(async (_: any, where: any) => {
      const roleKey = where?.seededKey ?? where?.name
      return { id: 'role-' + roleKey, name: roleKey, seededKey: roleKey }
    })

    // Act
    await setup.run(['--orgName', 'Acme', '--email', 'root@acme.com', '--password', 'secret', '--skip-password-policy'])

    // Assert: persist() was called to create three RoleAcl rows with expected flags/features
    const calls = persistedEntities.slice()
    const roleAclCreates = calls.filter((row) => 'tenantId' in row && ('isSuperAdmin' in row || Array.isArray(row.featuresJson)))
    const superadminAcl = roleAclCreates.find((row) => row.isSuperAdmin === true)
    expect(superadminAcl).toBeDefined()
    expect(Array.isArray(superadminAcl?.featuresJson)).toBe(true)
    expect(superadminAcl?.featuresJson).toEqual(expect.arrayContaining(['directory.tenants.*']))

    const adminAcl = roleAclCreates.find((row) => Array.isArray(row.featuresJson) && row.featuresJson.includes('directory.organizations.manage'))
    expect(adminAcl).toBeDefined()
    expect(adminAcl?.featuresJson).toEqual(expect.arrayContaining([
      'auth.*',
      'entities.*',
      'attachments.*',
      'query_index.*',
      'vector.*',
      'catalog.*',
      'sales.*',
      'configs.system_status.view',
      'configs.cache.view',
      'configs.cache.manage',
      'configs.manage',
      'directory.organizations.manage',
      'directory.organizations.view',
      'notifications.*',
      'customers.*',
      'customers.people.view',
      'customers.people.manage',
      'customers.companies.view',
      'customers.companies.manage',
      'dictionaries.view',
      'dictionaries.manage',
      'example.*',
      'audit_logs.*',
      'dashboards.*',
      'dashboards.admin.assign-widgets',
      'api_keys.*',
      'perspectives.use',
      'perspectives.role_defaults',
      'translations.*',
    ]))
    expect(adminAcl?.featuresJson).not.toContain('directory.organizations.*')

    const employeeAcl = roleAclCreates.find((row) => Array.isArray(row.featuresJson) && row.featuresJson.includes('example.widgets.*'))
    expect(employeeAcl).toBeDefined()
    expect(employeeAcl?.featuresJson).toEqual(expect.arrayContaining([
      'customers.*',
      'customers.people.view',
      'customers.people.manage',
      'customers.companies.view',
      'customers.companies.manage',
      'vector.*',
      'catalog.*',
      'sales.*',
      'dictionaries.view',
      'example.*',
      'example.widgets.*',
      'dashboards.view',
      'dashboards.configure',
      'audit_logs.undo_self',
      'notifications.view',
      'perspectives.use',
      'translations.view',
      'translations.manage',
    ]))
    const roleAclLookups = findOne.mock.calls.filter(([entity]) => entity === RoleAcl)
    expect(roleAclLookups.length).toBeGreaterThan(0)
    expect(roleAclLookups.every(([, where]) => where.deletedAt === null)).toBe(true)
    const userRoleLookups = findOne.mock.calls.filter(([entity]) => entity === UserRole)
    expect(userRoleLookups.length).toBeGreaterThan(0)
    expect(userRoleLookups.every(([, where]) => where.deletedAt === null)).toBe(true)
  }, 20000)
})
