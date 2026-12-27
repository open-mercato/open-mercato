/**
 * @jest-environment node
 *
 * Regression tests for resolveCallApiRoleIds — the CALL_API role resolver
<<<<<<< HEAD
 * must resolve roles from the workflow instance's triggering user
 * (metadata.initiatedBy) when available, and only fall back to the
 * definition author for instances with no human initiator. This prevents
 * privilege escalation where any user with `workflows.instances.create`
 * could run an admin-authored workflow's CALL_API step with admin roles.
=======
 * must honor definition grants and otherwise use a manual initiator's roles.
 * Instances with no initiator, or with an unattended marker, must not fall
 * back to the author. Trigger/error-handler/process markers require a
 * definition grant. This prevents privilege escalation where any user with
 * `workflows.instances.create` could run an admin-authored workflow's
 * CALL_API step with admin roles.
>>>>>>> 5947c7b06f (fix(workflows): refuse unattended CALL_API author-role fallback (#13891) (#14298))
 */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('../../data/entities', () => ({
  WorkflowDefinition: class WorkflowDefinition {},
}))

jest.mock('../../../auth/data/entities', () => ({
  User: class User {},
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

<<<<<<< HEAD
import { resolveCallApiRoleIds, resolveWorkflowPrincipalUserId } from '../activity-executor'
=======
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  resolveCallApiPrincipal,
  resolveCallApiRoleIds,
  resolveWorkflowPrincipalUserId,
} from '../activity-executor'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import {
  findOneWithDecryption,
  findWithDecryption,
} from '@open-mercato/shared/lib/encryption/find'

// All persistence calls are intercepted by the decryption and execution-principal mocks.
const em = {} as EntityManager
const mockFindOne = findOneWithDecryption as jest.Mock
const mockFindMany = findWithDecryption as jest.Mock

const TENANT_ID = 'tenant-1'
const ORG_ID = 'org-1'
const DEFINITION_ID = 'def-1'
const AUTHOR_ID = 'author-admin'
const INITIATOR_ID = 'initiator-low-priv'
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
}: {
  authorExists?: boolean
  initiatorExists?: boolean
  authorRoleIds?: string[]
  initiatorRoleIds?: string[]
  definitionDeletedAt?: Date | null
  grantedFeatures?: string[] | null
  principalRoleIds?: string[]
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
    if (name === 'User') {
      if (filter.id === AUTHOR_ID && authorExists) return { id: AUTHOR_ID }
      if (filter.id === INITIATOR_ID && initiatorExists) return { id: INITIATOR_ID }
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
    const userCalls = calls.filter((c) => c.entity === 'User')
    expect(userCalls.map((c) => c.filter.id)).toEqual([INITIATOR_ID])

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
    expect(findOneCalls().some((call) => call.entity === 'User' && call.filter.id === AUTHOR_ID)).toBe(false)
  })

<<<<<<< HEAD
  test('falls back to the definition author for event-triggered instances with no initiator', async () => {
=======
  test('refuses legacy instances with no initiator instead of using the author', async () => {
>>>>>>> 5947c7b06f (fix(workflows): refuse unattended CALL_API author-role fallback (#13891) (#14298))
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
    const userCalls = findOneCalls().filter((c) => c.entity === 'User')
    expect(userCalls.map((c) => c.filter.id)).toEqual([INITIATOR_ID])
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
<<<<<<< HEAD
=======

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
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
