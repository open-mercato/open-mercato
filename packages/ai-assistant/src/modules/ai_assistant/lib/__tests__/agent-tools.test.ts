import { z } from 'zod'
import type { AiAgentDefinition } from '../ai-agent-definition'
import type { AiToolDefinition } from '../types'
import { resolveAiAgentTools, AgentPolicyError } from '../agent-tools'
import {
  resetAgentRegistryForTests,
  seedAgentRegistryForTests,
} from '../agent-registry'
import { toolRegistry, registerMcpTool } from '../tool-registry'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const testLogger = jest
  .requireMock('@open-mercato/shared/lib/logger')
  .createLogger('test') as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>


function makeAgent(
  overrides: Partial<AiAgentDefinition> & Pick<AiAgentDefinition, 'id' | 'moduleId'>,
): AiAgentDefinition {
  return {
    label: `${overrides.id} label`,
    description: `${overrides.id} description`,
    systemPrompt: 'You are a test agent.',
    allowedTools: [],
    ...overrides,
  }
}

function makeTool(
  overrides: Partial<AiToolDefinition> & Pick<AiToolDefinition, 'name'>,
): AiToolDefinition {
  return {
    description: `${overrides.name} description`,
    inputSchema: z.object({ query: z.string().optional() }),
    handler: async () => ({ ok: true }),
    ...overrides,
  }
}

const baseAuth = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userId: 'user-1',
  features: ['*'],
  isSuperAdmin: true,
}

describe('resolveAiAgentTools', () => {
  let warnSpy: jest.Mock

  beforeEach(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
    warnSpy = testLogger.warn
    warnSpy.mockClear()
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  afterAll(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  it('throws AgentPolicyError with structured deny code when the agent is unknown', async () => {
    await expect(
      resolveAiAgentTools({
        agentId: 'missing.agent',
        authContext: baseAuth,
      }),
    ).rejects.toMatchObject({
      name: 'AgentPolicyError',
      code: 'agent_unknown',
    })
  })

  it('throws AgentPolicyError when the agent requires features the caller lacks', async () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'customers.assistant',
        moduleId: 'customers',
        requiredFeatures: ['customers.assistant.use'],
      }),
    ])

    await expect(
      resolveAiAgentTools({
        agentId: 'customers.assistant',
        authContext: { ...baseAuth, features: [], isSuperAdmin: false },
      }),
    ).rejects.toBeInstanceOf(AgentPolicyError)
  })

  it('returns whitelisted tools adapted to the AI SDK shape', async () => {
    registerMcpTool(makeTool({ name: 'customers.list_people' }), { moduleId: 'customers' })
    registerMcpTool(makeTool({ name: 'customers.get_person' }), { moduleId: 'customers' })
    seedAgentRegistryForTests([
      makeAgent({
        id: 'customers.assistant',
        moduleId: 'customers',
        allowedTools: ['customers.list_people', 'customers.get_person'],
      }),
    ])

    const result = await resolveAiAgentTools({
      agentId: 'customers.assistant',
      authContext: baseAuth,
    })

    expect(result.agent.id).toBe('customers.assistant')
    expect(Object.keys(result.tools).sort()).toEqual([
      'customers__get_person',
      'customers__list_people',
    ])
    for (const [, tool] of Object.entries(result.tools)) {
      expect(tool).toBeDefined()
      expect(typeof (tool as { execute?: unknown }).execute).toBe('function')
    }
  })

<<<<<<< HEAD
=======
  it('threads channel, mutation mode, API key and correlation id into the handler context', async () => {
    const seen: Array<Record<string, unknown>> = []
    registerMcpTool(
      makeTool({
        name: 'customers.list_people',
        handler: async (_input, ctx) => {
          seen.push({
            channel: ctx.channel,
            mutationMode: ctx.mutationMode,
            apiKeyId: ctx.apiKeyId,
            correlationId: ctx.correlationId,
          })
          return { ok: true }
        },
      }),
      { moduleId: 'customers' },
    )
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers', allowedTools: ['customers.list_people'] }),
    ])

    const result = await resolveAiAgentTools({
      agentId: 'customers.assistant',
      authContext: baseAuth,
      channel: 'mcp',
      mutationMode: 'deny',
      apiKeyId: 'key-1',
      correlationId: 'corr-1',
    })
    const tool = result.tools.customers__list_people as { execute: (args: unknown, options?: unknown) => Promise<unknown> }
    await tool.execute({}, { toolCallId: 'call-1', messages: [] })

    expect(seen).toEqual([{ channel: 'mcp', mutationMode: 'deny', apiKeyId: 'key-1', correlationId: 'corr-1' }])
  })

  it('carries the key principal of the auth context into the handler context, apart from the requester key', async () => {
    const seen: Array<Record<string, unknown>> = []
    registerMcpTool(
      makeTool({
        name: 'customers.list_people',
        handler: async (_input, ctx) => {
          seen.push({
            principalApiKeyId: ctx.principalApiKeyId,
            apiKeyUserId: ctx.apiKeyUserId,
            apiKeyId: ctx.apiKeyId,
          })
          return { ok: true }
        },
      }),
      { moduleId: 'customers' },
    )
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers', allowedTools: ['customers.list_people'] }),
    ])

    const result = await resolveAiAgentTools({
      agentId: 'customers.assistant',
      authContext: { ...baseAuth, principalApiKeyId: 'session-key-1', apiKeyUserId: 'session-user-1' },
    })
    const tool = result.tools.customers__list_people as { execute: (args: unknown, options?: unknown) => Promise<unknown> }
    await tool.execute({}, { toolCallId: 'call-1', messages: [] })

    expect(seen).toEqual([{ principalApiKeyId: 'session-key-1', apiKeyUserId: 'session-user-1', apiKeyId: null }])
  })

  it('leaves the verified user out of the handler context when no key principal is set', async () => {
    const seen: Array<Record<string, unknown>> = []
    registerMcpTool(
      makeTool({
        name: 'customers.list_people',
        handler: async (_input, ctx) => {
          seen.push({ ...ctx })
          return { ok: true }
        },
      }),
      { moduleId: 'customers' },
    )
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers', allowedTools: ['customers.list_people'] }),
    ])

    const result = await resolveAiAgentTools({
      agentId: 'customers.assistant',
      authContext: { ...baseAuth, apiKeyUserId: 'session-user-1' },
    })
    const tool = result.tools.customers__list_people as { execute: (args: unknown, options?: unknown) => Promise<unknown> }
    await tool.execute({}, { toolCallId: 'call-1', messages: [] })

    expect(seen[0]).not.toHaveProperty('principalApiKeyId')
    expect(seen[0]).not.toHaveProperty('apiKeyUserId')
  })

  it('stamps the agent channel on the handler context by default', async () => {
    const seen: unknown[] = []
    registerMcpTool(
      makeTool({
        name: 'customers.list_people',
        handler: async (_input, ctx) => {
          seen.push(ctx.channel)
          return { ok: true }
        },
      }),
      { moduleId: 'customers' },
    )
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers', allowedTools: ['customers.list_people'] }),
    ])

    const result = await resolveAiAgentTools({ agentId: 'customers.assistant', authContext: baseAuth })
    const tool = result.tools.customers__list_people as { execute: (args: unknown, options?: unknown) => Promise<unknown> }
    await tool.execute({}, { toolCallId: 'call-1', messages: [] })

    expect(seen).toEqual(['agent'])
  })

  it.each([
    { label: 'the API key when the run carries one', apiKeyId: 'key-1', expected: { sub: 'api_key:key-1', isApiKey: true, keyId: 'key-1' } },
    { label: 'the user when the run has no API key', apiKeyId: undefined, expected: { sub: 'user-1', userId: 'user-1' } },
  ])('runs search.hybrid_search as $label', async ({ apiKeyId, expected }) => {
    const searchTool = searchAiTools.find((entry) => entry.name === 'search.hybrid_search')
    if (!searchTool) throw new Error('search.hybrid_search missing')
    registerMcpTool(searchTool, { moduleId: 'search' })
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers', allowedTools: ['search.hybrid_search'] }),
    ])
    const viewers: unknown[] = []
    const searchService = {
      search: async (_query: string, options: { viewer?: { auth: unknown } }) => {
        viewers.push(options.viewer?.auth)
        return []
      },
    }
    const searchIndexer = { getEntityConfig: () => undefined, getAllEntityConfigs: () => [] }
    ;(createRequestContainer as jest.Mock).mockResolvedValueOnce({
      resolve: (name: string) => {
        if (name === 'searchService') return searchService
        if (name === 'searchIndexer') return searchIndexer
        return undefined
      },
    })

    const result = await resolveAiAgentTools({
      agentId: 'customers.assistant',
      authContext: baseAuth,
      ...(apiKeyId ? { channel: 'mcp' as const, mutationMode: 'approval' as const, apiKeyId } : {}),
    })
    const tool = result.tools.search__hybrid_search as { execute: (args: unknown, options?: unknown) => Promise<unknown> }
    await tool.execute({ q: 'clause' }, { toolCallId: 'call-1', messages: [] })

    expect(viewers).toHaveLength(1)
    expect(viewers[0]).toMatchObject(expected)
    if (apiKeyId) expect(viewers[0]).not.toHaveProperty('userId')
  })

>>>>>>> 86766cdce5 (security(attachments): apply owner access policies to direct attachment readers (#10772))
  it('skips tools the caller lacks features for and still returns the rest', async () => {
    registerMcpTool(
      makeTool({
        name: 'customers.list_people',
        requiredFeatures: ['customers.people.view'],
      }),
      { moduleId: 'customers' },
    )
    registerMcpTool(
      makeTool({
        name: 'catalog.list_products',
        requiredFeatures: ['catalog.products.view'],
      }),
      { moduleId: 'catalog' },
    )
    seedAgentRegistryForTests([
      makeAgent({
        id: 'customers.assistant',
        moduleId: 'customers',
        allowedTools: ['customers.list_people', 'catalog.list_products'],
      }),
    ])

    const result = await resolveAiAgentTools({
      agentId: 'customers.assistant',
      authContext: {
        ...baseAuth,
        features: ['customers.people.view'],
        isSuperAdmin: false,
      },
    })

    expect(Object.keys(result.tools)).toEqual(['customers__list_people'])
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ toolName: 'catalog.list_products' }),
    )
  })

  it('skips a whitelisted tool that vanished from the registry between checks', async () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'customers.assistant',
        moduleId: 'customers',
        allowedTools: ['customers.list_people'],
      }),
    ])

    const result = await resolveAiAgentTools({
      agentId: 'customers.assistant',
      authContext: baseAuth,
    })

    // Tool never registered -> policy gate returns tool_unknown -> warn + skip.
    expect(result.tools).toEqual({})
    expect(warnSpy).toHaveBeenCalled()
  })
})
