jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

import type { AwilixContainer } from 'awilix'
import type { AiAgentDefinition } from '../../../../../../lib/ai-agent-definition'
import {
  resetAgentRegistryForTests,
  seedAgentRegistryForTests,
} from '../../../../../../lib/agent-registry'

const authMock = jest.fn()
const loadAclMock = jest.fn()
const createRequestContainerMock = jest.fn()
const getSnapshotMock = jest.fn()
const getDefaultMock = jest.fn()
const getExactMock = jest.fn()
const resolveModelMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => {
  const providers = [
    {
      id: 'openai',
      name: 'OpenAI',
      defaultModel: 'gpt-4o',
      defaultModels: [{ id: 'gpt-4o', name: 'GPT-4o' }],
      isConfigured: jest.fn(() => true),
    },
    {
      id: 'lm-studio',
      name: 'LM Studio (local)',
      defaultModel: 'qwen/qwen3.5-9b',
      defaultModels: [{ id: 'qwen/qwen3.5-9b', name: 'qwen/qwen3.5-9b' }],
      isConfigured: jest.fn(() => true),
    },
  ]
  return {
    llmProviderRegistry: {
      register: jest.fn(),
      list: jest.fn(() => providers),
      get: jest.fn((id: string) => providers.find((provider) => provider.id === id) ?? null),
    },
  }
})

jest.mock('../../../../../../data/repositories/AiTenantModelAllowlistRepository', () => ({
  AiTenantModelAllowlistRepository: jest.fn().mockImplementation(() => ({
    getSnapshot: getSnapshotMock,
  })),
}))

jest.mock('../../../../../../data/repositories/AiAgentRuntimeOverrideRepository', () => ({
  AiAgentRuntimeOverrideRepository: jest.fn().mockImplementation(() => ({
    getDefault: getDefaultMock,
    getExact: getExactMock,
  })),
}))

jest.mock('../../../../../../lib/model-factory', () => ({
  AiModelFactoryError: jest.requireActual('../../../../../../lib/model-factory').AiModelFactoryError,
  createModelFactory: jest.fn(() => ({
    resolveModel: resolveModelMock,
  })),
  resolveAllowRuntimeOverride: (input: { allowRuntimeOverride?: boolean; allowRuntimeModelOverride?: boolean }) => {
    if (input.allowRuntimeOverride !== undefined) return input.allowRuntimeOverride !== false
    if (input.allowRuntimeModelOverride !== undefined) return input.allowRuntimeModelOverride !== false
    return true
  },
}))

import { GET } from '../route'
import { AiModelFactoryError } from '../../../../../../lib/model-factory'

function makeAgent(
  overrides: Partial<AiAgentDefinition> & Pick<AiAgentDefinition, 'id' | 'moduleId'>,
): AiAgentDefinition {
  return {
    label: `${overrides.id} label`,
    description: `${overrides.id} description`,
    systemPrompt: 'You are a test agent.',
    allowedTools: [],
    requiredFeatures: ['ai_assistant.view'],
    ...overrides,
  }
}

function buildParams(agentId: string) {
  return { params: Promise.resolve({ agentId }) }
}

describe('GET /api/ai_assistant/ai/agents/[agentId]/models', () => {
  let consoleErrorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    resetAgentRegistryForTests()
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    authMock.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    loadAclMock.mockResolvedValue({
      features: ['ai_assistant.view'],
      isSuperAdmin: false,
    })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') return { loadAcl: loadAclMock }
        if (name === 'em') return {}
        return null
      },
    })
    getSnapshotMock.mockResolvedValue(null)
    getDefaultMock.mockResolvedValue(null)
    getExactMock.mockResolvedValue(null)
    resolveModelMock.mockReturnValue({
      providerId: 'openai',
      modelId: 'gpt-4o',
      source: 'provider_default',
      model: {},
    })
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  afterAll(() => {
    resetAgentRegistryForTests()
  })

  it.each(['no_provider_configured', 'api_key_missing'] as const)('leaves the default unset when model resolution reports %s', async (code) => {
    seedAgentRegistryForTests([makeAgent({ id: 'catalog.assistant', moduleId: 'catalog' })])
    resolveModelMock.mockImplementationOnce(() => { throw new AiModelFactoryError(code, 'Credential is unavailable') })

    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as Parameters<typeof GET>[0],
      buildParams('catalog.assistant'),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      defaultProviderId: null,
      defaultModelId: null,
      defaultProviderName: null,
      defaultModelName: null,
      providers: expect.arrayContaining([expect.objectContaining({ id: 'openai', isDefault: false })]),
    })
  })

  it('uses the tenant runtime override when resolving the picker default', async () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'catalog.assistant', moduleId: 'catalog' }),
    ])
    getDefaultMock.mockResolvedValueOnce({
      providerId: 'lm-studio',
      modelId: 'qwen/qwen3.5-9b',
      baseUrl: null,
    })
    resolveModelMock.mockImplementation((input) => ({
      providerId: input.tenantOverride?.providerId ?? 'openai',
      modelId: input.tenantOverride?.modelId ?? 'gpt-4o',
      source: input.tenantOverride ? 'tenant_override' : 'provider_default',
      model: {},
    }))

    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.defaultProviderId).toBe('lm-studio')
    expect(json.defaultModelId).toBe('qwen/qwen3.5-9b')
    expect(resolveModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantOverride: {
          providerId: 'lm-studio',
          modelId: 'qwen/qwen3.5-9b',
          baseURL: null,
        },
      }),
    )
  })

  it('passes per-agent override and org/tenant default separately to resolveModel', async () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.assistant',
        moduleId: 'catalog',
        defaultProvider: 'openai',
        defaultModel: 'gpt-4o',
      }),
    ])
    getDefaultMock.mockResolvedValueOnce({
      providerId: 'lm-studio',
      modelId: 'qwen/qwen3.5-9b',
      baseUrl: null,
    })
    getExactMock.mockResolvedValueOnce({
      providerId: 'openai',
      modelId: 'gpt-5-mini',
      baseUrl: null,
      allowedOverrideProviders: null,
      allowedOverrideModelsByProvider: {},
    })

    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )

    expect(response.status).toBe(200)
    expect(getDefaultMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      agentId: null,
    })
    expect(getExactMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      agentId: 'catalog.assistant',
    })
    expect(resolveModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentOverride: {
          providerId: 'openai',
          modelId: 'gpt-5-mini',
          baseURL: null,
        },
        tenantOverride: {
          providerId: 'lm-studio',
          modelId: 'qwen/qwen3.5-9b',
          baseURL: null,
        },
      }),
    )
  })

  describe('stored base URL filtering', () => {
    const originalAllowlist = process.env.AI_RUNTIME_BASEURL_ALLOWLIST

    const modelFactory = jest.requireActual<typeof import('../../../../../../lib/model-factory')>(
      '../../../../../../lib/model-factory',
    )
    const provider = {
      id: 'fixture-primary',
      name: 'Fixture provider',
      defaultModel: 'fixture-model',
      defaultModels: [],
      isConfigured: () => true,
      envKeys: [],
      resolveApiKey: () => 'fixture',
      createModel: jest.fn(),
    }

    beforeEach(() => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'fixture-primary=https://picker-proxy.example.invalid'
      resolveModelMock.mockImplementation(modelFactory.createModelFactory({} as AwilixContainer, {
        registry: {
          resolveFirstConfigured: () => provider,
          get: (id) => id === provider.id ? provider : null,
          list: () => [provider],
        },
      }).resolveModel)
      seedAgentRegistryForTests([
        makeAgent({ id: 'catalog.assistant', moduleId: 'catalog' }),
      ])
    })

    afterEach(() => {
      if (originalAllowlist === undefined) delete process.env.AI_RUNTIME_BASEURL_ALLOWLIST
      else process.env.AI_RUNTIME_BASEURL_ALLOWLIST = originalAllowlist
    })

    async function resolveTenantOverrideBaseUrl(storedBaseUrl: string): Promise<unknown> {
      getDefaultMock.mockResolvedValueOnce({
        providerId: 'fixture-primary',
        modelId: 'fixture-model',
        baseUrl: storedBaseUrl,
      })
      const response = await GET(
        new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as Parameters<typeof GET>[0],
        buildParams('catalog.assistant'),
      )
      expect(response.status).toBe(200)
      return resolveModelMock.mock.results[0].value.baseURL
    }

    it('drops a stored baseURL that the current allowlist no longer permits', async () => {
      await expect(resolveTenantOverrideBaseUrl('http://picker-proxy.example.invalid/v1')).resolves.toBeUndefined()
    })

    it('keeps a stored baseURL that the current allowlist still permits', async () => {
      await expect(resolveTenantOverrideBaseUrl('https://picker-proxy.example.invalid/v1')).resolves.toBe(
        'https://picker-proxy.example.invalid/v1',
      )
    })
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)
    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )
    expect(response.status).toBe(401)
    const json = await response.json()
    expect(json.error).toBe('Unauthorized')
  })

  it('returns 404 when the agent id is unknown', async () => {
    seedAgentRegistryForTests([])
    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/unknown.assistant/models') as any,
      buildParams('unknown.assistant'),
    )
    expect(response.status).toBe(404)
    const json = await response.json()
    expect(json.code).toBe('agent_unknown')
  })

  it('returns 403 when the caller lacks the agent\'s required features', async () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.assistant',
        moduleId: 'catalog',
        requiredFeatures: ['catalog.assistant.use'],
      }),
    ])
    loadAclMock.mockResolvedValueOnce({ features: ['ai_assistant.view'], isSuperAdmin: false })
    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )
    expect(response.status).toBe(403)
    const json = await response.json()
    expect(json.code).toBe('agent_features_denied')
  })

  it('returns an empty providers array when allowRuntimeModelOverride is false', async () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.assistant',
        moduleId: 'catalog',
        allowRuntimeModelOverride: false,
      }),
    ])
    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )
    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.allowRuntimeModelOverride).toBe(false)
    expect(json.providers).toEqual([])
  })

  it('marks the response degraded when the tenant allowlist lookup fails', async () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'catalog.assistant', moduleId: 'catalog' }),
    ])
    getSnapshotMock.mockRejectedValueOnce(new Error('connection terminated unexpectedly'))

    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.degraded).toBe(true)
    expect(json.degradedReason).toBe('tenant_allowlist_unavailable')
    expect(json.providers.map((p: { id: string }) => p.id)).toEqual(['openai', 'lm-studio'])
    expect(resolveModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenantAllowlist: null }),
    )
  })

  it('marks the response degraded when the agent runtime override lookup fails', async () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'catalog.assistant', moduleId: 'catalog' }),
    ])
    getExactMock.mockRejectedValueOnce(new Error('connection terminated unexpectedly'))

    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.degraded).toBe(true)
    expect(json.degradedReason).toBe('tenant_allowlist_unavailable')
  })

  it('keeps the tenant clipping when only the agent runtime override lookup fails', async () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'catalog.assistant', moduleId: 'catalog' }),
    ])
    const tenantSnapshot = {
      allowedProviders: ['openai'],
      allowedModelsByProvider: { openai: [] },
    }
    getSnapshotMock.mockResolvedValueOnce(tenantSnapshot)
    getExactMock.mockRejectedValueOnce(new Error('connection terminated unexpectedly'))

    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.degraded).toBe(true)
    expect(json.degradedReason).toBe('tenant_allowlist_unavailable')
    // The snapshot was already resolved when the override read threw, so the list is
    // still tenant-clipped rather than environment-only — the reason code covers the
    // whole tenant-scoped block, so it MUST NOT promise an environment-only list.
    expect(json.providers.map((p: { id: string }) => p.id)).toEqual(['openai'])
    expect(resolveModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenantAllowlist: tenantSnapshot }),
    )
  })

  it('reports a fully resolved response as not degraded', async () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'catalog.assistant', moduleId: 'catalog' }),
    ])

    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.degraded).toBe(false)
    expect(json.degradedReason).toBeNull()
  })

  it('clips providers and models against the tenant allowlist intersection', async () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'catalog.assistant', moduleId: 'catalog' }),
    ])
    getSnapshotMock.mockResolvedValueOnce({
      allowedProviders: ['openai'],
      allowedModelsByProvider: { openai: [] },
    })
    const response = await GET(
      new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/models') as any,
      buildParams('catalog.assistant'),
    )
    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.providers.map((p: { id: string }) => p.id)).toEqual(['openai'])
    const openaiEntry = json.providers.find((p: { id: string }) => p.id === 'openai')
    expect(openaiEntry?.models ?? []).toEqual([])
  })
})
