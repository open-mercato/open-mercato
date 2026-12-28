const mockFindWithDecryption = jest.fn()
const mockEnsureRoleAclFor = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('../setup-app', () => ({
  ensureRoleAclFor: (...args: unknown[]) => mockEnsureRoleAclFor(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { RoleAcl } from '@open-mercato/core/modules/auth/data/entities'
import {
  applyNewModuleDefaultRoleFeatures,
  applyNewModuleDefaultRoleFeaturesForAllTenants,
  DEFAULT_ROLE_FEATURES_LEDGER_NAME,
  type DefaultRoleFeaturesLedgerStore,
  planModuleRoleFeatureGrants,
  type DefaultRoleFeaturesLedger,
} from '../moduleRoleFeatureLedger'

function createLedgerStore(record: { value: unknown; source?: string } | null) {
  const store = {
    getRecord: jest.fn(async () => record),
    setValue: jest.fn(async () => undefined),
  }
  return store as typeof store & DefaultRoleFeaturesLedgerStore
}

type TestModule = { id: string; setup?: { defaultRoleFeatures?: Record<string, string[]> } }

const customers: TestModule = {
  id: 'customers',
  setup: { defaultRoleFeatures: { admin: ['customers.*'], employee: ['customers.view'] } },
}
const records: TestModule = {
  id: 'record_access',
  setup: { defaultRoleFeatures: { admin: ['record_access.manage'], employee: ['record_access.view'] } },
}

function held(entries: Record<string, string[]>): Map<string, string[]> {
  return new Map(Object.entries(entries))
}

function runPlan(ledger: DefaultRoleFeaturesLedger | null, modules: TestModule[], roles: Map<string, string[]>) {
  return planModuleRoleFeatureGrants({ ledger, modules, heldFeaturesByRole: roles })
}

describe('planModuleRoleFeatureGrants', () => {
  test('a module that is absent from the ledger is granted and recorded', () => {
    const plan = runPlan({}, [records], held({ admin: [], employee: [] }))
    expect(plan.grants).toEqual([
      { moduleId: 'record_access', roleName: 'admin', features: ['record_access.manage'] },
      { moduleId: 'record_access', roleName: 'employee', features: ['record_access.view'] },
    ])
    expect(plan.ledger).toEqual({ record_access: { admin: ['record_access.manage'], employee: ['record_access.view'] } })
    expect(plan.changed).toBe(true)
  })

  test('a second run grants nothing and changes nothing', () => {
    const first = runPlan({}, [records], held({ admin: [], employee: [] }))
    const second = runPlan(first.ledger, [records], held({ admin: ['record_access.manage'], employee: ['record_access.view'] }))
    expect(second.grants).toEqual([])
    expect(second.changed).toBe(false)
  })

  test('a feature an administrator removed is not granted again', () => {
    const ledger = { record_access: { admin: ['record_access.manage'], employee: ['record_access.view'] } }
    const plan = runPlan(ledger, [records], held({ admin: ['record_access.manage'], employee: [] }))
    expect(plan.grants).toEqual([])
    expect(plan.changed).toBe(false)
  })

  test('a newly declared default feature is granted once', () => {
    const ledger = { record_access: { admin: ['record_access.manage'], employee: ['record_access.view'] } }
    const extended: TestModule = {
      id: 'record_access',
      setup: { defaultRoleFeatures: { admin: ['record_access.manage', 'record_access.audit'], employee: ['record_access.view'] } },
    }
    const first = runPlan(ledger, [extended], held({ admin: ['record_access.manage'], employee: ['record_access.view'] }))
    expect(first.grants).toEqual([{ moduleId: 'record_access', roleName: 'admin', features: ['record_access.audit'] }])
    expect(first.ledger.record_access.admin).toEqual(['record_access.manage', 'record_access.audit'])
    const second = runPlan(first.ledger, [extended], held({ admin: ['record_access.manage'], employee: ['record_access.view'] }))
    expect(second.grants).toEqual([])
  })

  test('baseline: on the first run, modules already in use are recorded without granting', () => {
    const plan = runPlan(null, [customers, records], held({ admin: ['customers.*'], employee: [] }))
    expect(plan.baselined).toEqual(['customers'])
    expect(plan.grants).toEqual([
      { moduleId: 'record_access', roleName: 'admin', features: ['record_access.manage'] },
      { moduleId: 'record_access', roleName: 'employee', features: ['record_access.view'] },
    ])
    expect(plan.ledger.customers).toEqual({ admin: ['customers.*'], employee: ['customers.view'] })
    expect(plan.changed).toBe(true)
  })

  test('the baseline rule applies only to the first run', () => {
    const plan = runPlan({}, [customers], held({ admin: ['customers.*'], employee: [] }))
    expect(plan.baselined).toEqual([])
    expect(plan.grants).toEqual([{ moduleId: 'customers', roleName: 'employee', features: ['customers.view'] }])
  })

  test('roles that do not exist yet are neither granted nor recorded', () => {
    const custom: TestModule = { id: 'shop', setup: { defaultRoleFeatures: { cashier: ['shop.sell'], admin: ['shop.manage'] } } }
    const first = runPlan({}, [custom], held({ admin: [] }))
    expect(first.grants).toEqual([{ moduleId: 'shop', roleName: 'admin', features: ['shop.manage'] }])
    expect(first.ledger.shop).toEqual({ admin: ['shop.manage'] })
    const later = runPlan(first.ledger, [custom], held({ admin: ['shop.manage'], cashier: [] }))
    expect(later.grants).toEqual([{ moduleId: 'shop', roleName: 'cashier', features: ['shop.sell'] }])
  })
})

describe('applyNewModuleDefaultRoleFeatures', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('grants a fresh module and records the ledger row', async () => {
    const adminRole = { id: 'role-admin', name: 'admin', seededKey: 'admin' }
    const employeeRole = { id: 'role-employee', name: 'employee', seededKey: 'employee' }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === RoleAcl
        ? [{ role: adminRole, featuresJson: [] }, { role: employeeRole, featuresJson: [] }]
        : [adminRole, employeeRole]
    ))
    const store = createLedgerStore({ value: {}, source: 'tenant' })
    const em = {} as unknown as EntityManager

    const grants = await applyNewModuleDefaultRoleFeatures(em, 'tenant-1', [records], store)

    expect(grants).toHaveLength(2)
    expect(mockEnsureRoleAclFor).toHaveBeenCalledWith(em, adminRole, 'tenant-1', ['record_access.manage'])
    expect(mockEnsureRoleAclFor).toHaveBeenCalledWith(em, employeeRole, 'tenant-1', ['record_access.view'])
    expect(store.setValue).toHaveBeenCalledWith(
      'auth',
      DEFAULT_ROLE_FEATURES_LEDGER_NAME,
      { record_access: { admin: ['record_access.manage'], employee: ['record_access.view'] } },
      { tenantId: 'tenant-1', organizationId: null },
    )
  })

  test('does not grant features to an unseeded custom role matching a module-declared role name (#13885)', async () => {
    const warranty: TestModule = {
      id: 'warranty_claims',
      setup: { defaultRoleFeatures: { admin: ['warranty_claims.*'], owner: ['warranty_claims.claim.delete'] } },
    }
    const adminRole = { id: 'role-admin', name: 'admin', seededKey: 'admin' }
    const unseededOwner = { id: 'role-custom-owner', name: 'owner', seededKey: null }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === RoleAcl
        ? [{ role: adminRole, featuresJson: [] }]
        : [adminRole, unseededOwner]
    ))
    const store = createLedgerStore({ value: {}, source: 'tenant' })
    const em = {} as unknown as EntityManager

    const grants = await applyNewModuleDefaultRoleFeatures(em, 'tenant-1', [warranty], store)

    const roleCalls = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity !== RoleAcl)
    expect(roleCalls[0]?.[2]).toEqual(
      expect.objectContaining({ tenantId: 'tenant-1', seededKey: { $in: ['admin', 'owner'] }, deletedAt: null }),
    )
    expect(grants).toEqual([{ moduleId: 'warranty_claims', roleName: 'admin', features: ['warranty_claims.*'] }])
    expect(mockEnsureRoleAclFor).toHaveBeenCalledTimes(1)
    expect(mockEnsureRoleAclFor).toHaveBeenCalledWith(em, adminRole, 'tenant-1', ['warranty_claims.*'])
    expect(store.setValue).toHaveBeenCalledWith(
      'auth',
      DEFAULT_ROLE_FEATURES_LEDGER_NAME,
      { warranty_claims: { admin: ['warranty_claims.*'] } },
      { tenantId: 'tenant-1', organizationId: null },
    )
  })

  test('targets a renamed seeded role by its seededKey rather than mutable name (#13885)', async () => {
    const renamedSeededEmployee = { id: 'role-emp-id', name: 'Staff Member', seededKey: 'employee' }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === RoleAcl ? [] : [renamedSeededEmployee]
    ))
    const store = createLedgerStore({ value: {}, source: 'tenant' })
    const em = {} as unknown as EntityManager

    const grants = await applyNewModuleDefaultRoleFeatures(em, 'tenant-1', [records], store)

    expect(grants).toEqual([{ moduleId: 'record_access', roleName: 'employee', features: ['record_access.view'] }])
    expect(mockEnsureRoleAclFor).toHaveBeenCalledWith(em, renamedSeededEmployee, 'tenant-1', ['record_access.view'])
  })

  test('creates the ledger row on the first run of a tenant whose modules are already in use', async () => {
    const adminRole = { id: 'role-admin', name: 'admin', seededKey: 'admin' }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === RoleAcl ? [{ role: adminRole, featuresJson: ['record_access.manage'] }] : [adminRole]
    ))
    const store = createLedgerStore(null)
    const em = {} as unknown as EntityManager

    const grants = await applyNewModuleDefaultRoleFeatures(em, 'tenant-1', [records], store)

    expect(grants).toEqual([])
    expect(mockEnsureRoleAclFor).not.toHaveBeenCalled()
    expect(store.getRecord).toHaveBeenCalledWith('auth', DEFAULT_ROLE_FEATURES_LEDGER_NAME, { tenantId: 'tenant-1', organizationId: null })
    expect(store.setValue).toHaveBeenCalledWith(
      'auth',
      DEFAULT_ROLE_FEATURES_LEDGER_NAME,
      { record_access: { admin: ['record_access.manage'] } },
      { tenantId: 'tenant-1', organizationId: null },
    )
  })

  test('ignores an instance-level fallback row and baselines the tenant', async () => {
    const adminRole = { id: 'role-admin', name: 'admin', seededKey: 'admin' }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === RoleAcl ? [{ role: adminRole, featuresJson: ['record_access.manage'] }] : [adminRole]
    ))
    const store = createLedgerStore({ value: { record_access: { admin: [] } }, source: 'instance' })

    const grants = await applyNewModuleDefaultRoleFeatures({} as unknown as EntityManager, 'tenant-1', [records], store)

    expect(grants).toEqual([])
    expect(store.setValue).toHaveBeenCalledWith(
      'auth',
      DEFAULT_ROLE_FEATURES_LEDGER_NAME,
      { record_access: { admin: ['record_access.manage'] } },
      { tenantId: 'tenant-1', organizationId: null },
    )
  })

  test('loads every role ACL of the tenant in one query', async () => {
    const adminRole = { id: 'role-admin', name: 'admin', seededKey: 'admin' }
    const employeeRole = { id: 'role-employee', name: 'employee', seededKey: 'employee' }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === RoleAcl ? [] : [adminRole, employeeRole]
    ))
    const em = {} as unknown as EntityManager

    await applyNewModuleDefaultRoleFeatures(em, 'tenant-1', [records], createLedgerStore({ value: {}, source: 'tenant' }))

    const aclCalls = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === RoleAcl)
    expect(aclCalls).toHaveLength(1)
    expect(aclCalls[0][2]).toEqual(expect.objectContaining({ role: { $in: [adminRole, employeeRole] }, tenantId: 'tenant-1' }))
  })
})

describe('wildcard-held features', () => {
  test('a role holding a wildcard is not granted features it already covers', () => {
    const plan = runPlan({}, [records], held({ admin: ['record_access.*'], employee: ['*'] }))
    expect(plan.grants).toEqual([])
    expect(plan.ledger.record_access).toEqual({ admin: ['record_access.manage'], employee: ['record_access.view'] })
  })

  test('a newly declared feature covered by a held wildcard is recorded without granting', () => {
    const ledger: DefaultRoleFeaturesLedger = { record_access: { admin: ['record_access.manage'] } }
    const extended: TestModule = { id: 'record_access', setup: { defaultRoleFeatures: { admin: ['record_access.manage', 'record_access.audit'] } } }
    const plan = runPlan(ledger, [extended], held({ admin: ['record_access.*'] }))
    expect(plan.grants).toEqual([])
    expect(plan.ledger.record_access.admin).toEqual(['record_access.manage', 'record_access.audit'])
  })
})

describe('applyNewModuleDefaultRoleFeaturesForAllTenants', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('runs every tenant on its own forked entity manager and isolates failures', async () => {
    const forks: unknown[] = []
    const fork = jest.fn(() => {
      const forked = { persist: jest.fn(() => ({ flush: jest.fn() })), create: jest.fn() }
      forks.push(forked)
      return forked
    })
    const em = {
      find: jest.fn().mockResolvedValue([{ id: 'tenant-a' }, { id: 'tenant-b' }]),
      fork,
    } as unknown as EntityManager
    mockFindWithDecryption.mockImplementation(async (forkedEm: unknown, entity: unknown) => {
      if (forkedEm === forks[0]) throw new Error('boom')
      return entity === RoleAcl ? [] : [{ id: 'role-admin', name: 'admin', seededKey: 'admin' }]
    })
    const store = createLedgerStore({ value: {}, source: 'tenant' })

    const result = await applyNewModuleDefaultRoleFeaturesForAllTenants({
      em,
      resolve: (name) => (name === 'moduleConfigService' ? store : undefined),
      modules: [records],
    })

    expect(fork).toHaveBeenCalledTimes(2)
    expect(result.failedTenants).toEqual(['tenant-a'])
    expect(result.grants).toBe(1)
    expect(mockEnsureRoleAclFor).toHaveBeenCalledWith(forks[1], expect.anything(), 'tenant-b', ['record_access.manage'])
  })

  test('skips every tenant when the module config service is unavailable', async () => {
    const fork = jest.fn()
    const em = {
      find: jest.fn().mockResolvedValue([{ id: 'tenant-a' }]),
      fork,
    } as unknown as EntityManager

    const result = await applyNewModuleDefaultRoleFeaturesForAllTenants({
      em,
      resolve: () => {
        throw new Error('not registered')
      },
      modules: [records],
    })

    expect(fork).not.toHaveBeenCalled()
    expect(result).toEqual({ tenants: 1, grants: 0, failedTenants: [] })
  })
})
