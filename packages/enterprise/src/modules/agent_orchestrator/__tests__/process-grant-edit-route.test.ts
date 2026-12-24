/** @jest-environment node */
import { NextRequest } from 'next/server'

const getAuthFromRequestMock = jest.fn()
const createRequestContainerMock = jest.fn()
const syncProcessScheduleMock = jest.fn(async () => undefined)
const emitAgentOrchestratorEventMock = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: '22222222-2222-4222-8222-222222222222',
    filterIds: ['22222222-2222-4222-8222-222222222222'],
    allowedIds: ['22222222-2222-4222-8222-222222222222'],
  })),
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
const PROCESS_ID = '33333333-3333-4333-8333-333333333333'
const ADMIN_ID = '44444444-4444-4444-8444-444444444444'
const MANAGER_ID = '55555555-5555-4555-8555-555555555555'
const GRANTED_FEATURES = ['customers.people.view', 'sales.orders.view']
const ORIGINAL_AGENT = { agentId: 'deals.health_check', onResult: { alwaysAsk: true as const } }
const SWAPPED_AGENT = { agentId: 'support.ticket_triage', onResult: { alwaysAsk: true as const } }

function setupHarness(options: {
  actorUserId: string
  actorFeatures: string[]
  existingWorkflow?: Record<string, unknown> | null
  processEnabled?: boolean
}) {
  const processRow = {
    id: PROCESS_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    name: 'Deal health process',
    description: null as string | null,
    workflowMode: 'single_agent' as const,
    workflowId: generatedWorkflowId(PROCESS_ID),
    milestones: [] as Array<{ key: string; label: string; order: number }>,
    triggers: [] as unknown[],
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

  const em = {
    fork: () => em,
    transactional: async <T,>(cb: () => Promise<T>) => cb(),
    findOne: jest.fn(async () => processRow),
  }

  const held = new Set(options.actorFeatures)
  const rbacService = {
    loadAcl: jest.fn(async () => ({
      isSuperAdmin: false,
      features: [...held],
      organizations: [ORG_ID],
    })),
    userHasAllFeatures: jest.fn(async (_userId: string, features: string[]) =>
      features.every((f) => held.has('*') || held.has(f)),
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
    orgId: ORG_ID,
    roles: [],
  })

  const services: Record<string, unknown> = {
    em,
    rbacService,
    workflowDefinitionAuthoring,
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

  return { processRow, upsertOwnedDefinition, createOrmEntity, persistFlush }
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
    const { upsertOwnedDefinition } = setupHarness({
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
})
