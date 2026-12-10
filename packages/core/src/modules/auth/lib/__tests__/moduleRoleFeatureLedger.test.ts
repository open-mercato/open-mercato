const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockEnsureRoleAclFor = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../setup-app', () => ({
  ensureRoleAclFor: (...args: unknown[]) => mockEnsureRoleAclFor(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import {
  applyNewModuleDefaultRoleFeatures,
  DEFAULT_ROLE_FEATURES_LEDGER_NAME,
  planModuleRoleFeatureGrants,
  type DefaultRoleFeaturesLedger,
} from '../moduleRoleFeatureLedger'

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
    const adminRole = { id: 'role-admin', name: 'admin' }
    const employeeRole = { id: 'role-employee', name: 'employee' }
    mockFindWithDecryption.mockResolvedValue([adminRole, employeeRole])
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
      if (where.name === DEFAULT_ROLE_FEATURES_LEDGER_NAME) return { valueJson: {} }
      return { featuresJson: [] }
    })
    const flush = jest.fn().mockResolvedValue(undefined)
    const persist = jest.fn(() => ({ flush }))
    const em = { persist, create: jest.fn() } as unknown as EntityManager

    const grants = await applyNewModuleDefaultRoleFeatures(em, 'tenant-1', [records])

    expect(grants).toHaveLength(2)
    expect(mockEnsureRoleAclFor).toHaveBeenCalledWith(em, adminRole, 'tenant-1', ['record_access.manage'])
    expect(mockEnsureRoleAclFor).toHaveBeenCalledWith(em, employeeRole, 'tenant-1', ['record_access.view'])
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      valueJson: { record_access: { admin: ['record_access.manage'], employee: ['record_access.view'] } },
    }))
  })

  test('creates the ledger row on the first run of a tenant whose modules are already in use', async () => {
    mockFindWithDecryption.mockResolvedValue([{ id: 'role-admin', name: 'admin' }])
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
      if (where.name === DEFAULT_ROLE_FEATURES_LEDGER_NAME) return null
      return { featuresJson: ['record_access.manage'] }
    })
    const flush = jest.fn().mockResolvedValue(undefined)
    const created = { id: 'ledger' }
    const em = {
      persist: jest.fn(() => ({ flush })),
      create: jest.fn(() => created),
    } as unknown as EntityManager

    const grants = await applyNewModuleDefaultRoleFeatures(em, 'tenant-1', [records])

    expect(grants).toEqual([])
    expect(mockEnsureRoleAclFor).not.toHaveBeenCalled()
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      moduleId: 'auth',
      name: DEFAULT_ROLE_FEATURES_LEDGER_NAME,
      tenantId: 'tenant-1',
      valueJson: { record_access: { admin: ['record_access.manage'] } },
    }))
  })
})
