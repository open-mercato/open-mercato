jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

import { randomUUID } from 'node:crypto'
import type { LlmProvider } from '@open-mercato/shared/lib/ai/llm-provider'
import { llmProviderRegistry } from '@open-mercato/shared/lib/ai/llm-provider-registry'
import { seedAgentRegistryForTests, resetAgentRegistryForTests } from '../../lib/agent-registry'
import { POST } from '../../api/ai/chat/route'

const appendMessageMock = jest.fn()
const runtimeOverrideMock = jest.fn()
const streamTextMock = jest.fn()
const container = {
  resolve: (name: string) => {
    if (name === 'rbacService') return { loadAcl: async () => ({ features: ['*'], isSuperAdmin: true }) }
    if (name === 'em') return {}
    throw new Error('[internal] Optional fixture service unavailable')
  },
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'fixture-user', tenantId: 'fixture-tenant', orgId: 'fixture-org' }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => container,
}))
jest.mock('../../lib/llm-bootstrap', () => ({}))
jest.mock('../../lib/conversation-storage', () => ({
  createConversationStorage: () => ({ createOrGet: async () => ({}), appendMessage: (...args: unknown[]) => appendMessageMock(...args) }),
}))
jest.mock('../../data/repositories/AiAgentRuntimeOverrideRepository', () => ({
  AiAgentRuntimeOverrideRepository: jest.fn().mockImplementation(() => ({
    getExact: async () => null,
    getDefault: (...args: unknown[]) => runtimeOverrideMock(...args),
  })),
}))
jest.mock('../../data/repositories/AiTenantModelAllowlistRepository', () => ({
  AiTenantModelAllowlistRepository: jest.fn().mockImplementation(() => ({ getSnapshot: async () => null })),
}))
jest.mock('ai', () => ({
  ...jest.requireActual('ai'),
  convertToModelMessages: async (messages: unknown) => messages,
  streamText: (...args: unknown[]) => streamTextMock(...args),
}))

function provider(id: string): LlmProvider {
  return {
    id, name: id, envKeys: [], defaultModel: 'fixture-model', defaultModels: [],
    isConfigured: () => true,
    resolveApiKey: () => 'synthetic-no-network-key',
    getConfiguredEnvKey: () => 'SYNTHETIC_NO_NETWORK_KEY',
    createModel: jest.fn((options) => ({ provider: id, ...options })),
  }
}

function request() {
  return new Request('http://localhost/api/ai_assistant/ai/chat?agent=fixture.assistant&baseUrl=https%3A%2F%2Fmodel-proxy.example.invalid', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: randomUUID(), messages: [{ id: randomUUID(), role: 'user', content: 'Synthetic turn' }] }),
  })
}

describe('HTTP dispatcher → real agent runtime → real model factory → synthetic adapter', () => {
  const previousEnvironment = { ...process.env }
  let primary: LlmProvider
  let secondary: LlmProvider

  beforeEach(() => {
    jest.clearAllMocks()
    llmProviderRegistry.reset()
    resetAgentRegistryForTests()
    primary = provider('fixture-primary')
    secondary = provider('fixture-secondary')
    llmProviderRegistry.register(primary)
    llmProviderRegistry.register(secondary)
    process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'fixture-primary=https://model-proxy.example.invalid'
    for (const name of Object.keys(process.env)) {
      if (/^(OM_AI_|OPENCODE_)/.test(name)) delete process.env[name]
    }
    seedAgentRegistryForTests([{ id: 'fixture.assistant', moduleId: 'fixture', label: 'Fixture', description: 'Fixture', systemPrompt: 'Synthetic fixture', allowedTools: [] }])
    runtimeOverrideMock.mockResolvedValue({ providerId: primary.id, modelId: 'fixture-model' })
    streamTextMock.mockReturnValue({
      consumeStream: async () => undefined,
      toUIMessageStreamResponse: () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }),
    })
  })

  afterEach(() => {
    llmProviderRegistry.reset()
    resetAgentRegistryForTests()
    for (const name of Object.keys(process.env)) if (!(name in previousEnvironment)) delete process.env[name]
    Object.assign(process.env, previousEnvironment)
  })

  it('constructs only the matching adapter for an approved saved provider and persists the accepted turn', async () => {
    const response = await POST(request() as Parameters<typeof POST>[0])
    expect(response.status).toBe(200)
    await response.text()
    expect(primary.createModel).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://model-proxy.example.invalid', modelId: 'fixture-model' }))
    expect(secondary.createModel).not.toHaveBeenCalled()
    expect(streamTextMock).toHaveBeenCalledTimes(1)
    expect(appendMessageMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ role: 'user' }), expect.objectContaining({ tenantId: 'fixture-tenant', organizationId: 'fixture-org' }))
  })

  it('rejects a provider switch between the two settings reads before constructing an adapter or persisting the user message', async () => {
    runtimeOverrideMock
      .mockResolvedValueOnce({ providerId: primary.id, modelId: 'fixture-model' })
      .mockResolvedValue({ providerId: secondary.id, modelId: 'fixture-model' })
    const response = await POST(request() as Parameters<typeof POST>[0])
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'baseurl_not_allowlisted' })
    expect(runtimeOverrideMock).toHaveBeenCalledTimes(2)
    expect(primary.createModel).not.toHaveBeenCalled()
    expect(secondary.createModel).not.toHaveBeenCalled()
    expect(streamTextMock).not.toHaveBeenCalled()
    expect(appendMessageMock).not.toHaveBeenCalled()
  })
})
