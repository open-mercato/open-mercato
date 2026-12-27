/** @jest-environment node */
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { registerCliModules } from '@open-mercato/shared/modules/registry'
import type { Module, ModuleCli } from '@open-mercato/shared/modules/registry'
import cli, {
  DEFAULT_SYNC_ROLE_ACLS_CONCURRENCY,
  MAX_SYNC_ROLE_ACLS_CONCURRENCY,
  parseSyncRoleAclsArgs,
} from '@open-mercato/core/modules/auth/cli'
import {
  computeRoleAclSyncFingerprint,
  ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
  ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
  ROLE_ACL_SYNC_FINGERPRINT_VERSION,
} from '@open-mercato/core/modules/auth/lib/roleAclSyncFingerprint'
import { createTransactionalEntityManagerDouble } from '../../../test-utils/transactionalEntityManagerDouble'

const testModules: Module[] = [
  { id: 'auth', setup: { defaultRoleFeatures: { superadmin: ['auth.admin'], admin: ['auth.*'], employee: ['auth.view'] } } },
  { id: 'customers', setup: { defaultRoleFeatures: { admin: ['customers.*'], employee: ['customers.view'] } } },
  { id: 'reports', setup: { defaultRoleFeatures: { reports_viewer: ['reports.view'] } } },
  // A module whose feature is a PORTAL one — the half that used to be reachable
  // only at tenant bootstrap, so it never landed on roles that already existed.
  { id: 'staff', setup: { defaultCustomerRoleFeatures: { buyer: ['portal.time_reports.view'] } } },
  // The module that owns CustomerRole/CustomerRoleAcl. Its presence is what makes
  // the portal half of the sync runnable at all — see the disabled-module case below.
  { id: 'customer_accounts' },
]
registerModules(testModules)
registerCliModules(testModules)

function getSyncRoleAclsCommand(): ModuleCli {
  const command = cli.find((entry) => entry.command === 'sync-role-acls')
  if (!command) throw new Error('[internal] sync-role-acls command is not registered')
  return command
}

type RoleStub = { id: string; name: string; tenantId: string | null; seededKey?: string | null }
type RoleAclStub = { role: RoleStub; tenantId: string; featuresJson: string[]; isSuperAdmin: boolean }
type CustomerRoleStub = { id: string; slug: string; tenantId: string }
type CustomerRoleAclStub = { role: CustomerRoleStub; tenantId: string; featuresJson: string[] }

let persistedAcls: RoleAclStub[] = []
let existingAcls: RoleAclStub[] = []
let tenantsList: Array<{ id: string }> = []
let rolesByTenant: Record<string, RoleStub[]> = {}
let customerRolesByTenant: Record<string, CustomerRoleStub[]> = {}
let existingCustomerAcls: CustomerRoleAclStub[] = []
/**
 * Stands in for MikroORM's own behavior when `customer_accounts` is not in
 * `modules.ts`: the entity is never registered, so any query against it throws
 * rather than returning null. Reaching one of these at all is the failure.
 */
let portalEntitiesUnregistered = false
let failingRoleTenantId: string | null = null
let onRoleLookup: ((tenantId: string | null, roleName: string) => Promise<void> | void) | null = null
let forkedManagers: unknown[] = []
let configStoreRecord: { value: unknown; source?: string } | null = null
let configStoreEnabled = true
let configStoreConstructionError: Error | null = null
let failingCustomerAclTenantId: string | null = null

const configGetRecord = jest.fn(async () => configStoreRecord)
const configSetValue = jest.fn(async (_moduleId: string, _name: string, value: unknown) => {
  configStoreRecord = { value, source: 'instance' }
})
const configInvalidate = jest.fn(async () => {})

const findOne = jest.fn(async (Entity: any, where: any) => {
  if (portalEntitiesUnregistered && (Entity?.name === 'CustomerRole' || Entity?.name === 'CustomerRoleAcl')) {
    throw new Error(`Metadata for entity ${Entity.name} not found`)
  }
  if (Entity?.name === 'Role') {
    const tid = where?.tenantId ?? null
    const lookupKey = where?.seededKey ?? where?.name
    if (onRoleLookup) {
      await onRoleLookup(tid, lookupKey)
    }
    if (failingRoleTenantId && tid === failingRoleTenantId) {
      throw new Error(`role lookup failed for ${tid}`)
    }
    const roles = rolesByTenant[tid ?? '__null__'] ?? []
    if (where && 'seededKey' in where) {
      return roles.find((r) => r.seededKey === where.seededKey) ?? null
    }
    return roles.find((r) => r.name === where?.name) ?? null
  }
  if (Entity?.name === 'RoleAcl') {
    return existingAcls.find((a) => a.role?.id === where?.role?.id && a.tenantId === where?.tenantId) ?? null
  }
  if (Entity?.name === 'CustomerRole') {
    if (where?.tenantId === undefined) return null
    const roles = customerRolesByTenant[where?.tenantId] ?? []
    return roles.find((r) => r.slug === where?.slug) ?? null
  }
  if (Entity?.name === 'CustomerRoleAcl') {
    if (failingCustomerAclTenantId && where?.tenantId === failingCustomerAclTenantId) {
      throw new Error(`portal ACL lookup failed for ${where.tenantId}`)
    }
    // The lookup passes the role id, not the entity.
    return existingCustomerAcls.find((a) => a.role?.id === where?.role && a.tenantId === where?.tenantId) ?? null
  }
  if (Entity?.name === 'Tenant') {
    const id = where?.id
    if (!id) return null
    return tenantsList.find((t) => t.id === id) ?? null
  }
  return null
})
const find = jest.fn(async (Entity: any) => {
  if (Entity?.name === 'Tenant') return tenantsList
  return []
})
const count = jest.fn(async (Entity: { name?: string }) => {
  if (Entity?.name === 'Role') return Object.values(rolesByTenant).flat().length
  if (Entity?.name === 'CustomerRole') return Object.values(customerRolesByTenant).flat().length
  return 0
})
const create = jest.fn((_entity: any, data: any) => ({ ...data }))
const persist = jest.fn(function persist(this: any, entity: any) {
  if (entity && 'featuresJson' in entity) {
    const existingIdx = persistedAcls.findIndex((a) => a.role?.id === entity.role?.id && a.tenantId === entity.tenantId)
    if (existingIdx >= 0) persistedAcls[existingIdx] = entity
    else persistedAcls.push(entity)
  }
  return this
})
const flush = jest.fn(async () => {})
const persistAndFlush = jest.fn(async (entity: any) => {
  persist(entity)
  await flush()
})
const clear = jest.fn()
const getMetadata = () => ({
  find: (Entity: any) => {
    if (portalEntitiesUnregistered && (Entity?.name === 'CustomerRole' || Entity?.name === 'CustomerRoleAcl')) {
      return undefined
    }
    return { class: Entity }
  },
})

const invalidateTenantCache = jest.fn(async (_tenantId: string) => {})
const invalidateCustomerTenantCache = jest.fn(async (_tenantId: string) => {})
const deleteByTags = jest.fn(async (_tags: string[]) => {})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'rbacService') return { invalidateTenantCache }
      if (name === 'customerRbacService') return { invalidateTenantCache: invalidateCustomerTenantCache }
      if (name === 'cache') return { deleteByTags }
      if (name === 'moduleConfigService') {
        if (configStoreConstructionError) throw configStoreConstructionError
        if (!configStoreEnabled) return undefined
        return {
          getRecord: configGetRecord,
          setValue: configSetValue,
          invalidate: configInvalidate,
        }
      }
      const em = createTransactionalEntityManagerDouble({
        findOne,
        find,
        count,
        create,
        persist,
        persistAndFlush,
        flush,
        clear,
        getMetadata,
      })
      const baseFork = em.fork
      em.fork = () => {
        const forked = baseFork()
        forkedManagers.push(forked)
        return forked
      }
      return em
    },
  }),
}))

const reportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (em: any, Entity: any, where: any) => em.findOne(Entity, where),
  findWithDecryption: async (em: any, Entity: any, where: any) => em.find(Entity, where),
}))

function seedRoles(tenantId: string) {
  rolesByTenant[tenantId] = [
    { id: `r-superadmin-${tenantId}`, name: 'superadmin', tenantId, seededKey: 'superadmin' },
    { id: `r-admin-${tenantId}`, name: 'admin', tenantId, seededKey: 'admin' },
    { id: `r-employee-${tenantId}`, name: 'employee', tenantId, seededKey: 'employee' },
    { id: `r-reports-${tenantId}`, name: 'reports_viewer', tenantId, seededKey: 'reports_viewer' },
  ]
  if (!tenantsList.some((t) => t.id === tenantId)) tenantsList.push({ id: tenantId })
}

describe('auth CLI sync-role-acls', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    persistedAcls = []
    existingAcls = []
    tenantsList = []
    rolesByTenant = {}
    customerRolesByTenant = {}
    existingCustomerAcls = []
    portalEntitiesUnregistered = false
    failingRoleTenantId = null
    onRoleLookup = null
    forkedManagers = []
    configStoreRecord = null
    configStoreEnabled = true
    configStoreConstructionError = null
    failingCustomerAclTenantId = null
    process.exitCode = undefined
    registerCliModules(testModules)
  })

  afterEach(() => {
    process.exitCode = undefined
  })

  it('creates RoleAcl rows for built-in + custom roles on --tenant <id>', async () => {
    const cmd = getSyncRoleAclsCommand()
    expect(cmd).toBeDefined()
    seedRoles('t-1')

    await cmd.run(['--tenant', 't-1'])

    const superadminAcl = persistedAcls.find((a) => a.role?.name === 'superadmin')
    const adminAcl = persistedAcls.find((a) => a.role?.name === 'admin')
    const employeeAcl = persistedAcls.find((a) => a.role?.name === 'employee')
    const reportsAcl = persistedAcls.find((a) => a.role?.name === 'reports_viewer')

    expect(superadminAcl?.isSuperAdmin).toBe(true)
    expect(superadminAcl?.featuresJson).toEqual(expect.arrayContaining(['auth.admin']))
    expect(adminAcl?.featuresJson).toEqual(expect.arrayContaining(['auth.*', 'customers.*']))
    expect(employeeAcl?.featuresJson).toEqual(expect.arrayContaining(['auth.view', 'customers.view']))
    expect(reportsAcl?.featuresJson).toEqual(['reports.view'])
  })

  it('does not write default features into an unseeded custom role matching a module-declared role name (#13885)', async () => {
    const cmd = getSyncRoleAclsCommand()
    rolesByTenant['t-1'] = [
      { id: 'r-superadmin-t-1', name: 'superadmin', tenantId: 't-1', seededKey: 'superadmin' },
      { id: 'r-admin-t-1', name: 'admin', tenantId: 't-1', seededKey: 'admin' },
      { id: 'r-employee-t-1', name: 'employee', tenantId: 't-1', seededKey: 'employee' },
      // User-created custom role with no seededKey colliding with `reports_viewer`.
      { id: 'r-custom-reports-t-1', name: 'reports_viewer', tenantId: 't-1', seededKey: null },
    ]
    tenantsList = [{ id: 't-1' }]

    await cmd.run(['--tenant', 't-1'])

    expect(persistedAcls.find((a) => a.role?.id === 'r-custom-reports-t-1')).toBeUndefined()
    expect(persistedAcls.find((a) => a.role?.id === 'r-admin-t-1')?.featuresJson).toEqual(
      expect.arrayContaining(['auth.*', 'customers.*']),
    )
  })

  it('is additive and idempotent — preserves existing features, adds missing ones', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    const adminRole = rolesByTenant['t-1'].find((r) => r.name === 'admin')!
    existingAcls = [
      {
        role: adminRole,
        tenantId: 't-1',
        featuresJson: ['auth.*', 'legacy.custom.kept'],
        isSuperAdmin: false,
      },
    ]

    await cmd.run(['--tenant', 't-1'])

    const adminAcl = persistedAcls.find((a) => a.role?.name === 'admin')
    expect(adminAcl?.featuresJson).toEqual(expect.arrayContaining(['auth.*', 'customers.*', 'legacy.custom.kept']))
  })

  it('--no-superadmin skips writing the superadmin ACL', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')

    await cmd.run(['--tenant', 't-1', '--no-superadmin'])

    const superadminAcl = persistedAcls.find((a) => a.role?.name === 'superadmin')
    expect(superadminAcl).toBeUndefined()
    const adminAcl = persistedAcls.find((a) => a.role?.name === 'admin')
    expect(adminAcl).toBeDefined()
  })

  it('iterates every tenant when --tenant is omitted', async () => {
    const cmd = getSyncRoleAclsCommand()
    tenantsList = [{ id: 't-1' }, { id: 't-2' }]
    seedRoles('t-1')
    seedRoles('t-2')

    await cmd.run([])

    const adminAclT1 = persistedAcls.find((a) => a.role?.name === 'admin' && a.tenantId === 't-1')
    const adminAclT2 = persistedAcls.find((a) => a.role?.name === 'admin' && a.tenantId === 't-2')
    expect(adminAclT1).toBeDefined()
    expect(adminAclT2).toBeDefined()
  })

  it('logs and exits when no tenants found (no-flag mode)', async () => {
    const cmd = getSyncRoleAclsCommand()
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await cmd.run([])

    expect(persistedAcls).toEqual([])
    expect(logSpy).toHaveBeenCalledWith('No tenants found; nothing to sync.')
    logSpy.mockRestore()
  })

  /**
   * A portal feature declared by a module reaches the customer roles a tenant is
   * already using. Before this, `defaultCustomerRoleFeatures` was merged only at
   * tenant bootstrap, so the "Time reports" page shipped invisible to every
   * customer whose Buyer role predated it (#5900).
   */
  it('grants newly declared portal features to existing customer roles', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    const buyerRole: CustomerRoleStub = { id: 'cr-buyer-t-1', slug: 'buyer', tenantId: 't-1' }
    customerRolesByTenant['t-1'] = [buyerRole]
    existingCustomerAcls = [
      { role: buyerRole, tenantId: 't-1', featuresJson: ['portal.orders.view'] },
    ]

    await cmd.run(['--tenant', 't-1'])

    const buyerAcl = persistedAcls.find((a) => (a.role as unknown as CustomerRoleStub)?.slug === 'buyer')
    expect(buyerAcl?.featuresJson).toEqual(
      expect.arrayContaining(['portal.orders.view', 'portal.time_reports.view']),
    )
  })

  it('leaves a customer role that already holds the feature untouched', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    const buyerRole: CustomerRoleStub = { id: 'cr-buyer-t-1', slug: 'buyer', tenantId: 't-1' }
    customerRolesByTenant['t-1'] = [buyerRole]
    existingCustomerAcls = [
      { role: buyerRole, tenantId: 't-1', featuresJson: ['portal.time_reports.view'] },
    ]

    await cmd.run(['--tenant', 't-1'])

    expect(persistedAcls.find((a) => (a.role as unknown as CustomerRoleStub)?.slug === 'buyer')).toBeUndefined()
  })

  it('still syncs staff roles for a tenant that has no customer roles at all', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')

    await cmd.run(['--tenant', 't-1'])

    expect(persistedAcls.find((a) => a.role?.name === 'admin')).toBeDefined()
  })

  /**
   * A deployment that enables `staff` (so a module declares
   * `defaultCustomerRoleFeatures`) but not `customer_accounts` (so nothing
   * registers `CustomerRole`). The portal half must not run at all: guarding only
   * the dynamic import did not skip it, because every core module ships in
   * `@open-mercato/core` regardless of `modules.ts`, so the import resolved and
   * the first `findOne(CustomerRole)` aborted the command — and with it every
   * `mercato init` on that deployment.
   */
  it('skips the portal half entirely when customer_accounts is disabled', async () => {
    registerCliModules(testModules.filter((mod) => mod.id !== 'customer_accounts'))
    portalEntitiesUnregistered = true
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    const buyerRole: CustomerRoleStub = { id: 'cr-buyer-t-1', slug: 'buyer', tenantId: 't-1' }
    customerRolesByTenant['t-1'] = [buyerRole]
    existingCustomerAcls = [{ role: buyerRole, tenantId: 't-1', featuresJson: [] }]

    // Bare await on purpose: completing at all is the regression signal, and an
    // unwrapped rejection reports the real `Metadata for entity ... not found`
    // rather than a matcher's "rejected instead of resolved".
    await cmd.run(['--tenant', 't-1'])

    expect(findOne).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'CustomerRole' }),
      expect.anything(),
    )
    const adminAcl = persistedAcls.find((a) => a.role?.name === 'admin')
    expect(adminAcl?.featuresJson).toEqual(expect.arrayContaining(['auth.*', 'customers.*']))
    expect(process.exitCode).toBeUndefined()
  })

  it('keeps syncing the remaining tenants when one tenant fails and exits non-zero', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-bad')
    seedRoles('t-good')
    failingRoleTenantId = 't-bad'
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await cmd.run([])

      expect(persistedAcls.find((a) => a.role?.name === 'admin' && a.tenantId === 't-good')).toBeDefined()
      expect(persistedAcls.find((a) => a.tenantId === 't-bad')).toBeUndefined()
      expect(logSpy).toHaveBeenCalledWith('✅ Synced role ACLs for tenant t-good')
      expect(logSpy).not.toHaveBeenCalledWith('✅ Synced role ACLs for tenant t-bad')
      expect(errorSpy).toHaveBeenCalledWith(
        '❌ Failed to sync role ACLs for tenant t-bad: role lookup failed for t-bad',
      )
      expect(errorSpy).toHaveBeenCalledWith('❌ Role ACL sync failed for 1 of 2 tenant(s):')
      expect(errorSpy).toHaveBeenCalledWith('   ↳ t-bad: role lookup failed for t-bad')
      expect(clear).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'auth',
        code: 'auth.sync_role_acls_tenant_failed',
        attributes: { tenantId: 't-bad' },
      })
      expect(process.exitCode).toBe(1)
    } finally {
      logSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it('leaves the exit code untouched when every tenant syncs', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    seedRoles('t-2')
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await cmd.run([])

      expect(errorSpy).not.toHaveBeenCalled()
      expect(clear).not.toHaveBeenCalled()
      expect(reportError).not.toHaveBeenCalled()
      expect(process.exitCode).toBeUndefined()
    } finally {
      errorSpy.mockRestore()
    }
  })

  /**
   * The sync writes role_acls outside the ACL commands, so the running app kept
   * serving the cached feature set (403 on pages the sync had just granted) until
   * the RBAC entry expired. It must invalidate the same caches as
   * auth.acl.updateRole.
   */
  it('invalidates the RBAC and nav caches of every synced tenant', async () => {
    const cmd = getSyncRoleAclsCommand()
    tenantsList = [{ id: 't-1' }, { id: 't-2' }]
    seedRoles('t-1')
    seedRoles('t-2')

    await cmd.run([])

    expect(invalidateTenantCache.mock.calls).toEqual([['t-1'], ['t-2']])
    expect(deleteByTags).toHaveBeenCalledWith(['rbac:tenant:t-1'])
    expect(deleteByTags).toHaveBeenCalledWith(['rbac:tenant:t-2'])
    expect(invalidateCustomerTenantCache.mock.calls).toEqual([['t-1'], ['t-2']])
  })

  it('invalidates only the tenant named by --tenant', async () => {
    const cmd = getSyncRoleAclsCommand()
    tenantsList = [{ id: 't-1' }, { id: 't-2' }]
    seedRoles('t-1')
    seedRoles('t-2')

    await cmd.run(['--tenant', 't-1'])

    expect(invalidateTenantCache.mock.calls).toEqual([['t-1']])
    expect(deleteByTags.mock.calls).toEqual([[['rbac:tenant:t-1']]])
    expect(invalidateCustomerTenantCache.mock.calls).toEqual([['t-1']])
  })

  /**
   * A run that commits portal grants but fails to invalidate leaves nothing for
   * the next run to change. The re-run must still invalidate, or the stale
   * portal grants would survive until the TTL.
   */
  it('invalidates the portal RBAC cache on an idempotent re-run with no portal changes', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    const buyerRole: CustomerRoleStub = { id: 'cr-buyer-t-1', slug: 'buyer', tenantId: 't-1' }
    customerRolesByTenant['t-1'] = [buyerRole]
    existingCustomerAcls = [{ role: buyerRole, tenantId: 't-1', featuresJson: ['portal.time_reports.view'] }]

    await cmd.run(['--tenant', 't-1'])

    expect(persistedAcls.find((a) => (a.role as unknown as CustomerRoleStub)?.slug === 'buyer')).toBeUndefined()
    expect(invalidateCustomerTenantCache).toHaveBeenCalledWith('t-1')
  })

  it('does not touch the portal RBAC cache when customer_accounts is disabled', async () => {
    registerCliModules(testModules.filter((mod) => mod.id !== 'customer_accounts'))
    portalEntitiesUnregistered = true
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')

    await cmd.run(['--tenant', 't-1'])

    expect(invalidateTenantCache).toHaveBeenCalledWith('t-1')
    expect(invalidateCustomerTenantCache).not.toHaveBeenCalled()
  })

  it('still invalidates the navigation and portal caches when the staff RBAC invalidation fails', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    invalidateTenantCache.mockRejectedValueOnce(new Error('cache unavailable'))
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await cmd.run(['--tenant', 't-1'])

    expect(deleteByTags).toHaveBeenCalledWith(['rbac:tenant:t-1'])
    expect(invalidateCustomerTenantCache).toHaveBeenCalledWith('t-1')
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('the RBAC cache could not be invalidated'), expect.any(Error))
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'auth',
      code: 'auth.sync_role_acls_cache_invalidation_failed',
      attributes: { tenantId: 't-1', cache: 'RBAC' },
    })
    warnSpy.mockRestore()
  })

  it('invalidates the portal RBAC cache when portal roles gained features', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    const buyerRole: CustomerRoleStub = { id: 'cr-buyer-t-1', slug: 'buyer', tenantId: 't-1' }
    customerRolesByTenant['t-1'] = [buyerRole]
    existingCustomerAcls = [{ role: buyerRole, tenantId: 't-1', featuresJson: ['portal.orders.view'] }]

    await cmd.run(['--tenant', 't-1'])

    expect(invalidateCustomerTenantCache).toHaveBeenCalledWith('t-1')
  })

  it('still completes the sync when cache invalidation fails', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    invalidateTenantCache.mockRejectedValueOnce(new Error('cache unavailable'))
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await cmd.run(['--tenant', 't-1'])

    expect(persistedAcls.find((a) => a.role?.name === 'admin')).toBeDefined()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('could not be invalidated'), expect.any(Error))
    expect(logSpy).toHaveBeenCalledWith('✅ Synced role ACLs for tenant t-1')
    warnSpy.mockRestore()
    logSpy.mockRestore()
  })

  it('errors and writes nothing when --tenant points at a non-existent tenant', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

    await cmd.run(['--tenant', 't-missing'])

    expect(persistedAcls).toEqual([])
    expect(errorSpy).toHaveBeenCalledWith('❌ Tenant not found: t-missing')
    errorSpy.mockRestore()
  })

  it('retries cache invalidation without rewriting up-to-date ACLs', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    const [superadminRole, adminRole, employeeRole, reportsRole] = rolesByTenant['t-1']
    existingAcls = [
      { role: superadminRole, tenantId: 't-1', featuresJson: ['auth.admin'], isSuperAdmin: true },
      { role: adminRole, tenantId: 't-1', featuresJson: ['auth.*', 'customers.*'], isSuperAdmin: false },
      { role: employeeRole, tenantId: 't-1', featuresJson: ['auth.view', 'customers.view'], isSuperAdmin: false },
      { role: reportsRole, tenantId: 't-1', featuresJson: ['reports.view'], isSuperAdmin: false },
    ]
    const buyerRole: CustomerRoleStub = { id: 'cr-buyer-t-1', slug: 'buyer', tenantId: 't-1' }
    customerRolesByTenant['t-1'] = [buyerRole]
    existingCustomerAcls = [{ role: buyerRole, tenantId: 't-1', featuresJson: ['portal.time_reports.view'] }]

    await cmd.run(['--tenant', 't-1'])

    expect(persistedAcls).toEqual([])
    expect(invalidateTenantCache).toHaveBeenCalledWith('t-1')
    expect(deleteByTags).toHaveBeenCalledWith(['rbac:tenant:t-1'])
    expect(invalidateCustomerTenantCache).toHaveBeenCalledWith('t-1')
  })

  it('invalidates caches when only portal ACLs changed while staff ACLs are already up to date', async () => {
    const cmd = getSyncRoleAclsCommand()
    seedRoles('t-1')
    const [superadminRole, adminRole, employeeRole, reportsRole] = rolesByTenant['t-1']
    existingAcls = [
      { role: superadminRole, tenantId: 't-1', featuresJson: ['auth.admin'], isSuperAdmin: true },
      { role: adminRole, tenantId: 't-1', featuresJson: ['auth.*', 'customers.*'], isSuperAdmin: false },
      { role: employeeRole, tenantId: 't-1', featuresJson: ['auth.view', 'customers.view'], isSuperAdmin: false },
      { role: reportsRole, tenantId: 't-1', featuresJson: ['reports.view'], isSuperAdmin: false },
    ]
    const buyerRole: CustomerRoleStub = { id: 'cr-buyer-t-1', slug: 'buyer', tenantId: 't-1' }
    customerRolesByTenant['t-1'] = [buyerRole]
    existingCustomerAcls = [{ role: buyerRole, tenantId: 't-1', featuresJson: ['portal.orders.view'] }]

    await cmd.run(['--tenant', 't-1'])

    expect(invalidateTenantCache).toHaveBeenCalledWith('t-1')
    expect(deleteByTags).toHaveBeenCalledWith(['rbac:tenant:t-1'])
    expect(invalidateCustomerTenantCache).toHaveBeenCalledWith('t-1')
  })

  describe('--if-changed fingerprint mode', () => {
    it('syncs and persists the fingerprint on first --if-changed run, then skips the tenant scan on a subsequent unchanged run', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      seedRoles('t-2')
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

      try {
        await cmd.run(['--if-changed'])

        const expectedFp = computeRoleAclSyncFingerprint(testModules, { includeSuperadminRole: true })
        expect(configSetValue).toHaveBeenCalledWith(
          ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
          ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
          expect.objectContaining({
            version: ROLE_ACL_SYNC_FINGERPRINT_VERSION,
            fingerprint: expectedFp,
            includeSuperadminRole: true,
            tenantCount: 2,
          }),
          { tenantId: null, organizationId: null },
        )

        jest.clearAllMocks()
        persistedAcls = []
        forkedManagers = []

        await cmd.run(['--if-changed'])

        expect(find).not.toHaveBeenCalled()
        expect(
          findOne.mock.calls.some(([Entity]) => ['Tenant', 'RoleAcl', 'CustomerRoleAcl'].includes(Entity?.name)),
        ).toBe(false)
        expect(forkedManagers).toHaveLength(0)
        expect(persistedAcls).toEqual([])
        expect(invalidateTenantCache).not.toHaveBeenCalled()
        expect(configSetValue).not.toHaveBeenCalled()
        expect(logSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Role ACLs already up to date for current module defaults (${expectedFp.slice(0, 12)})`),
        )
      } finally {
        logSpy.mockRestore()
      }
    })

    it('re-runs full sync and updates the stored fingerprint when module default features change', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      await cmd.run(['--if-changed'])
      const firstFp = computeRoleAclSyncFingerprint(testModules, { includeSuperadminRole: true })

      const updatedModules: Module[] = [
        ...testModules,
        { id: 'billing', setup: { defaultRoleFeatures: { admin: ['billing.*'] } } },
      ]
      registerCliModules(updatedModules)
      jest.clearAllMocks()
      persistedAcls = []

      await cmd.run(['--if-changed'])

      const secondFp = computeRoleAclSyncFingerprint(updatedModules, { includeSuperadminRole: true })
      expect(secondFp).not.toBe(firstFp)
      expect(find).toHaveBeenCalled()
      expect(persistedAcls.find((a) => a.role?.name === 'admin')?.featuresJson).toContain('billing.*')
      expect(configSetValue).toHaveBeenCalledWith(
        ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
        ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
        expect.objectContaining({ fingerprint: secondFp }),
        { tenantId: null, organizationId: null },
      )
    })

    it('retries cache invalidation after a failed invalidation without recording completion early', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      invalidateTenantCache.mockRejectedValueOnce(new Error('cache unavailable'))
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

      try {
        await cmd.run(['--if-changed'])

        expect(configSetValue).not.toHaveBeenCalled()
        expect(persistedAcls).not.toHaveLength(0)
        existingAcls = [...persistedAcls]
        jest.clearAllMocks()
        persistedAcls = []

        await cmd.run(['--if-changed'])

        expect(persistedAcls).toEqual([])
        expect(invalidateTenantCache).toHaveBeenCalledWith('t-1')
        expect(configSetValue).toHaveBeenCalledTimes(1)
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('does not persist the fingerprint when any tenant fails, so a retry with --if-changed still runs', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-bad')
      seedRoles('t-good')
      failingRoleTenantId = 't-bad'
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await cmd.run(['--if-changed'])

        expect(process.exitCode).toBe(1)
        expect(configSetValue).not.toHaveBeenCalled()
        expect(configStoreRecord).toBeNull()

        failingRoleTenantId = null
        process.exitCode = undefined
        jest.clearAllMocks()

        await cmd.run(['--if-changed'])

        expect(find).toHaveBeenCalled()
        expect(configSetValue).toHaveBeenCalledTimes(1)
        expect(process.exitCode).toBeUndefined()
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('still syncs on manual invocation without --if-changed and on --tenant <id> even when fingerprint matches', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      await cmd.run(['--if-changed'])
      jest.clearAllMocks()

      await cmd.run([])
      expect(find).toHaveBeenCalled()
      expect(configSetValue).toHaveBeenCalledTimes(1)

      jest.clearAllMocks()
      await cmd.run(['--tenant', 't-1', '--if-changed'])
      expect(
        findOne.mock.calls.some(([Entity, where]) => Entity?.name === 'Tenant' && where?.id === 't-1'),
      ).toBe(true)
      expect(configSetValue).not.toHaveBeenCalled()
    })

    it('re-runs when --no-superadmin differs from the stored fingerprint mode', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      await cmd.run(['--if-changed', '--no-superadmin'])
      jest.clearAllMocks()

      await cmd.run(['--if-changed'])
      expect(find).toHaveBeenCalled()
      expect(configSetValue).toHaveBeenCalledWith(
        ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
        ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
        expect.objectContaining({ includeSuperadminRole: true }),
        { tenantId: null, organizationId: null },
      )
    })
  })

  describe('review follow-ups', () => {
    it('runs a full sync under --if-changed when roles were provisioned after the last sync', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      await cmd.run(['--if-changed'])
      const firstRecord = configSetValue.mock.calls[0]?.[2] as { provisioningWatermark?: string } | undefined
      expect(firstRecord?.provisioningWatermark).toEqual(expect.any(String))

      seedRoles('t-2')
      jest.clearAllMocks()
      persistedAcls = []

      await cmd.run(['--if-changed'])

      expect(find).toHaveBeenCalled()
      expect(persistedAcls.find((acl) => acl.role?.name === 'admin' && acl.tenantId === 't-2')).toBeDefined()
      const secondRecord = configSetValue.mock.calls[0]?.[2] as { provisioningWatermark?: string } | undefined
      expect(secondRecord?.provisioningWatermark).not.toBe(firstRecord?.provisioningWatermark)

      jest.clearAllMocks()
      await cmd.run(['--if-changed'])
      expect(find).not.toHaveBeenCalled()
      expect(configSetValue).not.toHaveBeenCalled()
    })

    it('invalidates caches of a tenant whose sync failed after committing grants, so a no-op retry is not stale', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      const buyerRole: CustomerRoleStub = { id: 'cr-buyer-t-1', slug: 'buyer', tenantId: 't-1' }
      customerRolesByTenant['t-1'] = [buyerRole]
      existingCustomerAcls = [{ role: buyerRole, tenantId: 't-1', featuresJson: ['portal.time_reports.view'] }]
      failingCustomerAclTenantId = 't-1'
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await cmd.run(['--if-changed'])

        expect(process.exitCode).toBe(1)
        expect(persistedAcls.find((acl) => acl.role?.name === 'admin' && acl.tenantId === 't-1')).toBeDefined()
        expect(invalidateTenantCache).toHaveBeenCalledWith('t-1')
        expect(deleteByTags).toHaveBeenCalledWith(['rbac:tenant:t-1'])
        expect(invalidateCustomerTenantCache).toHaveBeenCalledWith('t-1')
        expect(configSetValue).not.toHaveBeenCalled()

        failingCustomerAclTenantId = null
        existingAcls = [...persistedAcls]
        persistedAcls = []
        process.exitCode = undefined
        jest.clearAllMocks()

        await cmd.run(['--if-changed'])

        expect(process.exitCode).toBeUndefined()
        expect(persistedAcls).toEqual([])
        expect(invalidateTenantCache).toHaveBeenCalledWith('t-1')
        expect(configSetValue).toHaveBeenCalledTimes(1)
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('re-syncs under --if-changed once a rejected portal declaration is fixed', async () => {
      const cmd = getSyncRoleAclsCommand()
      const withPortalDeclaration = (features: string[]): Module[] =>
        testModules.map((mod) =>
          mod.id === 'staff' ? { id: 'staff', setup: { defaultCustomerRoleFeatures: { buyer: features } } } : mod,
        )
      seedRoles('t-1')
      const buyerRole: CustomerRoleStub = { id: 'cr-buyer-t-1', slug: 'buyer', tenantId: 't-1' }
      customerRolesByTenant['t-1'] = [buyerRole]
      existingCustomerAcls = [{ role: buyerRole, tenantId: 't-1', featuresJson: [] }]

      registerCliModules(withPortalDeclaration(['portal.orders.view', '']))
      await cmd.run(['--if-changed'])
      expect(persistedAcls.find((acl) => (acl.role as unknown as CustomerRoleStub)?.slug === 'buyer')).toBeUndefined()

      existingAcls = [...persistedAcls]
      registerCliModules(withPortalDeclaration(['portal.orders.view']))
      jest.clearAllMocks()
      persistedAcls = []

      await cmd.run(['--if-changed'])

      expect(find).toHaveBeenCalled()
      expect(
        persistedAcls.find((acl) => (acl.role as unknown as CustomerRoleStub)?.slug === 'buyer')?.featuresJson,
      ).toEqual(['portal.orders.view'])
    })

    it('rejects an empty --tenant value with a non-zero exit code', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await cmd.run(['--tenant', ''])
        expect(process.exitCode).toBe(1)
        expect(errorSpy).toHaveBeenCalledWith('❌ Invalid --tenant value: ')

        process.exitCode = undefined
        await cmd.run(['--tenant'])
        expect(process.exitCode).toBe(1)

        expect(find).not.toHaveBeenCalled()
        expect(persistedAcls).toEqual([])
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('runs a full sync without reporting an error when moduleConfigService is not registered', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      configStoreEnabled = false

      await cmd.run(['--if-changed'])

      expect(find).toHaveBeenCalled()
      expect(configSetValue).not.toHaveBeenCalled()
      expect(reportError).not.toHaveBeenCalled()
    })

    it('reports a moduleConfigService construction failure and still runs a full sync', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      const constructionError = new Error('module config service misconfigured')
      configStoreConstructionError = constructionError

      await cmd.run(['--if-changed'])

      expect(find).toHaveBeenCalled()
      expect(persistedAcls.find((acl) => acl.role?.name === 'admin')).toBeDefined()
      expect(reportError).toHaveBeenCalledWith(constructionError, {
        module: 'auth',
        code: 'auth.sync_role_acls_state_store_resolution_failed',
      })
      expect(process.exitCode).toBeUndefined()
    })
  })

  describe('--concurrency and em.fork() isolation', () => {
    it('parses and clamps --concurrency and forces 1 when --tenant is provided', () => {
      expect(parseSyncRoleAclsArgs([])).toEqual({
        tenantArg: null,
        includeSuperadminRole: true,
        ifChanged: false,
        concurrency: DEFAULT_SYNC_ROLE_ACLS_CONCURRENCY,
        invalidConcurrency: null,
      })
      expect(parseSyncRoleAclsArgs(['--if-changed', '--concurrency', '4'])).toEqual({
        tenantArg: null,
        includeSuperadminRole: true,
        ifChanged: true,
        concurrency: 4,
        invalidConcurrency: null,
      })
      expect(parseSyncRoleAclsArgs(['--concurrency=99'])).toMatchObject({
        concurrency: MAX_SYNC_ROLE_ACLS_CONCURRENCY,
        invalidConcurrency: null,
      })
      expect(parseSyncRoleAclsArgs(['--tenant', 't-1', '--concurrency', '8'])).toMatchObject({
        tenantArg: 't-1',
        concurrency: 1,
        invalidConcurrency: null,
      })
      expect(parseSyncRoleAclsArgs(['--concurrency', '0'])).toMatchObject({
        invalidConcurrency: '0',
      })
      expect(parseSyncRoleAclsArgs(['--concurrency=abc'])).toMatchObject({
        invalidConcurrency: 'abc',
      })
    })

    it('processes tenants in a bounded worker pool with an isolated em.fork() per tenant', async () => {
      const cmd = getSyncRoleAclsCommand()
      for (const id of ['t-1', 't-2', 't-3', 't-4', 't-5']) {
        seedRoles(id)
      }

      const activeTenants = new Set<string>()
      let maxInFlight = 0
      onRoleLookup = async (tenantId, roleName) => {
        if (!tenantId || roleName !== 'superadmin') return
        activeTenants.add(tenantId)
        maxInFlight = Math.max(maxInFlight, activeTenants.size)
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 15))
        activeTenants.delete(tenantId)
      }

      await cmd.run(['--concurrency', '2'])

      expect(forkedManagers).toHaveLength(5)
      expect(new Set(forkedManagers).size).toBe(5)
      expect(maxInFlight).toBe(2)
      expect(process.exitCode).toBeUndefined()
    })

    it('rejects an invalid --concurrency value cleanly without syncing any tenant', async () => {
      const cmd = getSyncRoleAclsCommand()
      seedRoles('t-1')
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await cmd.run(['--concurrency', '0'])

        expect(process.exitCode).toBe(1)
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid --concurrency value: 0'))
        expect(find).not.toHaveBeenCalled()
        expect(persistedAcls).toEqual([])
      } finally {
        errorSpy.mockRestore()
      }
    })
  })
})
