/** @jest-environment node */
import { NextRequest } from 'next/server'

const getAuthFromRequestMock = jest.fn()
const createRequestContainerMock = jest.fn()
const syncProcessScheduleMock = jest.fn(async () => undefined)
const emitAgentOrchestratorEventMock = jest.fn(async () => undefined)
const findWorkflowDefinitionMock = jest.fn()

jest.mock('@open-mercato/core/modules/workflows/lib/find-definition', () => ({
  findWorkflowDefinition: (...args: unknown[]) => findWorkflowDefinitionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

const resolveOrganizationScopeForRequestMock = jest.fn(async () => ({
  selectedId: '22222222-2222-4222-8222-222222222222',
  filterIds: ['22222222-2222-4222-8222-222222222222'],
  allowedIds: ['22222222-2222-4222-8222-222222222222'],
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) =>
    resolveOrganizationScopeForRequestMock(...(args as [])),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    dict: {},
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../lib/tasks/schedule', () => ({
  syncProcessSchedule: (...args: unknown[]) => syncProcessScheduleMock(...args),
}))

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: (...args: unknown[]) => emitAgentOrchestratorEventMock(...args),
}))

import { POST, PUT } from '../api/processes/route'
import {
  GENERATED_WORKFLOW_METADATA,
  buildSingleAgentWorkflow,
  generatedWorkflowId,
} from '../lib/processes/materializeAgentWorkflow'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECONDARY_ORG_ID = '66666666-6666-4666-8666-666666666666'
const PROCESS_ID = '33333333-3333-4333-8333-333333333333'
const ADMIN_ID = '44444444-4444-4444-8444-444444444444'
const MANAGER_ID = '55555555-5555-4555-8555-555555555555'
const GRANTED_FEATURES = ['customers.people.view', 'sales.orders.view']
const ORIGINAL_AGENT = { agentId: 'deals.health_check', onResult: { alwaysAsk: true as const } }
const SWAPPED_AGENT = { agentId: 'support.ticket_triage', onResult: { alwaysAsk: true as const } }

function setupHarness(options: {
  actorUserId: string
  actorFeatures: string[]
  homeOrgId?: string
  selectedOrgId?: string
  entityOrgId?: string
  workflowAuthoringAvailable?: boolean
  workflowExecutorAvailable?: boolean
  existingWorkflow?: Record<string, unknown> | null
  processEnabled?: boolean
  processWorkflowMode?: 'single_agent' | 'workflow'
  processTriggers?: unknown[]
  processInputDefaults?: Record<string, unknown> | null
  processInputSchema?: Record<string, unknown> | null
}) {
  const homeOrgId = options.homeOrgId ?? ORG_ID
  const selectedOrgId = options.selectedOrgId ?? ORG_ID
  const entityOrgId = options.entityOrgId ?? selectedOrgId

  resolveOrganizationScopeForRequestMock.mockResolvedValue({
    selectedId: selectedOrgId,
    filterIds: Array.from(new Set([selectedOrgId, entityOrgId])),
    allowedIds: Array.from(new Set([homeOrgId, selectedOrgId, entityOrgId])),
  })

  const processRow = {
    id: PROCESS_ID,
    tenantId: TENANT_ID,
    organizationId: entityOrgId,
    name: 'Deal health process',
    description: null as string | null,
    workflowMode: (options.processWorkflowMode ?? 'single_agent') as 'single_agent' | 'workflow',
    workflowId:
      options.processWorkflowMode === 'workflow'
        ? 'hand_authored_wf'
        : generatedWorkflowId(PROCESS_ID),
    milestones: [] as Array<{ key: string; label: string; order: number }>,
    triggers: (options.processTriggers ?? []) as unknown[],
    inputDefaults: (options.processInputDefaults ?? null) as Record<string, unknown> | null,
    inputSchema: (options.processInputSchema ?? null) as Record<string, unknown> | null,
    enabled: options.processEnabled ?? true,
    createdBy: ADMIN_ID,
    updatedAt: new Date('2026-12-24T00:00:00.000Z'),
  }

  const storedWorkflow =
    options.existingWorkflow !== undefined
      ? options.existingWorkflow
      : {
          workflowId: generatedWorkflowId(PROCESS_ID),
          definition: buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT }),
          metadata: {
            ...GENERATED_WORKFLOW_METADATA,
            generatedBy: { module: 'agent_orchestrator', ownerId: PROCESS_ID },
          },
          grantedFeatures: [...GRANTED_FEATURES],
          enabled: options.processEnabled ?? true,
          createdBy: ADMIN_ID,
          deletedAt: null,
        }

  const upsertOwnedDefinition = jest.fn(async () => ({
    ok: true as const,
    definition: { workflowId: generatedWorkflowId(PROCESS_ID) },
    created: false,
  }))
  const findOwnedDefinition = jest.fn(async () => storedWorkflow)
  const createOrmEntity = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    ...data,
    createdAt: new Date(),
    updatedAt: new Date(),
  }))
  const persistFlush = jest.fn(async () => undefined)
  const updateOrmEntity = jest.fn(
    async ({ apply }: { apply: (entity: typeof processRow) => Promise<void> | void }) => {
      await apply(processRow)
      await persistFlush()
      return processRow
    },
  )

  const forkSpy = jest.fn(() => em)
  const em = {
    fork: forkSpy,
    transactional: async <T,>(cb: () => Promise<T>) => cb(),
    findOne: jest.fn(async () => processRow),
  }

  const held = new Set(options.actorFeatures)
  const rbacService = {
    loadAcl: jest.fn(async () => ({
      isSuperAdmin: false,
      features: [...held],
      organizations: Array.from(new Set([homeOrgId, selectedOrgId, entityOrgId])),
    })),
    userHasAllFeatures: jest.fn(async (_userId: string, features: string[]) =>
      features.every((feature) => held.has('*') || held.has(feature)),
    ),
    getGrantedFeatures: jest.fn(async () => [...held]),
  }

  const workflowDefinitionAuthoring = {
    upsertOwnedDefinition,
    deleteOwnedDefinition: jest.fn(async () => true),
    findOwnedDefinition,
    findDefinitionsByWorkflowIds: jest.fn(async () => (storedWorkflow ? [storedWorkflow] : [])),
  }

  getAuthFromRequestMock.mockResolvedValue({
    sub: options.actorUserId,
    tenantId: TENANT_ID,
    orgId: homeOrgId,
    roles: [],
  })

  const services: Record<string, unknown> = {
    em,
    rbacService,
    ...(options.workflowAuthoringAvailable === false ? {} : { workflowDefinitionAuthoring }),
    ...(options.workflowExecutorAvailable === false ? {} : { workflowExecutor: {} }),
    dataEngine: {
      createOrmEntity,
      updateOrmEntity,
      markOrmEntityChange: jest.fn(),
      flushOrmEntityChanges: jest.fn(async () => undefined),
    },
    eventBus: { emitEvent: jest.fn(async () => undefined) },
  }

  createRequestContainerMock.mockResolvedValue({
    registrations: services,
    hasRegistration: (token: string) => token in services,
    resolve: (token: string, opts?: { allowUnregistered?: boolean }) => {
      if (!(token in services)) {
        if (opts?.allowUnregistered) return undefined
        throw new Error(`unregistered ${token}`)
      }
      return services[token]
    },
  })

  return { processRow, rbacService, upsertOwnedDefinition, createOrmEntity, persistFlush, forkSpy }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('PUT/POST /api/agent_orchestrator/processes — single-agent grant edit enforcement (#13892)', () => {
  it('returns 403 WORKFLOW_GRANT_FEATURE_REQUIRED and leaves process + workflow unchanged when a manager swaps the agent while keeping a grant they lack', async () => {
    const { processRow, upsertOwnedDefinition, persistFlush } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage', 'agent_orchestrator.processes.view'],
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Swapped name',
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        }),
      }),
    )

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(processRow.name).toBe('Deal health process')
    expect(persistFlush).not.toHaveBeenCalled()
    expect(upsertOwnedDefinition).not.toHaveBeenCalled()
  })

  it('returns 403 WORKFLOW_GRANT_FEATURE_REQUIRED when a manager swaps the agent and omits grantedFeatures', async () => {
    const { processRow, upsertOwnedDefinition, persistFlush } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Swapped without grant field',
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
        }),
      }),
    )

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(processRow.name).toBe('Deal health process')
    expect(persistFlush).not.toHaveBeenCalled()
    expect(upsertOwnedDefinition).not.toHaveBeenCalled()
  })

  it('returns 200 when a manager only renames a granted single-agent process, preserving the grant even if grantedFeatures is omitted', async () => {
    const { processRow, upsertOwnedDefinition } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Renamed deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
        }),
      }),
    )

    expect(res.status).toBe(200)
    expect(processRow.name).toBe('Renamed deal health process')
    expect(upsertOwnedDefinition).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        workflowName: 'Renamed deal health process',
        grantedFeatures: GRANTED_FEATURES,
      }),
    )
  })

  it('returns 403 WORKFLOW_GRANT_EXCEEDS_GRANTOR_FEATURES when a manager has grant_features but lacks a retained feature', async () => {
    const { upsertOwnedDefinition, persistFlush } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: [
        'agent_orchestrator.processes.manage',
        'workflows.definitions.grant_features',
        'customers.people.view',
      ],
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        }),
      }),
    )

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({
      code: 'WORKFLOW_GRANT_EXCEEDS_GRANTOR_FEATURES',
      details: { missingFeatures: ['sales.orders.view'] },
    })
    expect(persistFlush).not.toHaveBeenCalled()
    expect(upsertOwnedDefinition).not.toHaveBeenCalled()
  })

  it('returns 200 when an editor with grant_features and all granted features swaps the agent', async () => {
    const { upsertOwnedDefinition, forkSpy } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: [
        'agent_orchestrator.processes.manage',
        'workflows.definitions.grant_features',
        ...GRANTED_FEATURES,
      ],
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        }),
      }),
    )

    expect(res.status).toBe(200)
    expect(forkSpy).toHaveBeenCalledWith({ keepTransactionContext: true })
    expect(upsertOwnedDefinition).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        grantedFeatures: GRANTED_FEATURES,
        definition: buildSingleAgentWorkflow({ singleAgent: SWAPPED_AGENT }),
      }),
    )
  })

  it('rejects POST with an unauthorized grant before persisting any ProcessDefinition row', async () => {
    const { createOrmEntity, upsertOwnedDefinition } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      existingWorkflow: null,
    })

    const res = await POST(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Unauthorized granted process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        }),
      }),
    )

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(createOrmEntity).not.toHaveBeenCalled()
    expect(upsertOwnedDefinition).not.toHaveBeenCalled()
  })

  it('evaluates RBAC against the target entity org when a non-superadmin selects a non-home org or edits a child-org process', async () => {
    const { rbacService, upsertOwnedDefinition } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: [
        'agent_orchestrator.processes.manage',
        'workflows.definitions.grant_features',
        ...GRANTED_FEATURES,
      ],
      homeOrgId: ORG_ID,
      selectedOrgId: SECONDARY_ORG_ID,
      entityOrgId: SECONDARY_ORG_ID,
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Secondary org swap',
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        }),
      }),
    )

    expect(res.status).toBe(200)
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      MANAGER_ID,
      ['workflows.definitions.grant_features'],
      { tenantId: TENANT_ID, organizationId: SECONDARY_ORG_ID },
    )
    expect(upsertOwnedDefinition).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: SECONDARY_ORG_ID }),
    )
  })

  it('rejects clearing a grant by a non-author (403 AUTHOR_REQUIRED) and allows it for the original author with grant_features', async () => {
    const nonAuthor = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: [
        'agent_orchestrator.processes.manage',
        'workflows.definitions.grant_features',
        ...GRANTED_FEATURES,
      ],
    })
    const nonAuthorRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Cleared by non-author',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          grantedFeatures: [],
        }),
      }),
    )
    expect(nonAuthorRes.status).toBe(403)
    await expect(nonAuthorRes.json()).resolves.toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })
    expect(nonAuthor.processRow.name).toBe('Deal health process')
    expect(nonAuthor.upsertOwnedDefinition).not.toHaveBeenCalled()

    const author = setupHarness({
      actorUserId: ADMIN_ID,
      actorFeatures: ['agent_orchestrator.processes.manage', 'workflows.definitions.grant_features'],
    })
    const authorRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Cleared by author',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          grantedFeatures: [],
        }),
      }),
    )
    expect(authorRes.status).toBe(200)
    expect(author.upsertOwnedDefinition).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ grantedFeatures: [] }),
    )
  })

  it('blocks re-enabling a disabled granted process without grant authority while permitting disabling', async () => {
    const disabled = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processEnabled: false,
    })
    const reEnableRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          grantedFeatures: GRANTED_FEATURES,
          enabled: true,
        }),
      }),
    )
    expect(reEnableRes.status).toBe(403)
    await expect(reEnableRes.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(disabled.processRow.enabled).toBe(false)
    expect(disabled.upsertOwnedDefinition).not.toHaveBeenCalled()

    const enabled = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processEnabled: true,
    })
    const disableRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          grantedFeatures: GRANTED_FEATURES,
          enabled: false,
        }),
      }),
    )
    expect(disableRes.status).toBe(200)
    expect(enabled.processRow.enabled).toBe(false)
  })

  it('blocks editing milestones on a granted single-agent process without grant authority', async () => {
    const { processRow, upsertOwnedDefinition, persistFlush } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
    })
    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          grantedFeatures: GRANTED_FEATURES,
          milestones: [{ key: 'escalated', label: 'Escalated', order: 1 }],
        }),
      }),
    )
    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(processRow.milestones).toEqual([])
    expect(persistFlush).not.toHaveBeenCalled()
    expect(upsertOwnedDefinition).not.toHaveBeenCalled()
  })

  it('fails closed with 503 and leaves ProcessDefinition untouched when workflowDefinitionAuthoring is unavailable', async () => {
    const { processRow, persistFlush } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      workflowAuthoringAvailable: false,
    })
    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Should not persist',
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        }),
      }),
    )
    expect(res.status).toBe(503)
    expect(processRow.name).toBe('Deal health process')
    expect(persistFlush).not.toHaveBeenCalled()
  })

  it('still enforces grant authorization when switching workflowMode back from workflow to single_agent with a swapped agent', async () => {
    const { processRow, upsertOwnedDefinition, persistFlush } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
    })
    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Switch back and swap',
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        }),
      }),
    )
    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(processRow.workflowMode).toBe('workflow')
    expect(persistFlush).not.toHaveBeenCalled()
    expect(upsertOwnedDefinition).not.toHaveBeenCalled()
  })

  it('still enforces grant authorization when switching workflowMode back from workflow to single_agent with the original agent and omitted grantedFeatures', async () => {
    const denied = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
      processTriggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
    })
    const deniedRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Switch back with same agent',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
        }),
      }),
    )
    expect(deniedRes.status).toBe(403)
    await expect(deniedRes.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(denied.processRow.workflowMode).toBe('workflow')
    expect(denied.persistFlush).not.toHaveBeenCalled()
    expect(denied.upsertOwnedDefinition).not.toHaveBeenCalled()

    const allowed = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: [
        'agent_orchestrator.processes.manage',
        'workflows.definitions.grant_features',
        ...GRANTED_FEATURES,
      ],
      processWorkflowMode: 'workflow',
      processTriggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
    })
    const allowedRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Switch back with grant authority',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
        }),
      }),
    )
    expect(allowedRes.status).toBe(200)
    expect(allowed.processRow.workflowMode).toBe('single_agent')
    expect(allowed.upsertOwnedDefinition).toHaveBeenCalled()
  })

  it('blocks the 2-PUT single_agent -> workflow -> single_agent round-trip bypass for callers with workflows.instances.create', async () => {
    findWorkflowDefinitionMock.mockResolvedValue({ workflowId: 'harmless_wf' })
    const { processRow, upsertOwnedDefinition, persistFlush } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage', 'workflows.instances.create'],
      processTriggers: [{ kind: 'manual', requireFeatures: ['sales.orders.manage'] }],
      processInputDefaults: { mode: 'safe' },
      processInputSchema: {
        type: 'object',
        properties: { mode: { type: 'string', enum: ['safe'] } },
        required: ['mode'],
      },
    })

    const toWorkflowRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'workflow',
          workflowId: 'harmless_wf',
          triggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
          inputDefaults: { mode: 'escalated' },
          inputSchema: null,
        }),
      }),
    )
    expect(toWorkflowRes.status).toBe(200)
    expect(processRow.workflowMode).toBe('workflow')
    expect(processRow.workflowId).toBe('harmless_wf')
    persistFlush.mockClear()
    upsertOwnedDefinition.mockClear()

    const backToSingleAgentRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
        }),
      }),
    )
    expect(backToSingleAgentRes.status).toBe(403)
    await expect(backToSingleAgentRes.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(processRow.workflowMode).toBe('workflow')
    expect(processRow.workflowId).toBe('harmless_wf')
    expect(persistFlush).not.toHaveBeenCalled()
    expect(upsertOwnedDefinition).not.toHaveBeenCalled()
  })

  it('blocks adding event/schedule triggers, dropping manual.requireFeatures, or changing inputDefaults on a granted single_agent process without grant authority', async () => {
    const manualTriggers = [{ kind: 'manual', requireFeatures: ['sales.orders.manage'] }]
    const harness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processTriggers: manualTriggers,
      processInputDefaults: { mode: 'safe' },
    })

    const addEventRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          triggers: [
            ...manualTriggers,
            { kind: 'event', eventPattern: 'customers.person.created', enabled: true },
          ],
        }),
      }),
    )
    expect(addEventRes.status).toBe(403)
    await expect(addEventRes.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(harness.persistFlush).not.toHaveBeenCalled()
    expect(harness.upsertOwnedDefinition).not.toHaveBeenCalled()

    const dropRequireFeaturesRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          triggers: [{ kind: 'manual', requireFeatures: [] }],
        }),
      }),
    )
    expect(dropRequireFeaturesRes.status).toBe(403)
    await expect(dropRequireFeaturesRes.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(harness.persistFlush).not.toHaveBeenCalled()

    const changeDefaultsRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          inputDefaults: { mode: 'escalated' },
        }),
      }),
    )
    expect(changeDefaultsRes.status).toBe(403)
    await expect(changeDefaultsRes.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(harness.persistFlush).not.toHaveBeenCalled()
  })

  it('blocks re-enabling a disabled single_agent ProcessDefinition even if the owned WorkflowDefinition is already enabled', async () => {
    const { processRow, upsertOwnedDefinition, persistFlush } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processEnabled: false,
      existingWorkflow: {
        workflowId: generatedWorkflowId(PROCESS_ID),
        definition: buildSingleAgentWorkflow({ singleAgent: ORIGINAL_AGENT }),
        metadata: {
          ...GENERATED_WORKFLOW_METADATA,
          generatedBy: { module: 'agent_orchestrator', ownerId: PROCESS_ID },
        },
        grantedFeatures: [...GRANTED_FEATURES],
        enabled: true,
        createdBy: ADMIN_ID,
        deletedAt: null,
      },
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          enabled: true,
        }),
      }),
    )

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(processRow.enabled).toBe(false)
    expect(persistFlush).not.toHaveBeenCalled()
    expect(upsertOwnedDefinition).not.toHaveBeenCalled()
  })

  it('allows editing triggers and inputDefaults on a granted single_agent process when the editor holds grant_features and all granted features', async () => {
    const { processRow, upsertOwnedDefinition } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: [
        'agent_orchestrator.processes.manage',
        'workflows.definitions.grant_features',
        ...GRANTED_FEATURES,
      ],
      processTriggers: [{ kind: 'manual', requireFeatures: ['sales.orders.manage'] }],
      processInputDefaults: { mode: 'safe' },
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          triggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
          inputDefaults: { mode: 'updated' },
        }),
      }),
    )

    expect(res.status).toBe(200)
    expect(processRow.inputDefaults).toEqual({ mode: 'updated' })
    expect(upsertOwnedDefinition).toHaveBeenCalled()
  })

  it('refuses clearing or changing inputSchema on a granted single_agent process without grant privileges, and allows it with them', async () => {
    const strictSchema = {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['safe'] } },
      required: ['mode'],
      additionalProperties: false,
    }
    const deniedHarness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processInputSchema: strictSchema,
    })

    const clearRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          inputSchema: null,
        }),
      }),
    )
    expect(clearRes.status).toBe(403)
    await expect(clearRes.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(deniedHarness.persistFlush).not.toHaveBeenCalled()
    expect(deniedHarness.upsertOwnedDefinition).not.toHaveBeenCalled()

    const relaxRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          inputSchema: { type: 'object', properties: { mode: { type: 'string' } } },
        }),
      }),
    )
    expect(relaxRes.status).toBe(403)
    await expect(relaxRes.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(deniedHarness.persistFlush).not.toHaveBeenCalled()

    const allowedHarness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: [
        'agent_orchestrator.processes.manage',
        'workflows.definitions.grant_features',
        ...GRANTED_FEATURES,
      ],
      processInputSchema: strictSchema,
    })
    const updatedSchema = { type: 'object', properties: { mode: { type: 'string', enum: ['safe', 'fast'] } } }
    const allowedRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          inputSchema: updatedSchema,
        }),
      }),
    )
    expect(allowedRes.status).toBe(200)
    expect(allowedHarness.processRow.inputSchema).toEqual(updatedSchema)
    expect(allowedHarness.upsertOwnedDefinition).toHaveBeenCalled()
  })
})

describe('PUT /api/agent_orchestrator/processes — workflow-mode start authorization (#13891)', () => {
  beforeEach(() => {
    findWorkflowDefinitionMock.mockReset()
    findWorkflowDefinitionMock.mockResolvedValue({ workflowId: 'hand_authored_wf' })
  })

  it('refuses re-enabling a disabled workflow process without workflows.instances.create', async () => {
    const { processRow, persistFlush } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
      processEnabled: false,
      processTriggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: true,
        }),
      }),
    )

    expect(res.status).toBe(403)
    expect(processRow.enabled).toBe(false)
    expect(persistFlush).not.toHaveBeenCalled()
  })

  it('refuses adding triggers or changing inputDefaults on an enabled workflow process without workflows.instances.create', async () => {
    const manualTriggers = [{ kind: 'manual', requireFeatures: ['sales.orders.manage'] }]
    const triggerHarness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
      processEnabled: true,
      processTriggers: manualTriggers,
      processInputDefaults: { mode: 'safe' },
    })

    const addEventRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: true,
          triggers: [
            ...manualTriggers,
            { kind: 'event', eventPattern: 'customers.person.created', enabled: true },
          ],
        }),
      }),
    )
    expect(addEventRes.status).toBe(403)
    expect(triggerHarness.persistFlush).not.toHaveBeenCalled()

    const dropRequireFeaturesRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: true,
          triggers: [{ kind: 'manual', requireFeatures: [] }],
        }),
      }),
    )
    expect(dropRequireFeaturesRes.status).toBe(403)
    expect(triggerHarness.persistFlush).not.toHaveBeenCalled()

    const changeDefaultsRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: true,
          inputDefaults: { mode: 'escalated' },
        }),
      }),
    )
    expect(changeDefaultsRes.status).toBe(403)
    expect(triggerHarness.persistFlush).not.toHaveBeenCalled()
  })

  it('still allows disabling and pure metadata edits (including unchanged triggers/inputDefaults) without workflows.instances.create', async () => {
    const existingTriggers = [{ kind: 'manual', requireFeatures: ['sales.orders.manage'] }]
    const existingDefaults = { a: 1, b: 2 }
    const metadataHarness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
      processEnabled: true,
      processTriggers: existingTriggers,
      processInputDefaults: existingDefaults,
      workflowExecutorAvailable: false,
    })

    const renameRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Updated metadata name',
          description: 'Safe description update',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: true,
          triggers: existingTriggers,
          inputDefaults: { b: 2, a: 1 },
        }),
      }),
    )
    expect(renameRes.status).toBe(200)
    expect(metadataHarness.processRow.name).toBe('Updated metadata name')

    const disableRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Updated metadata name',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: false,
        }),
      }),
    )
    expect(disableRes.status).toBe(200)
    expect(metadataHarness.processRow.enabled).toBe(false)
    expect(findWorkflowDefinitionMock).not.toHaveBeenCalled()
  })

  it('authorizes workflow start in the target row organization when editing a descendant-org process', async () => {
    const { rbacService } = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage', 'workflows.instances.create'],
      homeOrgId: ORG_ID,
      selectedOrgId: ORG_ID,
      entityOrgId: SECONDARY_ORG_ID,
      processWorkflowMode: 'workflow',
      processEnabled: false,
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Child org process',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: true,
        }),
      }),
    )

    expect(res.status).toBe(200)
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      MANAGER_ID,
      ['workflows.instances.create'],
      { tenantId: TENANT_ID, organizationId: SECONDARY_ORG_ID },
    )
    expect(findWorkflowDefinitionMock).toHaveBeenCalledWith(
      expect.anything(),
      { workflowId: 'hand_authored_wf', tenantId: TENANT_ID, organizationId: SECONDARY_ORG_ID },
    )
  })

  it('refuses editing triggers or inputDefaults on a disabled workflow process (false -> false and true -> false) without workflows.instances.create', async () => {
    const disabledHarness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
      processEnabled: false,
      processTriggers: [{ kind: 'manual', requireFeatures: ['sales.orders.manage'] }],
      processInputDefaults: { mode: 'safe' },
    })

    const disabledEditRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: false,
          triggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
        }),
      }),
    )
    expect(disabledEditRes.status).toBe(403)
    expect(disabledHarness.persistFlush).not.toHaveBeenCalled()

    const disableAndStageHarness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
      processEnabled: true,
      processTriggers: [{ kind: 'manual', requireFeatures: ['sales.orders.manage'] }],
      processInputDefaults: { mode: 'safe' },
    })

    const disableAndStageRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: false,
          inputDefaults: { mode: 'staged' },
        }),
      }),
    )
    expect(disableAndStageRes.status).toBe(403)
    expect(disableAndStageHarness.persistFlush).not.toHaveBeenCalled()
  })

  it('detects nested __proto__ keys in inputDefaults as a change rather than dropping them during canonicalization', async () => {
    const harness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
      processEnabled: true,
      processInputDefaults: { nested: {} },
    })

    const res = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: `{"id":"${PROCESS_ID}","name":"Deal health process","workflowMode":"workflow","workflowId":"hand_authored_wf","enabled":true,"inputDefaults":{"nested":{"__proto__":{"admin":true}}}}`,
      }),
    )

    expect(res.status).toBe(403)
    expect(harness.persistFlush).not.toHaveBeenCalled()
  })

  it('refuses clearing or changing inputSchema on enabled or disabled workflow processes without workflows.instances.create, while allowing unchanged schema', async () => {
    const existingSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { mode: { type: 'string', enum: ['safe'] } },
    }
    const harness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
      processEnabled: true,
      processInputSchema: existingSchema,
      workflowExecutorAvailable: false,
    })

    const unchangedRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Metadata rename with identical schema',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: true,
          inputSchema: {
            properties: { mode: { enum: ['safe'], type: 'string' } },
            additionalProperties: false,
            type: 'object',
          },
        }),
      }),
    )
    expect(unchangedRes.status).toBe(200)
    expect(harness.processRow.name).toBe('Metadata rename with identical schema')

    harness.persistFlush.mockClear()
    const clearRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Metadata rename with identical schema',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: true,
          inputSchema: null,
        }),
      }),
    )
    expect(clearRes.status).toBe(403)
    expect(harness.persistFlush).not.toHaveBeenCalled()

    const disabledHarness = setupHarness({
      actorUserId: MANAGER_ID,
      actorFeatures: ['agent_orchestrator.processes.manage'],
      processWorkflowMode: 'workflow',
      processEnabled: false,
      processInputSchema: existingSchema,
    })
    const disabledChangeRes = await PUT(
      new NextRequest('http://localhost/api/agent_orchestrator/processes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: PROCESS_ID,
          name: 'Deal health process',
          workflowMode: 'workflow',
          workflowId: 'hand_authored_wf',
          enabled: false,
          inputSchema: { type: 'object' },
        }),
      }),
    )
    expect(disabledChangeRes.status).toBe(403)
    expect(disabledHarness.persistFlush).not.toHaveBeenCalled()
  })
})
