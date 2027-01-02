/** @jest-environment node */
import { OPTIMISTIC_LOCK_ENV_VAR, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const mockCreateRequestContainer = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockLoadAllModuleTools = jest.fn(async () => undefined)
const mockToolsMap = new Map<string, Record<string, unknown>>()
const mockSkillsList: Array<{ id: string; label: string; description: string; instructions: string; tools: string[] }> = []
const mockLoadActionVocabulary = jest.fn(async () => ({
  commandIds: new Set(['customers.notes.create']),
  activityTypeIds: new Set(['SEND_EMAIL']),
  available: true,
}))
const mockFindOneWithDecryption = jest.fn()
const mockGetAllowlistSnapshot = jest.fn<Promise<unknown>, [unknown]>(async () => null)
const mockGetRuntimeOverrideDefault = jest.fn(async () => null)
const mockResolveModel = jest.fn(() => {
  throw new Error('No provider configured')
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-service', () => ({
  resolveCrudMutationGuardService: () => null,
}))

const mockTranslate = jest.fn((_key: string, fallback?: string) => fallback ?? _key)

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => mockTranslate(key, fallback),
    t: (key: string, fallback?: string) => mockTranslate(key, fallback),
  }),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader', () => ({
  loadAllModuleTools: (...args: unknown[]) => mockLoadAllModuleTools(...args),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry', () => ({
  getToolRegistry: () => ({
    getTools: () => mockToolsMap,
    getTool: (id: string) => mockToolsMap.get(id),
  }),
}))

jest.mock('../lib/sdk/defineSkill', () => ({
  ensureSkillsLoaded: jest.fn(async () => undefined),
  listSkillEntries: () => mockSkillsList,
  getSkillEntry: (id: string) => mockSkillsList.find((s) => s.id === id),
}))

jest.mock('../lib/runtime/actionVocabulary', () => ({
  loadActionVocabulary: (...args: unknown[]) => mockLoadActionVocabulary(...args),
  resolveServerActionRisk: (id: string) => (id === 'customers.notes.create' ? 'low' : null),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/data/repositories/AiTenantModelAllowlistRepository', () => ({
  AiTenantModelAllowlistRepository: jest.fn().mockImplementation(() => ({
    getSnapshot: (arg: unknown) => mockGetAllowlistSnapshot(arg),
  })),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/data/repositories/AiAgentRuntimeOverrideRepository', () => ({
  AiAgentRuntimeOverrideRepository: jest.fn().mockImplementation(() => ({
    getDefault: (...args: unknown[]) => mockGetRuntimeOverrideDefault(...args),
  })),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory', () => ({
  createModelFactory: () => ({
    resolveModel: (...args: unknown[]) => mockResolveModel(...args),
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('../lib/identity/agentTokenService', () => ({
  verifyAgentToken: jest.fn(async () => ({
    claims: { sub: 'agent-user', tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222', grantId: 'g-1' },
    scopes: ['agent_orchestrator.agents.run'],
    agentPrincipalId: 'p-1',
  })),
  readVerifiedAgentTokenClaims: jest.fn(() => null),
}))

jest.mock('../lib/guardrails/publicEndpointRateLimit', () => ({
  enforcePublicEndpointRateLimit: jest.fn(async () => null),
}))

import { llmProviderRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/llm-registry'
import plDict from '../i18n/pl.json'
import { GET as listAgentDefs, POST as createAgentDef } from '../api/agent-definitions/route'
import { PUT as updateAgentDef, DELETE as deleteAgentDef } from '../api/agent-definitions/[agentId]/route'
import { POST as publishAgentDef } from '../api/agent-definitions/[agentId]/publish/route'
import { POST as archiveAgentDef } from '../api/agent-definitions/[agentId]/archive/route'
import { GET as getCatalog } from '../api/agent-definitions/catalog/route'
import { GET as listAgents } from '../api/agents/route'
import { GET as getAgentDetail } from '../api/agents/[id]/route'
import { POST as runAgent } from '../api/agents/[id]/run/route'
import { POST as runAgentViaToken } from '../api/agent-api/agents/[id]/run/route'
import { POST as rerunAgent } from '../api/runs/[id]/rerun/route'
import { AGENT_REGISTRY_DI_KEY } from '../lib/sdk/agentRegistry'
import { AgentDefinitionStaleError } from '../lib/runtime/errors'
import { INTERNAL_AO_TOOL_IDS } from '../lib/sdk/compileAgentDefinition'
import { loadCallerAcl } from '../lib/authoring/agentDefinitionValidation'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const AUTH = { sub: USER, tenantId: TENANT, orgId: ORG }

const VALID_UPDATE_BODY = {
  label: 'Updated Agent',
  description: 'desc',
  agentType: 'researcher',
  resultKind: 'research',
  instructions: 'Do research.',
  tools: [],
  skills: [],
  outcomeSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
}

describe('agent-definitions API security, single-org enforcement, lock header & updated agent routes', () => {
  const prevLockEnv = process.env[OPTIMISTIC_LOCK_ENV_VAR]
  const prevAgentApiEnv = process.env.OM_AGENT_API_ENABLED

  beforeEach(() => {
    jest.clearAllMocks()
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn(async () => undefined) })
    mockToolsMap.clear()
    mockSkillsList.length = 0
    mockGetAllowlistSnapshot.mockResolvedValue(null)
    mockGetRuntimeOverrideDefault.mockResolvedValue(null)
    mockTranslate.mockImplementation((_key: string, fallback?: string) => fallback ?? _key)
    mockResolveModel.mockImplementation(() => {
      throw new Error('No provider configured')
    })
    delete process.env[OPTIMISTIC_LOCK_ENV_VAR]
    process.env.OM_AGENT_API_ENABLED = 'true'
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ORG,
      filterIds: [ORG],
      allowedIds: [ORG],
      tenantId: TENANT,
    })
  })

  afterAll(() => {
    if (prevLockEnv === undefined) delete process.env[OPTIMISTIC_LOCK_ENV_VAR]
    else process.env[OPTIMISTIC_LOCK_ENV_VAR] = prevLockEnv
    if (prevAgentApiEnv === undefined) delete process.env.OM_AGENT_API_ENABLED
    else process.env.OM_AGENT_API_ENABLED = prevAgentApiEnv
  })

  it('returns 400 organization_scope_required under All organizations and 403 on empty scope', async () => {
    mockCreateRequestContainer.mockResolvedValue({ resolve: () => null })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT,
    })
    const resAll = await listAgentDefs(new Request('http://localhost/api/agent_orchestrator/agent-definitions'), { auth: AUTH })
    expect(resAll.status).toBe(400)
    expect(await resAll.json()).toMatchObject({ code: 'organization_scope_required' })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT,
    })
    const resEmpty = await listAgentDefs(new Request('http://localhost/api/agent_orchestrator/agent-definitions'), { auth: AUTH })
    expect(resEmpty.status).toBe(403)
  })

  it('returns 428 agent_definition_version_required when optimistic lock header is missing on PUT, publish, archive, DELETE and bypasses when OM_OPTIMISTIC_LOCK=off', async () => {
    const execute = jest.fn(async () => ({
      result: { item: { id: 'def-1' }, autoCreated: false, archivedVersion: null, archivedVersions: [1], deletedIds: ['def-1'] },
    }))
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => (token === 'commandBus' ? { execute } : null),
    })

    const params = Promise.resolve({ agentId: 'custom.demo' })
    const putMissing = await updateAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions/custom.demo', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(VALID_UPDATE_BODY),
      }),
      { params, auth: AUTH },
    )
    expect(putMissing.status).toBe(428)
    expect(await putMissing.json()).toMatchObject({ code: 'agent_definition_version_required' })

    const pubMissing = await publishAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions/custom.demo/publish', { method: 'POST' }),
      { params, auth: AUTH },
    )
    expect(pubMissing.status).toBe(428)

    const archMissing = await archiveAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions/custom.demo/archive', { method: 'POST' }),
      { params, auth: AUTH },
    )
    expect(archMissing.status).toBe(428)

    const delMissing = await deleteAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions/custom.demo', { method: 'DELETE' }),
      { params, auth: AUTH },
    )
    expect(delMissing.status).toBe(428)
    expect(execute).not.toHaveBeenCalled()

    // Bypass when OM_OPTIMISTIC_LOCK=off
    process.env[OPTIMISTIC_LOCK_ENV_VAR] = 'off'
    const delBypassed = await deleteAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions/custom.demo', { method: 'DELETE' }),
      { params, auth: AUTH },
    )
    expect(delBypassed.status).toBe(200)
    expect(execute).toHaveBeenCalledTimes(1)

    // With valid header while enabled -> succeeds
    delete process.env[OPTIMISTIC_LOCK_ENV_VAR]
    const pubWithHeader = await publishAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions/custom.demo/publish', {
        method: 'POST',
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-29T10:00:00.000Z' },
      }),
      { params, auth: AUTH },
    )
    expect(pubWithHeader.status).toBe(200)
  })

  it('archives with the validated guard payload while retaining the path agent identity', async () => {
    const execute = jest.fn(async () => ({ result: { archivedVersions: [1] } }))
    const runAfterSuccess = jest.fn(async () => undefined)
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => token === 'commandBus' ? { execute } : null,
    })
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      modifiedPayload: { includeDraft: false, agentId: 'custom.other' },
      runAfterSuccess,
    })
    const response = await archiveAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions/custom.demo/archive', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-29T10:00:00.000Z' },
        body: JSON.stringify({ includeDraft: true }),
      }),
      { params: Promise.resolve({ agentId: 'custom.demo' }), auth: AUTH },
    )
    expect(response.status).toBe(200)
    expect(execute).toHaveBeenCalledWith('agent_orchestrator.agent_definition.archive', expect.objectContaining({
      input: { agentId: 'custom.demo', tenantId: TENANT, organizationId: ORG, includeDraft: false },
    }))
    expect(runAfterSuccess).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid archive data supplied by a mutation guard', async () => {
    const execute = jest.fn()
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => token === 'commandBus' ? { execute } : null,
    })
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      modifiedPayload: { includeDraft: 'false' },
      runAfterSuccess: jest.fn(),
    })
    const response = await archiveAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions/custom.demo/archive', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-29T10:00:00.000Z' },
        body: JSON.stringify({ includeDraft: true }),
      }),
      { params: Promise.resolve({ agentId: 'custom.demo' }), auth: AUTH },
    )
    expect(response.status).toBe(422)
    expect(execute).not.toHaveBeenCalled()
  })

  it('counts and pages scoped agent families in SQL with primary-version search and literal substrings', async () => {
    const execute = jest.fn()
      .mockResolvedValueOnce([{ total: '4' }])
      .mockResolvedValueOnce([{
        agentId: 'custom.paged_bot',
        slug: 'paged_bot',
        label: 'Draft label',
        description: 'Latest authored draft',
        agentType: 'researcher',
        resultKind: 'research',
        publishedVersion: 8,
        draftVersion: 9,
        status: 'published_with_draft',
        updatedAt: new Date('2026-12-29T10:00:00.000Z'),
      }])
    const em = { getConnection: () => ({ execute }) }
    mockCreateRequestContainer.mockResolvedValue({ resolve: () => ({ fork: () => em }) })
    const response = await listAgentDefs(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions?page=2&pageSize=1&lifecycle=draft&search=100%25_test'),
      { auth: AUTH },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      total: 4,
      page: 2,
      pageSize: 1,
      items: [{ agentId: 'custom.paged_bot', label: 'Draft label', publishedVersion: 8, draftVersion: 9, updatedAt: '2026-12-29T10:00:00.000Z' }],
    })
    expect(execute).toHaveBeenCalledTimes(2)
    const [countQuery, countBindings] = execute.mock.calls[0] as [string, unknown[]]
    const [pageQuery, pageBindings] = execute.mock.calls[1] as [string, unknown[]]
    for (const query of [countQuery, pageQuery]) {
      expect(query).toContain('tenant_id = ? and organization_id = ? and deleted_at is null')
      expect(query).toContain('group by agent_id')
      expect(query).toContain('max(updated_at) as updated_at')
      expect(query).toContain("case lifecycle when 'draft' then 0 when 'published' then 1 else 2 end, version desc")
      expect(query).toContain('"draftVersion" is not null')
      expect(query).toContain('strpos(lower(label), lower(?)) > 0')
      expect(query).not.toMatch(/instructions|sample_input|outcome_schema/)
    }
    expect(countQuery).toContain('select count(*) as total from summaries')
    expect(countBindings).toEqual([TENANT, ORG, '100%_test', '100%_test', '100%_test', '100%_test'])
    expect(pageQuery).toContain('order by "updatedAt" desc, "agentId" asc limit ? offset ?')
    expect(pageBindings).toEqual([...countBindings, 1, 1])
  })

  it.each([
    ['published', '"publishedVersion" is not null'],
    ['archived', "status = 'archived'"],
  ])('filters %s families before pagination and retains counts on an empty page', async (lifecycle, predicate) => {
    const execute = jest.fn().mockResolvedValueOnce([{ total: '2' }]).mockResolvedValueOnce([])
    const em = { getConnection: () => ({ execute }) }
    mockCreateRequestContainer.mockResolvedValue({ resolve: () => ({ fork: () => em }) })
    const response = await listAgentDefs(
      new Request(`http://localhost/api/agent_orchestrator/agent-definitions?page=10&pageSize=1&lifecycle=${lifecycle}`),
      { auth: AUTH },
    )
    expect(await response.json()).toEqual({ items: [], total: 2, page: 10, pageSize: 1 })
    expect(execute.mock.calls[0][0]).toContain(`from summaries where ${predicate}`)
    expect(execute.mock.calls[1][0]).toContain(`from summaries where ${predicate}`)
    expect(execute.mock.calls[1][1]).toEqual([TENANT, ORG, 1, 9])
  })

  it('catalog excludes mutation tools, agentRef tools, INTERNAL_AO_TOOL_IDS, and unauthorized tools', async () => {
    mockToolsMap.set('customers_search', {
      name: 'customers_search',
      moduleId: 'customers',
      description: 'Read customers',
      isMutation: false,
      requiredFeatures: ['customers.people.view'],
    })
    mockToolsMap.set('customers_delete', {
      name: 'customers_delete',
      moduleId: 'customers',
      description: 'Delete customer',
      isMutation: true,
      requiredFeatures: ['customers.people.view'],
    })
    mockToolsMap.set('agent_as_tool', {
      name: 'agent_as_tool',
      moduleId: 'agent_orchestrator',
      description: 'Nested agent tool',
      isMutation: false,
      agentRef: 'deals.health_check',
      requiredFeatures: [],
    })
    mockToolsMap.set(INTERNAL_AO_TOOL_IDS[0], {
      name: INTERNAL_AO_TOOL_IDS[0],
      moduleId: 'agent_orchestrator',
      description: 'Internal delegate',
      isMutation: false,
      requiredFeatures: [],
    })
    mockToolsMap.set('secret_read', {
      name: 'secret_read',
      moduleId: 'secret',
      description: 'Secret read tool',
      isMutation: false,
      requiredFeatures: ['secret.admin.read'],
    })
    mockSkillsList.push(
      { id: 'allowed.skill', label: 'Allowed Skill', description: 'ok', instructions: 'do', tools: ['customers_search'] },
      { id: 'blocked.skill', label: 'Blocked Skill', description: 'no', instructions: 'do', tools: ['secret_read'] },
    )

    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return { fork: () => ({}) }
        if (token === 'rbacService') {
          return {
            loadAcl: async () => ({
              isSuperAdmin: false,
              features: ['agent_orchestrator.agents.author', 'customers.people.view'],
            }),
          }
        }
        return null
      },
    })

    const res = await getCatalog(new Request('http://localhost/api/agent_orchestrator/agent-definitions/catalog'), {
      auth: AUTH,
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      tools: Array<{ id: string }>
      skills: Array<{ id: string }>
      allowedActions: Array<{ id: string; risk: string | null }>
      resolvedDefault: { providerId: string; modelId: string; source: string } | null
    }
    expect(body.tools.map((t) => t.id)).toEqual(['customers_search'])
    expect(body.skills.map((s) => s.id)).toEqual(['allowed.skill'])
    expect(body.allowedActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'customers.notes.create', kind: 'command', risk: 'low' }),
        expect.objectContaining({ id: 'SEND_EMAIL', kind: 'activity', risk: null }),
      ]),
    )
    expect(body.resolvedDefault).toBeNull()
  })

  it('catalog returns resolvedDefault from runtime override and model factory when configured', async () => {
    mockGetRuntimeOverrideDefault.mockResolvedValueOnce({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      baseUrl: null,
    })
    mockResolveModel.mockReturnValueOnce({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      source: 'tenant_override',
    })

    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return { fork: () => ({}) }
        if (token === 'rbacService') {
          return {
            loadAcl: async () => ({
              isSuperAdmin: true,
              features: ['*'],
            }),
          }
        }
        return null
      },
    })

    const res = await getCatalog(new Request('http://localhost/api/agent_orchestrator/agent-definitions/catalog'), {
      auth: AUTH,
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      resolvedDefault: { providerId: string; modelId: string; source: string } | null
    }
    expect(mockGetRuntimeOverrideDefault).toHaveBeenCalledWith({
      tenantId: TENANT,
      organizationId: ORG,
      agentId: null,
    })
    expect(mockResolveModel).toHaveBeenCalledWith({
      moduleId: 'agent_orchestrator',
      tenantAllowlist: null,
      tenantOverride: {
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        baseURL: null,
      },
    })
    expect(body.resolvedDefault).toEqual({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      source: 'tenant_override',
    })
  })

  it('catalog filters providers to those both configured in process.env and permitted by effective allowlist', async () => {
    const isConfiguredOpenai = jest.fn(() => true)
    const isConfiguredDeepinfra = jest.fn(() => false)
    const isConfiguredAnthropic = jest.fn(() => true)

    const listSpy = jest.spyOn(llmProviderRegistry, 'list').mockReturnValue([
      {
        id: 'openai',
        name: 'OpenAI',
        defaultModel: 'gpt-5-mini',
        defaultModels: [{ id: 'gpt-5-mini', name: 'GPT-5 Mini' }],
        isConfigured: isConfiguredOpenai,
      } as never,
      {
        id: 'deepinfra',
        name: 'DeepInfra',
        defaultModel: 'meta-llama/Llama-3.3-70B-Instruct',
        defaultModels: [{ id: 'meta-llama/Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B' }],
        isConfigured: isConfiguredDeepinfra,
      } as never,
      {
        id: 'anthropic',
        name: 'Anthropic',
        defaultModel: 'claude-sonnet-4-6',
        defaultModels: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
        isConfigured: isConfiguredAnthropic,
      } as never,
    ])

    mockGetAllowlistSnapshot.mockResolvedValueOnce({
      allowedProviders: ['openai', 'deepinfra'],
      allowedModelsByProvider: {},
    })

    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return { fork: () => ({}) }
        if (token === 'rbacService') {
          return {
            loadAcl: async () => ({
              isSuperAdmin: true,
              features: ['*'],
            }),
          }
        }
        return null
      },
    })

    try {
      const res = await getCatalog(new Request('http://localhost/api/agent_orchestrator/agent-definitions/catalog'), {
        auth: AUTH,
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        providers: Array<{ id: string; label: string; defaultModel: string | null }>
      }
      expect(isConfiguredOpenai).toHaveBeenCalledWith(process.env)
      expect(isConfiguredDeepinfra).toHaveBeenCalledWith(process.env)
      expect(isConfiguredAnthropic).toHaveBeenCalledWith(process.env)
      expect(body.providers.map((p) => p.id)).toEqual(['openai'])
    } finally {
      listSpy.mockRestore()
    }
  })

  it('catalog preserves allowlisted models outside provider.defaultModels', async () => {
    const listSpy = jest.spyOn(llmProviderRegistry, 'list').mockReturnValue([
      {
        id: 'openai',
        name: 'OpenAI',
        defaultModel: 'gpt-5-mini',
        defaultModels: [{ id: 'gpt-5-mini', name: 'GPT-5 Mini' }],
        isConfigured: () => true,
      } as never,
    ])
    mockGetAllowlistSnapshot.mockResolvedValueOnce({
      allowedProviders: ['openai'],
      allowedModelsByProvider: { openai: ['gpt-5-custom'] },
    })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return { fork: () => ({}) }
        if (token === 'rbacService') {
          return {
            loadAcl: async () => ({ isSuperAdmin: true, features: ['*'] }),
          }
        }
        return null
      },
    })
    try {
      const res = await getCatalog(new Request('http://localhost/api/agent_orchestrator/agent-definitions/catalog'), {
        auth: AUTH,
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        providers: Array<{ id: string; defaultModel: string | null; models: Array<{ id: string; label: string }> }>
      }
      expect(body.providers).toEqual([
        {
          id: 'openai',
          label: 'OpenAI',
          defaultModel: 'gpt-5-custom',
          models: [{ id: 'gpt-5-custom', label: 'gpt-5-custom' }],
        },
      ])
    } finally {
      listSpy.mockRestore()
    }
  })

  it('scopes authoring commands to the selected organization rather than auth.orgId for non-superadmin multi-org actors', async () => {
    const OTHER_ORG = '44444444-4444-4444-8444-444444444444'
    const execute = jest.fn(async () => ({
      result: { item: { id: 'row-other', agentId: 'custom.multi_org', version: 1, lifecycle: 'draft', updatedAt: '2026-12-29T10:00:00.000Z' } },
      logEntry: null,
    }))
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => (token === 'commandBus' ? { execute } : null),
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: OTHER_ORG,
      filterIds: [OTHER_ORG],
      allowedIds: [ORG, OTHER_ORG],
    })
    const res = await createAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: 'multi_org',
          label: 'Multi Org Bot',
          description: 'desc',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Inspect.',
          tools: [],
          skills: [],
          outcomeSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false },
        }),
      }),
      { auth: { ...AUTH, orgId: ORG, isSuperAdmin: false } },
    )
    expect(res.status).toBe(201)
    expect(execute).toHaveBeenCalledWith(
      'agent_orchestrator.agent_definition.create',
      expect.objectContaining({
        input: expect.objectContaining({
          tenantId: TENANT,
          organizationId: OTHER_ORG,
        }),
        ctx: expect.objectContaining({
          selectedOrganizationId: OTHER_ORG,
        }),
      }),
    )
  })

  it('GET /agents omits sampleInput for source=ui and GET /agents/:id redacts instructions/sampleInput for non-authors only', async () => {
    const uiEntry = {
      id: 'custom.pricing_check',
      moduleId: 'agent_orchestrator',
      resultKind: 'research' as const,
      agentType: 'researcher' as const,
      runtime: 'native' as const,
      definitionSource: 'ui' as const,
      version: 3,
      stale: true,
      staleReason: 'tool removed',
      tools: [],
      skills: [],
      subAgents: [],
      label: 'Pricing Check',
      description: 'Checks prices',
      instructions: 'SUPER SECRET UI PROMPT',
      sampleInput: { sku: 'ABC' },
      requiredFeatures: ['agent_orchestrator.agents.run'],
    }
    const registryGet = jest.fn(async () => uiEntry)
    const registryList = jest.fn(async () => [uiEntry])

    // Non-author viewer
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return { fork: () => ({ find: async () => [], findOne: async () => null }) }
        if (token === AGENT_REGISTRY_DI_KEY) return { get: registryGet, list: registryList, getDraft: jest.fn(), invalidate: jest.fn() }
        if (token === 'rbacService') {
          return {
            loadAcl: async () => ({
              isSuperAdmin: false,
              features: ['agent_orchestrator.agents.view', 'agent_orchestrator.agents.run'],
            }),
          }
        }
        return null
      },
    })

    const listRes = await listAgents(new Request('http://localhost/api/agent_orchestrator/agents'), { auth: AUTH })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { items: Array<Record<string, unknown>> }
    const listedUi = listBody.items.find((i) => i.id === 'custom.pricing_check')!
    expect(listedUi.source).toBe('ui')
    expect(listedUi.version).toBe(3)
    expect(listedUi.stale).toBe(true)
    expect('sampleInput' in listedUi).toBe(false)

    const nonAuthorDetail = await getAgentDetail(
      new Request('http://localhost/api/agent_orchestrator/agents/custom.pricing_check'),
      { params: Promise.resolve({ id: 'custom.pricing_check' }), auth: AUTH },
    )
    expect(nonAuthorDetail.status).toBe(200)
    expect(registryGet).toHaveBeenLastCalledWith(
      'custom.pricing_check',
      { tenantId: TENANT, organizationId: ORG },
      { includeSensitive: false, allowStale: true },
    )
    const nonAuthorBody = (await nonAuthorDetail.json()) as Record<string, unknown>
    expect(nonAuthorBody.instructions).toBe('')
    expect(nonAuthorBody.instructionsRedacted).toBe(true)
    expect('sampleInput' in nonAuthorBody).toBe(false)
    expect(nonAuthorBody.stale).toBe(true)

    // Author viewer receives decrypted instructions + sampleInput
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return { fork: () => ({ find: async () => [], findOne: async () => null }) }
        if (token === AGENT_REGISTRY_DI_KEY) return { get: registryGet, list: registryList, getDraft: jest.fn(), invalidate: jest.fn() }
        if (token === 'rbacService') {
          return {
            loadAcl: async () => ({
              isSuperAdmin: false,
              features: ['agent_orchestrator.agents.view', 'agent_orchestrator.agents.author'],
            }),
          }
        }
        return null
      },
    })

    const authorDetail = await getAgentDetail(
      new Request('http://localhost/api/agent_orchestrator/agents/custom.pricing_check'),
      { params: Promise.resolve({ id: 'custom.pricing_check' }), auth: AUTH },
    )
    expect(authorDetail.status).toBe(200)
    expect(registryGet).toHaveBeenLastCalledWith(
      'custom.pricing_check',
      { tenantId: TENANT, organizationId: ORG },
      { includeSensitive: true, allowStale: true },
    )
    const authorBody = (await authorDetail.json()) as Record<string, unknown>
    expect(authorBody.instructions).toBe('SUPER SECRET UI PROMPT')
    expect(authorBody.sampleInput).toEqual({ sku: 'ABC' })
    expect(authorBody.instructionsRedacted).toBeUndefined()
  })

  it('GET /agents/:id returns effectiveTools for a UI agent and a file agent with skills and sub-agents', async () => {
    const base = {
      moduleId: 'agent_orchestrator',
      resultKind: 'research' as const,
      runtime: 'native' as const,
      subAgents: [] as string[],
      skills: [] as string[],
      label: 'Agent',
      description: '',
      instructions: '',
    }
    mockSkillsList.push({ id: 'effective.skill', label: 'Skill', description: '', instructions: '', tools: ['customers.analyze_deals'] })
    const entries: Record<string, unknown> = {
      'custom.ui': { ...base, id: 'custom.ui', definitionSource: 'ui', tools: ['customers.get_deal'] },
      'file.agent': {
        ...base,
        id: 'file.agent',
        definitionSource: 'file',
        tools: ['customers.get_deal'],
        skills: ['effective.skill'],
        subAgents: ['other.agent'],
      },
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return { fork: () => ({ find: async () => [], findOne: async () => null }) }
        if (token === AGENT_REGISTRY_DI_KEY) {
          return { get: async (id: string) => entries[id], list: jest.fn(), getDraft: jest.fn(), invalidate: jest.fn() }
        }
        if (token === 'rbacService') {
          return { loadAcl: async () => ({ isSuperAdmin: false, features: ['agent_orchestrator.agents.view'] }) }
        }
        return null
      },
    })
    const effectiveTools = async (id: string) => {
      const response = await getAgentDetail(new Request(`http://localhost/api/agent_orchestrator/agents/${id}`), {
        params: Promise.resolve({ id }),
        auth: AUTH,
      })
      expect(response.status).toBe(200)
      return ((await response.json()) as { effectiveTools: string[] }).effectiveTools
    }

    try {
      expect(await effectiveTools('custom.ui')).toEqual(['customers.get_deal'])
      expect(await effectiveTools('file.agent')).toEqual(
        expect.arrayContaining(['customers.get_deal', 'customers.analyze_deals', 'agent_orchestrator.delegate_agent']),
      )
    } finally {
      mockSkillsList.pop()
    }
  })

  it('enforces draft run ACL on staff route, rejects draft on token route (403), rejects draft rerun (409), and maps stale references to 503', async () => {
    const runMock = jest.fn(async () => ({ kind: 'research', data: { ok: true } }))
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'agentRuntime') return { run: runMock }
        if (token === 'em') return { fork: () => ({ find: async () => [], findOne: async () => null }) }
        if (token === 'rbacService') return { userHasAllFeatures: async () => false }
        return null
      },
    })

    // Non-author trying lifecycle=draft on staff /run -> 403
    const deniedDraft = await runAgent(
      new Request('http://localhost/api/agent_orchestrator/agents/custom.demo/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: {}, lifecycle: 'draft' }),
      }),
      { params: Promise.resolve({ id: 'custom.demo' }), auth: AUTH },
    )
    expect(deniedDraft.status).toBe(403)
    expect(await deniedDraft.json()).toMatchObject({ code: 'agent_definition_draft_not_allowed' })
    expect(runMock).not.toHaveBeenCalled()

    // Token door trying lifecycle=draft -> 403
    const tokenDraft = await runAgentViaToken(
      new Request('http://localhost/api/agent_orchestrator/agent-api/agents/custom.demo/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
        body: JSON.stringify({ input: {}, lifecycle: 'draft' }),
      }),
      { params: Promise.resolve({ id: 'custom.demo' }) },
    )
    expect(tokenDraft.status).toBe(403)
    expect(await tokenDraft.json()).toMatchObject({ code: 'agent_definition_draft_not_allowed' })

    // Stale reference on /run -> 503
    runMock.mockRejectedValueOnce(new AgentDefinitionStaleError('custom.demo', 'tool foo removed'))
    const staleRun = await runAgent(
      new Request('http://localhost/api/agent_orchestrator/agents/custom.demo/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: {} }),
      }),
      { params: Promise.resolve({ id: 'custom.demo' }), auth: AUTH },
    )
    expect(staleRun.status).toBe(503)
    expect(await staleRun.json()).toMatchObject({ code: 'agent_definition_stale_reference' })

    // Draft run on /rerun -> 409 agent_run_draft_cannot_rerun
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: RUN_ID,
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'custom.demo',
      source: 'draft',
      input: {},
    })
    const draftRerun = await rerunAgent(
      new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}/rerun`, { method: 'POST' }),
      { params: Promise.resolve({ id: RUN_ID }), auth: AUTH },
    )
    expect(draftRerun.status).toBe(409)
    expect(await draftRerun.json()).toMatchObject({ code: 'agent_run_draft_cannot_rerun' })

    // Stale reference on /rerun -> 503
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: RUN_ID,
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'custom.demo',
      source: 'runtime',
      invokerKind: 'user',
      invokerUserId: USER,
      input: {},
    })
    runMock.mockRejectedValueOnce(new AgentDefinitionStaleError('custom.demo', 'skill bar removed'))
    const staleRerun = await rerunAgent(
      new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}/rerun`, { method: 'POST' }),
      { params: Promise.resolve({ id: RUN_ID }), auth: AUTH },
    )
    expect(staleRerun.status).toBe(503)
    expect(await staleRerun.json()).toMatchObject({ code: 'agent_definition_stale_reference' })
  })

  it('POST /agent-definitions forwards attachment settings to the command and rejects invalid limits', async () => {
    const execute = jest.fn(async (_id: string, _options: { input: Record<string, unknown> }) => ({
      result: { item: { id: 'def-1' } },
      logEntry: null,
    }))
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => (token === 'commandBus' ? { execute } : null),
    })
    const post = (extra: Record<string, unknown>) =>
      createAgentDef(
        new Request('http://localhost/api/agent_orchestrator/agent-definitions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...VALID_UPDATE_BODY, slug: 'invoice_reader', ...extra }),
        }),
        { auth: AUTH },
      )

    const settings = { acceptedMediaTypes: ['pdf'], attachmentLimits: { maxCount: 2, maxPdfBytes: 1024 } }
    expect((await post(settings)).status).toBe(201)
    expect(execute.mock.calls[0][1].input).toMatchObject(settings)

    for (const attachmentLimits of [{ maxCount: 0 }, { maxPdfBytes: 26 * 1024 * 1024 }, { maxVideoBytes: 1 }]) {
      const rejected = await post({ ...settings, attachmentLimits })
      expect(rejected.status).toBe(422)
      expect((await rejected.json()).fieldErrors.attachmentLimits).toHaveLength(1)
    }
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('POST /agent-definitions localizes validation banner and fieldErrors using the active locale', async () => {
    const pl = plDict as Record<string, string>
    mockTranslate.mockImplementation((key: string, fallback?: string) => pl[key] ?? fallback ?? key)
    mockCreateRequestContainer.mockResolvedValue({ resolve: () => null })

    const res = await createAgentDef(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: 'INVALID',
          label: '',
          description: '',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: '',
          tools: [],
          skills: [],
          outcomeSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
        }),
      }),
      { auth: AUTH },
    )
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({
      error: pl['agent_orchestrator.errors.validation_failed'],
      code: 'validation_failed',
      fieldErrors: {
        slug: [pl['agent_orchestrator.authoring.errors.slugInvalid']],
        label: [pl['agent_orchestrator.authoring.errors.labelRequired']],
        instructions: [pl['agent_orchestrator.authoring.errors.instructionsRequired']],
      },
    })
  })

  it('loadCallerAcl treats __all__ in organizations as tenant-wide organization access while denying excluded organizations', async () => {
    const OTHER_ORG = '99999999-9999-4999-8999-999999999999'
    const granted = ['agent_orchestrator.agents.author', 'agent_orchestrator.agents.run']
    const makeContainer = (organizations: string[] | null) =>
      ({
        resolve: (token: string) =>
          token === 'rbacService'
            ? {
                loadAcl: jest.fn(async () => ({
                  isSuperAdmin: false,
                  features: granted,
                  organizations,
                })),
              }
            : null,
      }) as never

    await expect(
      loadCallerAcl({
        container: makeContainer(['__all__']),
        auth: AUTH,
        tenantId: TENANT,
        organizationId: OTHER_ORG,
      }),
    ).resolves.toEqual({ isSuperAdmin: false, features: granted })

    await expect(
      loadCallerAcl({
        container: makeContainer([ORG]),
        auth: AUTH,
        tenantId: TENANT,
        organizationId: OTHER_ORG,
      }),
    ).resolves.toEqual({ isSuperAdmin: false, features: [] })

    await expect(
      loadCallerAcl({
        container: makeContainer([OTHER_ORG]),
        auth: AUTH,
        tenantId: TENANT,
        organizationId: OTHER_ORG,
      }),
    ).resolves.toEqual({ isSuperAdmin: false, features: granted })

    await expect(
      loadCallerAcl({
        container: makeContainer(null),
        auth: AUTH,
        tenantId: TENANT,
        organizationId: OTHER_ORG,
      }),
    ).resolves.toEqual({ isSuperAdmin: false, features: granted })
  })
})
