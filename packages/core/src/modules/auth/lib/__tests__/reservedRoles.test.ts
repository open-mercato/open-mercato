/** @jest-environment node */
import type { Module } from '@open-mercato/shared/modules/registry'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import {
  BASELINE_RESERVED_ROLE_NAMES,
  collectReservedRoleNames,
  isReservedExecutionPrincipalRoleName,
  isReservedRoleName,
  normalizeSeededRoleKey,
  RESERVED_EXECUTION_PRINCIPAL_ROLE_PREFIXES,
} from '../reservedRoles'

const GLOBAL_MODULES_KEY = '__openMercatoModulesRegistry__'
const GLOBAL_SNAPSHOT_KEY = '__openMercatoModulesRegistrySnapshot__'

function clearRegisteredModules() {
  const scope = globalThis as Record<string, unknown>
  scope[GLOBAL_MODULES_KEY] = null
  scope[GLOBAL_SNAPSHOT_KEY] = null
}

describe('reservedRoles (#13885)', () => {
  afterEach(() => {
    clearRegisteredModules()
  })

  it('normalizes role keys by trimming and lowercasing', () => {
    expect(normalizeSeededRoleKey('Owner')).toBe('owner')
    expect(normalizeSeededRoleKey('  MANAGER  ')).toBe('manager')
    expect(normalizeSeededRoleKey('claims-clerk')).toBe('claims-clerk')
    expect(normalizeSeededRoleKey('   ')).toBeNull()
    expect(normalizeSeededRoleKey('')).toBeNull()
    expect(normalizeSeededRoleKey(null)).toBeNull()
    expect(normalizeSeededRoleKey(undefined)).toBeNull()
  })

  it('always reserves baseline bootstrap roles even when no modules are registered', () => {
    clearRegisteredModules()
    const reserved = collectReservedRoleNames()
    for (const baseline of BASELINE_RESERVED_ROLE_NAMES) {
      expect(reserved.has(baseline)).toBe(true)
    }
    expect(isReservedRoleName('superadmin')).toBe(true)
    expect(isReservedRoleName('ADMIN')).toBe(true)
    expect(isReservedRoleName(' Employee ')).toBe(true)
    expect(isReservedRoleName('owner')).toBe(false)
    expect(isReservedRoleName('manager')).toBe(false)
  })

  it('reserves every role name declared by enabled modules in defaultRoleFeatures', () => {
    const enabledModules: Module[] = [
      {
        id: 'warranty_claims',
        setup: {
          defaultRoleFeatures: {
            admin: ['warranty_claims.*'],
            owner: ['warranty_claims.claim.delete'],
            employee: ['warranty_claims.claim.view'],
          },
        },
      },
      {
        id: 'communication_channels',
        setup: {
          defaultRoleFeatures: {
            Manager: ['communication_channels.manage'],
            empty_declared: [],
          },
        },
      },
      {
        id: 'wms',
        setup: {
          defaultRoleFeatures: {
            operator: ['wms.view'],
            supervisor: ['wms.manage_inventory'],
          },
        },
      },
    ]
    registerModules(enabledModules)

    for (const candidate of [
      'owner',
      'Owner',
      '  OWNER  ',
      'manager',
      'Manager',
      'empty_declared',
      'operator',
      'SUPERVISOR',
      'employee',
      'admin',
      'superadmin',
    ]) {
      expect(isReservedRoleName(candidate)).toBe(true)
    }

    for (const allowed of ['team_lead', 'project-manager', 'owner-assistant', 'regional_supervisor', '', '   ', null, undefined]) {
      expect(isReservedRoleName(allowed)).toBe(false)
    }
  })

  it('respects an explicit module list override instead of the global registry', () => {
    registerModules([
      { id: 'warranty_claims', setup: { defaultRoleFeatures: { owner: ['warranty_claims.*'] } } },
    ])

    expect(isReservedRoleName('owner', [])).toBe(false)
    expect(isReservedRoleName('custom_seed', [{ setup: { defaultRoleFeatures: { custom_seed: ['x.view'] } } }])).toBe(true)
  })
})

describe('reserved role names and execution-principal prefixes (#13927)', () => {
  afterEach(() => {
    clearRegisteredModules()
  })

  it('exports the reserved technical prefixes for workflow and agent principals', () => {
    expect(RESERVED_EXECUTION_PRINCIPAL_ROLE_PREFIXES).toEqual(['principal:', 'agent:'])
  })

  describe('isReservedExecutionPrincipalRoleName', () => {
    it.each([
      'principal:workflow:def-1',
      'PRINCIPAL:workflow:def-1',
      '  principal:workflow:def-1  ',
      'principal:',
      'agent:support@org-1',
      'AGENT:support@org-1',
      '  Agent:legacy-agent  ',
      'agent:',
    ])('identifies reserved execution-principal role name %j', (name) => {
      expect(isReservedExecutionPrincipalRoleName(name)).toBe(true)
    })

    it.each([
      'superadmin',
      'admin',
      'employee',
      'principal',
      'Principal Engineer',
      'agent',
      'Sales Agent',
      'my-principal:role',
      'sub-agent:role',
      '',
      '   ',
      null,
      undefined,
    ])('does not treat %j as an execution-principal role name', (name) => {
      expect(isReservedExecutionPrincipalRoleName(name)).toBe(false)
    })
  })

  describe('isReservedRoleName', () => {
    it.each([
      'superadmin',
      'SUPERADMIN',
      '  admin  ',
      'employee',
      'principal:workflow:11111111-1111-4111-8111-111111111111',
      'PRINCIPAL:workflow:11111111-1111-4111-8111-111111111111',
      '  principal:custom  ',
      'agent:support.policy@22222222-2222-4222-8222-222222222222',
      'AGENT:legacy',
    ])('reserves %j', (name) => {
      expect(isReservedRoleName(name)).toBe(true)
    })

    it.each([
      'manager',
      'Principal Engineer',
      'Sales Agent',
      'principal_lead',
      'agent_reviewer',
      '',
      '   ',
      null,
      undefined,
    ])('allows ordinary role name %j', (name) => {
      expect(isReservedRoleName(name)).toBe(false)
    })
  })
})
