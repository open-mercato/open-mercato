/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  AGENT_REGISTRY_DI_KEY,
  createAgentRegistryService,
  resolveAgentRegistry,
  tryResolveAgentRegistry,
  type AgentRegistryService,
} from '../lib/sdk/agentRegistry'
import { resolveAgentDefinitionSource } from '../lib/sdk/agentDefinitionSource'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'

const mockEnsureAgentsLoaded = jest.fn(async () => {})
const mockGetAgentEntry = jest.fn<AgentRegistryEntry | undefined, [string]>(() => undefined)
const mockListAgentEntries = jest.fn<AgentRegistryEntry[], []>(() => [])
const mockCreateRequestContainer = jest.fn()
const mockResolveScope = jest.fn()
const mockResolveAuthorizedOrgId = jest.fn()
const mockLoadAcl = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockWriteAgentSettingAtomically = jest.fn()

jest.mock('../lib/sdk/defineAgent', () => ({
  resolveAgentEffectiveTools: (entry: { tools?: string[] }) => entry.tools ?? [],
  ensureAgentsLoaded: () => mockEnsureAgentsLoaded(),
  getAgentEntry: (id: string) => mockGetAgentEntry(id),
  listAgentEntries: () => mockListAgentEntries(),
}))

jest.mock('../lib/sdk/defineSkill', () => ({
  ensureSkillsLoaded: jest.fn(async () => {}),
  getSkillEntry: jest.fn(() => undefined),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveScope(...args),
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => mockResolveAuthorizedOrgId(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: jest.fn(async () => null),
}))

jest.mock('../lib/settings/agentSettings', () => ({
  getAgentPresentationMaps: jest.fn(async () => ({ icons: new Map(), tags: new Map() })),
  getAgentSettingRow: jest.fn(async () => null),
  writeAgentSettingAtomically: (...args: unknown[]) => mockWriteAgentSettingAtomically(...args),
}))

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

const AUTH: AuthContext = {
  sub: 'user-1',
  tenantId: SCOPE.tenantId,
  orgId: SCOPE.organizationId,
  roles: [],
}

function makeEntry(overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
  return {
    id: 'deals.health_check',
    moduleId: 'agent_examples',
    resultKind: 'research',
    schema: z.object({ kind: z.literal('research'), data: z.object({ ok: z.boolean() }) }),
    tools: [],
    skills: [],
    subAgents: [],
    label: 'Deal health check',
    description: 'Assess a deal',
    instructions: 'Check the deal.',
    runtime: 'native',
    ...overrides,
  }
}

beforeEach(() => {
  mockEnsureAgentsLoaded.mockReset().mockResolvedValue(undefined)
  mockGetAgentEntry.mockReset().mockReturnValue(undefined)
  mockListAgentEntries.mockReset().mockReturnValue([])
  mockCreateRequestContainer.mockReset()
  mockResolveScope.mockReset().mockResolvedValue({
    selectedId: SCOPE.organizationId,
    filterIds: [SCOPE.organizationId],
    allowedIds: [SCOPE.organizationId],
    tenantId: SCOPE.tenantId,
  })
  mockResolveAuthorizedOrgId.mockReset().mockResolvedValue(SCOPE.organizationId)
  mockLoadAcl.mockReset().mockResolvedValue({ features: ['agent_orchestrator.agents.view'], isSuperAdmin: false, organizations: null })
  mockFindWithDecryption.mockReset().mockResolvedValue([])
  mockWriteAgentSettingAtomically.mockReset().mockResolvedValue({
    agentId: 'custom.scoped_agent',
    icon: 'bot',
    tags: ['sales'],
    updatedAt: '2026-12-25T00:00:00.000Z',
  })
})

describe('AgentRegistryService (Phase 0 static wrapper)', () => {
  it('delegates get and list to the static registry after ensuring agents are loaded', async () => {
    const entry = makeEntry({ id: 'static.agent', label: 'Static agent' })
    mockGetAgentEntry.mockImplementation((id) => (id === entry.id ? entry : undefined))
    mockListAgentEntries.mockReturnValue([entry])

    const service = createAgentRegistryService()
    expect(await service.get('static.agent', SCOPE, { includeSensitive: true })).toBe(entry)
    expect(await service.get('missing.agent', SCOPE)).toBeUndefined()
    expect(await service.list(SCOPE)).toEqual([entry])
    expect(mockEnsureAgentsLoaded).toHaveBeenCalledTimes(3)
  })

  it('returns undefined for getDraft and resolves invalidate as a no-op', async () => {
    const service = createAgentRegistryService()
    expect(await service.getDraft('custom.draft_agent', SCOPE)).toBeUndefined()
    await expect(service.invalidate(SCOPE, 'custom.draft_agent')).resolves.toBeUndefined()
    await expect(service.invalidate(SCOPE)).resolves.toBeUndefined()
  })

  it('resolves agentRegistry from a DI container and falls back cleanly when absent or throwing', () => {
    const customRegistry: AgentRegistryService = {
      get: jest.fn(async () => undefined),
      getDraft: jest.fn(async () => undefined),
      list: jest.fn(async () => []),
      invalidate: jest.fn(async () => {}),
    }
    const container = createContainer()
    container.register({ [AGENT_REGISTRY_DI_KEY]: asValue(customRegistry) })

    expect(tryResolveAgentRegistry(container)).toBe(customRegistry)
    expect(resolveAgentRegistry(container)).toBe(customRegistry)

    const emptyContainer = createContainer()
    expect(tryResolveAgentRegistry(emptyContainer)).toBeNull()
    expect(resolveAgentRegistry(emptyContainer)).not.toBe(customRegistry)

    const throwingContainer = {
      resolve: () => {
        throw new Error('unregistered')
      },
    }
    expect(tryResolveAgentRegistry(throwingContainer)).toBeNull()
    expect(typeof resolveAgentRegistry(throwingContainer).get).toBe('function')
  })
})

describe('resolveAgentDefinitionSource', () => {
  it('supports code, file, and ui definition sources and sourceFiles fallback', () => {
    expect(resolveAgentDefinitionSource({ definitionSource: 'ui', runtime: 'native' })).toBe('ui')
    expect(resolveAgentDefinitionSource({ definitionSource: 'file', runtime: 'native' })).toBe('file')
    expect(resolveAgentDefinitionSource({ definitionSource: 'code', runtime: 'native' })).toBe('code')
    expect(
      resolveAgentDefinitionSource({
        definitionSource: undefined,
        runtime: 'native',
        sourceFiles: [{ path: 'AGENT.md', content: '' }],
      }),
    ).toBe('file')
    expect(resolveAgentDefinitionSource({ definitionSource: undefined, runtime: 'native' })).toBe('code')
  })
})

describe('scoped call-site delegation to DI agentRegistry', () => {
  it('GET /api/agent_orchestrator/agents calls DI agentRegistry.list once and deduplicates container/scope resolution', async () => {
    const scopedEntry = makeEntry({
      id: 'custom.org_agent',
      label: 'Org UI Agent',
      definitionSource: 'ui',
      requiredFeatures: ['sales.orders.view'],
    })
    const registry: AgentRegistryService = {
      get: jest.fn(async () => undefined),
      getDraft: jest.fn(async () => undefined),
      list: jest.fn(async () => [scopedEntry]),
      invalidate: jest.fn(async () => {}),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (key: string) => {
        if (key === AGENT_REGISTRY_DI_KEY) return registry
        if (key === 'rbacService') return { loadAcl: mockLoadAcl }
        if (key === 'em') return { fork: () => ({}) }
        throw new Error(`unexpected resolve ${key}`)
      },
    })
    mockLoadAcl.mockResolvedValue({
      features: ['agent_orchestrator.agents.view', 'sales.orders.view'],
      isSuperAdmin: false,
      organizations: null,
    })

    const { GET } = await import('../api/agents/route')
    const unauth = await GET(new Request('http://localhost/api/agent_orchestrator/agents'))
    expect(unauth.status).toBe(401)

    const response = await GET(new Request('http://localhost/api/agent_orchestrator/agents'), { auth: AUTH })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<{ id: string; source: string }> }
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({ id: 'custom.org_agent', source: 'ui' })
    expect(registry.list).toHaveBeenCalledTimes(1)
    expect(registry.list).toHaveBeenCalledWith(SCOPE)
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)
    expect(mockResolveScope).toHaveBeenCalledTimes(1)
  })

  it('GET /api/agent_orchestrator/agents stays static-only under All organizations (selectedId null)', async () => {
    const staticEntry = makeEntry({ id: 'static.only' })
    mockListAgentEntries.mockReturnValue([staticEntry])
    const registry: AgentRegistryService = {
      get: jest.fn(async () => undefined),
      getDraft: jest.fn(async () => undefined),
      list: jest.fn(async () => []),
      invalidate: jest.fn(async () => {}),
    }
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: SCOPE.tenantId,
    })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (key: string) => {
        if (key === AGENT_REGISTRY_DI_KEY) return registry
        if (key === 'em') return { fork: () => ({}) }
        throw new Error(`unexpected resolve ${key}`)
      },
    })

    const { GET } = await import('../api/agents/route')
    const response = await GET(new Request('http://localhost/api/agent_orchestrator/agents'), { auth: AUTH })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<{ id: string }> }
    expect(body.items.map((item) => item.id)).toEqual(['static.only'])
    expect(registry.list).not.toHaveBeenCalled()
  })

  it('GET /api/agent_orchestrator/agents/:id resolves via DI agentRegistry with allowStale and deduplicates scope', async () => {
    const scopedEntry = makeEntry({ id: 'custom.org_agent', definitionSource: 'ui' })
    const registry: AgentRegistryService = {
      get: jest.fn(async () => scopedEntry),
      getDraft: jest.fn(async () => undefined),
      list: jest.fn(async () => []),
      invalidate: jest.fn(async () => {}),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (key: string) => {
        if (key === AGENT_REGISTRY_DI_KEY) return registry
        if (key === 'rbacService') return { loadAcl: mockLoadAcl }
        if (key === 'em') return { fork: () => ({}) }
        throw new Error(`unexpected resolve ${key}`)
      },
    })

    const { GET } = await import('../api/agents/[id]/route')
    const response = await GET(new Request('http://localhost/api/agent_orchestrator/agents/custom.org_agent'), {
      params: Promise.resolve({ id: 'custom.org_agent' }),
      auth: AUTH,
    })
    expect(response.status).toBe(200)
    expect(registry.get).toHaveBeenCalledWith('custom.org_agent', SCOPE, {
      includeSensitive: false,
      allowStale: true,
    })
    expect(mockResolveScope).toHaveBeenCalledTimes(1)
  })

  it('PUT /api/agent_orchestrator/agents/:id/settings resolves org scope before checking DI agentRegistry', async () => {
    const scopedEntry = makeEntry({ id: 'custom.scoped_agent', definitionSource: 'ui' })
    const registry: AgentRegistryService = {
      get: jest.fn(async (id) => (id === 'custom.scoped_agent' ? scopedEntry : undefined)),
      getDraft: jest.fn(async () => undefined),
      list: jest.fn(async () => []),
      invalidate: jest.fn(async () => {}),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (key: string) => {
        if (key === AGENT_REGISTRY_DI_KEY) return registry
        if (key === 'em') return { fork: () => ({}) }
        throw new Error(`unexpected resolve ${key}`)
      },
    })

    const { PUT } = await import('../api/agents/[id]/settings/route')
    const unauth = await PUT(
      new Request('http://localhost/api/agent_orchestrator/agents/custom.scoped_agent/settings', {
        method: 'PUT',
        body: JSON.stringify({ icon: 'bot' }),
      }),
      { params: Promise.resolve({ id: 'custom.scoped_agent' }) },
    )
    expect(unauth.status).toBe(401)

    const ok = await PUT(
      new Request('http://localhost/api/agent_orchestrator/agents/custom.scoped_agent/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ icon: 'bot', tags: ['sales'] }),
      }),
      { params: Promise.resolve({ id: 'custom.scoped_agent' }), auth: AUTH },
    )
    expect(ok.status).toBe(200)
    expect(registry.get).toHaveBeenCalledWith('custom.scoped_agent', SCOPE)

    const missing = await PUT(
      new Request('http://localhost/api/agent_orchestrator/agents/unknown.agent/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ icon: 'bot' }),
      }),
      { params: Promise.resolve({ id: 'unknown.agent' }), auth: AUTH },
    )
    expect(missing.status).toBe(404)

    mockResolveAuthorizedOrgId.mockRejectedValueOnce(
      new CrudHttpError(422, { error: 'Invalid organization', code: 'organization_selection_invalid' }),
    )
    ;(registry.get as jest.Mock).mockClear()
    mockWriteAgentSettingAtomically.mockClear()
    const rejectedOrg = await PUT(
      new Request('http://localhost/api/agent_orchestrator/agents/custom.scoped_agent/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ icon: 'sparkles' }),
      }),
      { params: Promise.resolve({ id: 'custom.scoped_agent' }), auth: AUTH },
    )
    expect(rejectedOrg.status).toBe(422)
    expect(await rejectedOrg.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(registry.get).not.toHaveBeenCalled()
    expect(mockWriteAgentSettingAtomically).not.toHaveBeenCalled()
  })

  it('AgentWorkflowBridgeService uses DI agentRegistry when scoped and stays static-only when unscoped', async () => {
    const staticEntry = makeEntry({ id: 'static.workflow_agent', requiredFeatures: ['static.run'] })
    const uiEntry = makeEntry({
      id: 'custom.workflow_agent',
      definitionSource: 'ui',
      requiredFeatures: ['agent_orchestrator.agents.run'],
    })
    mockListAgentEntries.mockReturnValue([staticEntry])
    const registry: AgentRegistryService = {
      get: jest.fn(async () => undefined),
      getDraft: jest.fn(async () => undefined),
      list: jest.fn(async () => [staticEntry, uiEntry]),
      invalidate: jest.fn(async () => {}),
    }
    const container = createContainer()
    container.register({ [AGENT_REGISTRY_DI_KEY]: asValue(registry) })

    const { AgentWorkflowBridgeService } = await import('../lib/runtime/invokeAgentForWorkflow')
    const bridge = new AgentWorkflowBridgeService({
      container,
      agentRuntime: {} as never,
      dispositionService: {} as never,
    })

    const unscopedContracts = await bridge.listAgentOutcomeContracts()
    expect(unscopedContracts.map((c) => c.agentId)).toEqual(['static.workflow_agent'])
    expect(registry.list).not.toHaveBeenCalled()

    const scopedContracts = await bridge.listAgentOutcomeContracts(SCOPE)
    expect(scopedContracts.map((c) => c.agentId)).toEqual(['static.workflow_agent', 'custom.workflow_agent'])
    expect(registry.list).toHaveBeenCalledWith(SCOPE)

    const unscopedAccess = await bridge.listAgentAccessRequirements({ tenantId: SCOPE.tenantId, organizationId: null })
    expect(unscopedAccess).toEqual([{ agentId: 'static.workflow_agent', requiredFeatures: ['static.run'] }])

    const scopedAccess = await bridge.listAgentAccessRequirements(SCOPE)
    expect(scopedAccess).toEqual([
      { agentId: 'static.workflow_agent', requiredFeatures: ['static.run'] },
      { agentId: 'custom.workflow_agent', requiredFeatures: ['agent_orchestrator.agents.run'] },
    ])
  })

  it('loadTrackedModelSets includes models from the passed agentRegistry', async () => {
    const uiEntry = makeEntry({
      id: 'custom.priced',
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4-6',
    })
    const registry: AgentRegistryService = {
      get: jest.fn(async () => undefined),
      getDraft: jest.fn(async () => undefined),
      list: jest.fn(async () => [uiEntry]),
      invalidate: jest.fn(async () => {}),
    }
    const em = {
      getConnection: () => ({ execute: jest.fn(async () => []) }),
    } as unknown as EntityManager

    const { loadTrackedModelSets } = await import('../lib/pricing/watchedModels')
    const sets = await loadTrackedModelSets(em, SCOPE, registry)
    expect(registry.list).toHaveBeenCalledWith(SCOPE)
    expect(sets.agentKeys.has('anthropic/claude-sonnet-4-6')).toBe(true)
  })
})
