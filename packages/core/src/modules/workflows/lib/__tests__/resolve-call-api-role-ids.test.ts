/**
 * @jest-environment node
 *
 * Regression tests for resolveCallApiRoleIds — the CALL_API role resolver
 * must honor definition grants and otherwise use a manual initiator's roles.
 * Instances with no initiator, or with an unattended marker, must not fall
 * back to the author. Trigger/error-handler/process markers require a
 * definition grant. This prevents privilege escalation where any user with
 * `workflows.instances.create` could run an admin-authored workflow's
 * CALL_API step with admin roles.
 */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('../../data/entities', () => ({
  WorkflowDefinition: class WorkflowDefinition {},
}))

jest.mock('../../../directory/data/entities', () => ({
  Tenant: class Tenant {},
}))

jest.mock('../../../api_keys/data/entities', () => ({
  ApiKey: class ApiKey {},
}))

jest.mock('../../../auth/data/entities', () => ({
  User: class User {},
  UserAcl: class UserAcl {},
  UserRole: class UserRole {},
  Role: class Role {},
}))

const resolvePrincipalMock = jest.fn(async () => null as string | null)
jest.mock('../../../auth/lib/executionPrincipal', () => ({
  normalizeFeatureList: (value: unknown) =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [],
  provisionExecutionPrincipal: jest.fn(),
  resolveExecutionPrincipalUserId: (...args: unknown[]) => resolvePrincipalMock(...(args as [])),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import {
  isWorkflowActorActive,
  resolveCallApiPrincipal,
  resolveCallApiRoleIds,
  resolveWorkflowPrincipalUserId,
} from '../activity-executor'
import {
  findOneWithDecryption,
  findWithDecryption,
} from '@open-mercato/shared/lib/encryption/find'

// All persistence calls are intercepted by the decryption and execution-principal mocks.
const em = {} as EntityManager
const mockFindOne = findOneWithDecryption as jest.Mock
const mockFindMany = findWithDecryption as jest.Mock

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const ORG_ID = 'org-1'
const DEFINITION_ID = 'def-1'
const AUTHOR_ID = '20000000-0000-4000-8000-000000000001'
const INITIATOR_ID = '20000000-0000-4000-8000-000000000002'
const API_KEY_ID = '30000000-0000-4000-8000-000000000001'
const PRINCIPAL_ID = 'workflow-execution-principal'

type FindOneCall = { entity: string; filter: Record<string, unknown> }

function entityName(arg: unknown): string {
  if (typeof arg === 'function') return arg.name
  if (arg && typeof arg === 'object' && 'name' in (arg as Record<string, unknown>)) {
    return String((arg as { name?: string }).name)
  }
  return ''
}

function setupCommonStubs({
  authorExists = true,
  initiatorExists = true,
  authorRoleIds = ['role-admin'],
  initiatorRoleIds = ['role-low-priv'],
  definitionDeletedAt = null,
  grantedFeatures = null,
  principalRoleIds = ['role-granted'],
  initiatorState = {},
  tenantActive = true,
  apiKey = null,
}: {
  authorExists?: boolean
  initiatorExists?: boolean
  authorRoleIds?: string[]
  initiatorRoleIds?: string[]
  definitionDeletedAt?: Date | null
  grantedFeatures?: string[] | null
  principalRoleIds?: string[]
  initiatorState?: Record<string, unknown>
  tenantActive?: boolean
  apiKey?: Record<string, unknown> | null
} = {}) {
  mockFindOne.mockReset()
  mockFindMany.mockReset()
  resolvePrincipalMock.mockReset()
  resolvePrincipalMock.mockResolvedValue(PRINCIPAL_ID)

  mockFindOne.mockImplementation(async (_em: unknown, Entity: any, filter: Record<string, unknown>) => {
    const name = entityName(Entity)
    if (name === 'WorkflowDefinition') {
      return {
        id: filter.id,
        createdBy: AUTHOR_ID,
        tenantId: filter.tenantId,
        organizationId: ORG_ID,
        grantedFeatures,
        deletedAt: definitionDeletedAt,
      }
    }
    if (name === 'Tenant') return tenantActive ? { id: filter.id } : null
    if (name === 'ApiKey') return apiKey
    if (name === 'User') {
      const active = { tenantId: TENANT_ID, isConfirmed: true, anonymizedAt: null }
      if (filter.id === AUTHOR_ID && authorExists) return { id: AUTHOR_ID, ...active }
      if (filter.id === INITIATOR_ID && initiatorExists) return { id: INITIATOR_ID, ...active, ...initiatorState }
      if (filter.id === PRINCIPAL_ID) return { id: PRINCIPAL_ID }
      return null
    }
    return null
  })

  mockFindMany.mockImplementation(async (_em: unknown, Entity: any, filter: Record<string, unknown>) => {
    const name = entityName(Entity)
    if (name === 'UserRole') {
      const userFilter = filter.user as string | undefined
      const ids =
        userFilter === PRINCIPAL_ID
          ? principalRoleIds
          : userFilter === INITIATOR_ID
            ? initiatorRoleIds
            : authorRoleIds
      return ids.map((id) => ({ role: { id } }))
    }
    if (name === 'Role') {
      const idFilter = filter.id as { $in?: string[] } | string | undefined
      const ids = Array.isArray((idFilter as any)?.$in) ? (idFilter as any).$in : []
      return ids.map((id: string) => ({ id }))
    }
    return []
  })
}

function uniqueUserLookups(): unknown[] {
  return [...new Set(findOneCalls().filter((call) => call.entity === 'User').map((call) => call.filter.id))]
}

function findOneCalls(): FindOneCall[] {
  return mockFindOne.mock.calls.map((args) => ({
    entity: entityName(args[1]),
    filter: args[2] as Record<string, unknown>,
  }))
}

describe('resolveCallApiRoleIds', () => {
  test('uses the initiator\'s roles when metadata.initiatedBy is set, ignoring the author', async () => {
    setupCommonStubs({
      authorRoleIds: ['role-admin'],
      initiatorRoleIds: ['role-low-priv'],
    })

    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: INITIATOR_ID },
    })

    expect(result).toEqual(['role-low-priv'])

    const calls = findOneCalls()
    expect(uniqueUserLookups()).toEqual([INITIATOR_ID])

    // The definition IS read even when an initiator is present — it is the only
    // place a declared execution grant can be discovered, and a grant outranks
    // the initiator. With no grant declared the initiator still wins.
    const definitionCalls = calls.filter((c) => c.entity === 'WorkflowDefinition')
    expect(definitionCalls.length).toBe(1)
  })

  test('refuses to run when the initiator has no active scoped roles (never falls back to author)', async () => {
    setupCommonStubs({
      initiatorRoleIds: [],
      authorRoleIds: ['role-admin'],
    })

    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-2',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: INITIATOR_ID },
    })

    expect(result).toEqual([])

    const calls = findOneCalls()
    // Author user must not be consulted once initiator was resolved.
    expect(calls.some((c) => c.entity === 'User' && c.filter.id === AUTHOR_ID)).toBe(false)
  })

  test('refuses to run when the initiator user does not exist', async () => {
    setupCommonStubs({ initiatorExists: false })

    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-3',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: INITIATOR_ID },
    })

    expect(result).toEqual([])

    const calls = findOneCalls()
    expect(calls.some((c) => c.entity === 'User' && c.filter.id === AUTHOR_ID)).toBe(false)
  })

  test.each([
    ['trigger:on-person', null],
    ['trigger:on-person', ['customers.deals.view']],
    ['error-handler:failed-1', null],
    ['error-handler:failed-1', ['customers.deals.view']],
    ['process:exec-1', null],
    ['process:exec-1', ['customers.deals.view']],
  ] as const)('an unattended marker %s uses only the definition grant (%j)', async (initiatedBy, grantedFeatures) => {
    setupCommonStubs({ grantedFeatures: grantedFeatures ? [...grantedFeatures] : null })

    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-event',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy },
    })

    expect(result).toEqual(grantedFeatures ? ['role-granted'] : [])
    const userLookups = findOneCalls().filter((call) => call.entity === 'User')
    expect(userLookups.map((call) => call.filter.id)).toEqual(grantedFeatures ? [PRINCIPAL_ID] : [])
  })

  test('refuses legacy instances with no initiator instead of using the author', async () => {
    setupCommonStubs({ authorRoleIds: ['role-admin'] })

    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-4',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: null,
    })

    expect(result).toEqual([])

    const calls = findOneCalls()
    expect(calls.some((c) => c.entity === 'WorkflowDefinition')).toBe(true)
    expect(calls.some((c) => c.entity === 'User' && c.filter.id === AUTHOR_ID)).toBe(false)
  })

  test('refuses when metadata exists but initiatedBy is empty or whitespace-only', async () => {
    setupCommonStubs({ authorRoleIds: ['role-admin'] })

    const nullResult = await resolveCallApiRoleIds(em, {
      id: 'inst-5',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: null },
    })

    expect(nullResult).toEqual([])

    const blankResult = await resolveCallApiRoleIds(em, {
      id: 'inst-5-blank',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: '   ' },
    })

    expect(blankResult).toEqual([])
    expect(findOneCalls().some((c) => c.entity === 'User')).toBe(false)
  })

  test('trims padded manual initiatedBy in resolveCallApiRoleIds', async () => {
    setupCommonStubs({ initiatorRoleIds: ['role-low-priv'] })

    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-padded',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: `  ${INITIATOR_ID}  ` },
    })

    expect(result).toEqual(['role-low-priv'])
    expect(uniqueUserLookups()).toEqual([INITIATOR_ID])
  })

  test('a soft-deleted definition never mints a key without an initiator', async () => {
    setupCommonStubs({ definitionDeletedAt: new Date() })

    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-6',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: null,
    })

    expect(result).toEqual([])
    const definitionCall = findOneCalls().find((c) => c.entity === 'WorkflowDefinition')
    expect(definitionCall).toBeDefined()
    expect(definitionCall!.filter.deletedAt).toBeUndefined()
    expect(findOneCalls().some((c) => c.entity === 'User' && c.filter.id === AUTHOR_ID)).toBe(false)
  })

  test('returns empty array without querying User for api_key: initiators', async () => {
    setupCommonStubs({ authorRoleIds: ['role-admin'] })

    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-api-key',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: 'api_key:00000000-0000-4000-8000-000000000099' },
    })

    expect(result).toEqual([])
    expect(findOneCalls().some((c) => c.entity === 'User')).toBe(false)
  })

  test('returns empty array when no definitionId', async () => {
    setupCommonStubs()
    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-7',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: '',
      metadata: { initiatedBy: INITIATOR_ID },
    })
    expect(result).toEqual([])
  })
})

describe('a definition declaring grantedFeatures outranks both the initiator and the author', () => {
  test('CALL_API mints its one-time key from the definition principal, not the admin who started the run', async () => {
    setupCommonStubs({ grantedFeatures: ['customers.deals.view'], initiatorRoleIds: ['role-admin'] })

    const result = await resolveCallApiRoleIds(em, {
      id: 'inst-granted',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: INITIATOR_ID },
    })

    // Without this, a granted workflow started by an admin would route straight
    // around its own grant through a CALL_API activity.
    expect(result).toEqual(['role-granted'])
    expect(findOneCalls().some((c) => c.entity === 'User' && c.filter.id === INITIATOR_ID)).toBe(false)
  })

  test('CALL_API refuses when the declared grant has no provisioned principal', async () => {
    setupCommonStubs({ grantedFeatures: ['customers.deals.view'] })
    resolvePrincipalMock.mockResolvedValue(null)

    await expect(
      resolveCallApiRoleIds(em, {
        id: 'inst-granted',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: { initiatedBy: INITIATOR_ID },
      }),
    ).rejects.toThrow('execution principal is not provisioned')
  })

  test('INVOKE_AGENT runs as the definition principal rather than the initiator', async () => {
    setupCommonStubs({ grantedFeatures: ['customers.deals.view'] })

    const userId = await resolveWorkflowPrincipalUserId(em, {
      id: 'inst-granted',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: INITIATOR_ID },
    })

    expect(userId).toBe(PRINCIPAL_ID)
  })

  test('an event-triggered INVOKE_AGENT requires a provisioned workflow grant', async () => {
    const instance = {
      id: 'inst-event',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      definitionId: DEFINITION_ID,
      metadata: { initiatedBy: 'trigger:deal-created', labels: { trigger_id: 'deal-created' } },
    }

    setupCommonStubs()
    await expect(resolveWorkflowPrincipalUserId(em, instance)).resolves.toBeNull()

    setupCommonStubs({ grantedFeatures: ['customers.deals.view'] })
    await expect(resolveWorkflowPrincipalUserId(em, instance)).resolves.toBe(PRINCIPAL_ID)
  })

  test('REGRESSION: without a grant, INVOKE_AGENT uses the initiator and refuses a missing one', async () => {
    setupCommonStubs()

    expect(
      await resolveWorkflowPrincipalUserId(em, {
        id: 'inst-a',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: { initiatedBy: INITIATOR_ID },
      }),
    ).toBe(INITIATOR_ID)

    expect(
      await resolveWorkflowPrincipalUserId(em, {
        id: 'inst-b',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: null,
      }),
    ).toBeNull()

    expect(
      await resolveWorkflowPrincipalUserId(em, {
        id: 'inst-c',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: { initiatedBy: 'error-handler:failed-1' },
      }),
    ).toBeNull()

    expect(
      await resolveWorkflowPrincipalUserId(em, {
        id: 'inst-d',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: { initiatedBy: '   ' },
      }),
    ).toBeNull()

    expect(
      await resolveWorkflowPrincipalUserId(em, {
        id: 'inst-e',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: { initiatedBy: `  ${INITIATOR_ID}  ` },
      }),
    ).toBe(INITIATOR_ID)
  })
})

describe('resolveCallApiPrincipal', () => {
  test('returns the initiator actingUserId alongside active roles', async () => {
    setupCommonStubs({
      authorRoleIds: ['role-admin'],
      initiatorRoleIds: ['role-low-priv'],
    })

    await expect(
      resolveCallApiPrincipal(em, {
        id: 'inst-1',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: { initiatedBy: INITIATOR_ID },
      }),
    ).resolves.toEqual({
      roleIds: ['role-low-priv'],
      actingUserId: INITIATOR_ID,
    })
  })

  test('returns null actingUserId when initiator has no active roles', async () => {
    setupCommonStubs({ initiatorRoleIds: [], authorRoleIds: ['role-admin'] })

    await expect(
      resolveCallApiPrincipal(em, {
        id: 'inst-2',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: { initiatedBy: INITIATOR_ID },
      }),
    ).resolves.toEqual({
      roleIds: [],
      actingUserId: null,
    })
  })

  test('refuses instances without an initiator or execution grant instead of falling back to the definition author', async () => {
    setupCommonStubs({ authorRoleIds: ['role-admin'] })

    await expect(
      resolveCallApiPrincipal(em, {
        id: 'inst-3',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: null,
      }),
    ).resolves.toEqual({
      roleIds: [],
      actingUserId: null,
    })
  })

  test('leaves actingUserId null for definitions declaring their own execution grant', async () => {
    setupCommonStubs({
      grantedFeatures: ['customers.deals.view'],
      initiatorRoleIds: ['role-admin'],
      principalRoleIds: ['role-granted'],
    })

    await expect(
      resolveCallApiPrincipal(em, {
        id: 'inst-granted',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        definitionId: DEFINITION_ID,
        metadata: { initiatedBy: INITIATOR_ID },
      }),
    ).resolves.toEqual({
      roleIds: ['role-granted'],
      actingUserId: null,
    })
  })
})

describe('a run stops acting when its account may no longer act', () => {
  const manualRun = {
    id: 'inst-active',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    definitionId: DEFINITION_ID,
    metadata: { initiatedBy: INITIATOR_ID },
  }

  test.each([
    ['deactivated', { initiatorState: { isConfirmed: false } }],
    ['anonymized', { initiatorState: { anonymizedAt: new Date() } }],
    ['deleted', { initiatorExists: false }],
    ['in a suspended tenant', { tenantActive: false }],
  ])('CALL_API and INVOKE_AGENT refuse a starter that is %s', async (_state, stubs) => {
    setupCommonStubs(stubs)

    await expect(resolveCallApiPrincipal(em, manualRun)).resolves.toEqual({
      roleIds: [],
      actingUserId: null,
      inactive: true,
    })
    await expect(resolveWorkflowPrincipalUserId(em, manualRun)).resolves.toBeNull()
    await expect(isWorkflowActorActive(em, manualRun, INITIATOR_ID)).resolves.toBe(false)
    expect(uniqueUserLookups()).not.toContain(AUTHOR_ID)
  })

  test('an active starter keeps acting under their own identity', async () => {
    setupCommonStubs()

    await expect(resolveWorkflowPrincipalUserId(em, manualRun)).resolves.toBe(INITIATOR_ID)
    await expect(isWorkflowActorActive(em, manualRun, INITIATOR_ID)).resolves.toBe(true)
  })

  test('an execution principal is never confirmed and still acts while its tenant is active', async () => {
    setupCommonStubs({ grantedFeatures: ['customers.deals.view'], initiatorState: { isConfirmed: false } })

    await expect(resolveCallApiPrincipal(em, manualRun)).resolves.toEqual({
      roleIds: ['role-granted'],
      actingUserId: null,
    })
    await expect(isWorkflowActorActive(em, manualRun, PRINCIPAL_ID)).resolves.toBe(true)
  })

  test('an execution principal stops with its tenant', async () => {
    setupCommonStubs({ grantedFeatures: ['customers.deals.view'], tenantActive: false })

    await expect(resolveCallApiPrincipal(em, manualRun)).resolves.toMatchObject({ roleIds: [], inactive: true })
    await expect(resolveWorkflowPrincipalUserId(em, manualRun)).resolves.toBeNull()
  })

  test('queued work recorded for the starter is refused once the definition declares a grant', async () => {
    setupCommonStubs({ grantedFeatures: ['customers.deals.view'] })

    await expect(isWorkflowActorActive(em, manualRun, INITIATOR_ID)).resolves.toBe(false)
  })

  test.each([
    ['live', { expiresAt: null }, true],
    ['expired', { expiresAt: new Date(0) }, false],
    ['deleted', null, false],
  ])('a run started with an API key that is %s', async (_state, key, active) => {
    setupCommonStubs({ apiKey: key && { id: API_KEY_ID, tenantId: TENANT_ID, createdBy: AUTHOR_ID, ...key } })
    const initiatedBy = `api_key:${API_KEY_ID}`

    await expect(resolveWorkflowPrincipalUserId(em, { ...manualRun, metadata: { initiatedBy } }))
      .resolves.toBe(active ? initiatedBy : null)
  })
})
