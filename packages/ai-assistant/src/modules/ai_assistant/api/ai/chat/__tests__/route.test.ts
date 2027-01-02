jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

import { reportAiAssistantError } from '../../../../lib/report-ai-assistant-error'
import { z } from 'zod'
import type { AiAgentDefinition } from '../../../../lib/ai-agent-definition'
import type { AiToolDefinition } from '../../../../lib/types'
import {
  resetAgentRegistryForTests,
  seedAgentRegistryForTests,
} from '../../../../lib/agent-registry'
import { toolRegistry, registerMcpTool } from '../../../../lib/tool-registry'
import { StoredAiBaseUrlNotAllowlistedError } from '../../../../lib/baseurl-allowlist'

const authMock = jest.fn()
const loadAclMock = jest.fn()
const createRequestContainerMock = jest.fn()
const runAiAgentTextMock = jest.fn()
const createOrGetConversationMock = jest.fn()
const appendConversationMessageMock = jest.fn()

jest.mock('../../../../lib/report-ai-assistant-error')
jest.mock('../../../../lib/chat-attachment-access', () => ({
  validateChatUploads: async (_container: unknown, _auth: unknown, ids?: string[]) =>
    ids?.length ? ['image/jpeg'] : [],
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

const resolveToolPrincipalIdsMock = jest.fn()

jest.mock('../../../../lib/api-key-principal', () => ({
  resolveToolPrincipalIds: (...args: unknown[]) => resolveToolPrincipalIdsMock(...args),
}))

const resolveAiToolScopeMock = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  resolveAiToolScope: (...args: unknown[]) => resolveAiToolScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string) => jest.requireActual<Record<string, string>>('../../../../i18n/en.json')[key],
  }),
}))

jest.mock('../../../../lib/agent-runtime', () => {
  const actual = jest.requireActual<typeof import('../../../../lib/agent-runtime')>('../../../../lib/agent-runtime')
  return {
    ...actual,
    runAiAgentText: (...args: unknown[]) => runAiAgentTextMock(...args),
  }
})

jest.mock('../../../../lib/conversation-storage', () => ({
  createConversationStorage: jest.fn(() => ({
    createOrGet: (...args: unknown[]) => createOrGetConversationMock(...args),
    appendMessage: (...args: unknown[]) => appendConversationMessageMock(...args),
  })),
}))

const getMock = jest.fn()
const listMock = jest.fn()
const resolveFirstConfiguredMock = jest.fn()

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => ({
  llmProviderRegistry: {
    get: (...args: unknown[]) => getMock(...args),
    list: (...args: unknown[]) => listMock(...args),
    resolveFirstConfigured: (...args: unknown[]) => resolveFirstConfiguredMock(...args),
  },
}))

const readBaseurlAllowlistMock = jest.fn()
const isBaseurlAllowlistedMock = jest.fn()

jest.mock('../../../../lib/baseurl-allowlist', () => ({
  ...jest.requireActual<typeof import('../../../../lib/baseurl-allowlist')>('../../../../lib/baseurl-allowlist'),
  readBaseurlAllowlist: (...args: unknown[]) => readBaseurlAllowlistMock(...args),
  isBaseurlAllowlisted: (...args: unknown[]) => isBaseurlAllowlistedMock(...args),
}))

const tenantAllowlistGetSnapshotMock = jest.fn()
const agentRuntimeOverrideGetExactMock = jest.fn()
const agentRuntimeOverrideGetDefaultMock = jest.fn()

jest.mock('../../../../data/repositories/AiTenantModelAllowlistRepository', () => ({
  AiTenantModelAllowlistRepository: jest.fn().mockImplementation(() => ({
    getSnapshot: (...args: unknown[]) => tenantAllowlistGetSnapshotMock(...args),
  })),
}))

jest.mock('../../../../data/repositories/AiAgentRuntimeOverrideRepository', () => ({
  AiAgentRuntimeOverrideRepository: jest.fn().mockImplementation(() => ({
    getExact: (...args: unknown[]) => agentRuntimeOverrideGetExactMock(...args),
    getDefault: (...args: unknown[]) => agentRuntimeOverrideGetDefaultMock(...args),
  })),
}))

import { POST } from '../route'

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
    inputSchema: z.object({}),
    handler: async () => ({ ok: true }),
    ...overrides,
  }
}

function buildRequest(options: {
  agent?: string | null
  body?: unknown
  bodyRaw?: string
  headers?: Record<string, string>
}): Request {
  const url = new URL('http://localhost/api/ai/chat')
  if (options.agent !== undefined && options.agent !== null) {
    url.searchParams.set('agent', options.agent)
  }
  const init: RequestInit = { method: 'POST' }
  if (options.bodyRaw !== undefined) {
    init.body = options.bodyRaw
  } else if (options.body !== undefined) {
    init.body = JSON.stringify(options.body)
    init.headers = { 'content-type': 'application/json', ...(options.headers ?? {}) }
  }
  return new Request(url, init)
}

describe('POST /api/ai/chat', () => {
  let consoleErrorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    resetAgentRegistryForTests()
    toolRegistry.clear()
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    authMock.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    loadAclMock.mockResolvedValue({ features: ['ai_assistant.view'], isSuperAdmin: false })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') return { loadAcl: loadAclMock }
        if (name === 'em') return {}
        return null
      },
    })
    tenantAllowlistGetSnapshotMock.mockResolvedValue(null)
    agentRuntimeOverrideGetExactMock.mockResolvedValue(null)
    agentRuntimeOverrideGetDefaultMock.mockResolvedValue(null)
    createOrGetConversationMock.mockResolvedValue({})
    appendConversationMessageMock.mockResolvedValue({})
    resolveToolPrincipalIdsMock.mockResolvedValue({})
    runAiAgentTextMock.mockResolvedValue(
      new Response('data: {"type":"text","content":"ok"}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    )
    // Phase 4a defaults: provider registry returns a configured provider by default
    getMock.mockReturnValue({ id: 'openai', isConfigured: () => true })
    listMock.mockReturnValue([{ id: 'openai', isConfigured: () => true }])
    readBaseurlAllowlistMock.mockReturnValue(['openrouter.ai'])
    isBaseurlAllowlistedMock.mockReturnValue(true)
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  afterAll(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)

    const response = await POST(buildRequest({ agent: 'customers.assistant', body: { messages: [{ role: 'user', content: 'hi' }] } }) as any)

    expect(response.status).toBe(401)
    const json = await response.json()
    expect(json.code).toBe('unauthenticated')
  })

  it('returns 400 when the agent query param is missing', async () => {
    const response = await POST(buildRequest({ body: { messages: [{ role: 'user', content: 'hi' }] } }) as any)

    expect(response.status).toBe(400)
    const json = await response.json()
    expect(json.code).toBe('validation_error')
  })

  it('returns 400 when the agent query param is malformed', async () => {
    const response = await POST(buildRequest({ agent: 'BadAgent', body: { messages: [{ role: 'user', content: 'hi' }] } }) as any)

    expect(response.status).toBe(400)
    const json = await response.json()
    expect(json.code).toBe('validation_error')
  })

  it('returns 400 when body fails zod validation (missing messages)', async () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
    ])

    const response = await POST(buildRequest({ agent: 'customers.assistant', body: {} }) as any)

    expect(response.status).toBe(400)
    const json = await response.json()
    expect(json.code).toBe('validation_error')
  })

  it('returns 400 when messages exceed the cap', async () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
    ])

    const messages = Array.from({ length: 101 }, (_, index) => ({
      role: 'user' as const,
      content: `msg-${index}`,
    }))

    const response = await POST(buildRequest({ agent: 'customers.assistant', body: { messages } }) as any)

    expect(response.status).toBe(400)
    const json = await response.json()
    expect(json.code).toBe('validation_error')
  })

  it('returns 404 for an unknown agent', async () => {
    // registry intentionally empty
    const response = await POST(
      buildRequest({ agent: 'customers.missing', body: { messages: [{ role: 'user', content: 'hi' }] } }) as any,
    )

    expect(response.status).toBe(404)
    const json = await response.json()
    expect(json.code).toBe('agent_unknown')
  })

  it('returns 403 when the agent requires features the user lacks', async () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'customers.assistant',
        moduleId: 'customers',
        requiredFeatures: ['customers.assistant.use'],
      }),
    ])
    loadAclMock.mockResolvedValueOnce({ features: ['ai_assistant.view'], isSuperAdmin: false })

    const response = await POST(
      buildRequest({
        agent: 'customers.assistant',
        body: { messages: [{ role: 'user', content: 'hi' }] },
      }) as any,
    )

    expect(response.status).toBe(403)
    const json = await response.json()
    expect(json.code).toBe('agent_features_denied')
  })

  it('returns 409 when an object-mode agent is invoked via chat transport', async () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.extract',
        moduleId: 'catalog',
        executionMode: 'object',
        output: { schema: z.object({ title: z.string() }) },
      }),
    ])

    const response = await POST(
      buildRequest({
        agent: 'catalog.extract',
        body: { messages: [{ role: 'user', content: 'hi' }] },
      }) as any,
    )

    expect(response.status).toBe(409)
    const json = await response.json()
    expect(json.code).toBe('execution_mode_not_supported')
  })

  it.each([null, Array(100).fill('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').join(',')])(
    'passes a transient selection to the current turn without saving it on the conversation %#',
    async (recordId) => {
      const agent = 'customers.deal_analyzer'
      seedAgentRegistryForTests([makeAgent({ id: agent, moduleId: 'customers' })])
      const pageContext = { entityType: 'customers.deal', recordId, transientSelection: true }
      const response = await POST(buildRequest({
        agent,
        body: {
          conversationId: 'conv-deals',
          messages: [{ id: 'm1', role: 'user', content: 'Analyze' }],
          pageContext: { ...pageContext, extra: { selectedCount: 123 }, recordType: null },
        },
      }) as Parameters<typeof POST>[0])
      expect(response.status).toBe(200)
      await response.text()
      expect(runAiAgentTextMock.mock.calls[0][0].pageContext).toEqual(pageContext)
      expect(createOrGetConversationMock.mock.calls[0][0].pageContext).toBeNull()
    },
  )

  it('delegates to runAiAgentText with the resolved auth and body payload', async () => {
    registerMcpTool(
      makeTool({ name: 'customers.list_people', requiredFeatures: ['customers.people.view'] }),
      { moduleId: 'customers' },
    )
    seedAgentRegistryForTests([
      makeAgent({
        id: 'customers.assistant',
        moduleId: 'customers',
        allowedTools: ['customers.list_people'],
      }),
    ])

    const response = await POST(
      buildRequest({
        agent: 'customers.assistant',
        body: {
          messages: [{ role: 'user', content: 'Hello assistant' }],
          debug: true,
          pageContext: { pageId: 'customers.people' },
        },
      }) as any,
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(runAiAgentTextMock).toHaveBeenCalledTimes(1)
    const callArg = runAiAgentTextMock.mock.calls[0][0] as {
      agentId: string
      messages: unknown
      debug?: boolean
      pageContext?: { pageId?: string }
      authContext: { tenantId: string | null; organizationId: string | null; userId: string }
      container: unknown
    }
    expect(callArg.agentId).toBe('customers.assistant')
    expect(callArg.debug).toBe(true)
    expect(callArg.pageContext).toEqual({ pageId: 'customers.people' })
    expect(callArg.authContext.userId).toBe('user-1')
    expect(callArg.authContext.tenantId).toBe('tenant-1')
    expect(callArg.authContext.organizationId).toBe('org-1')
    expect(callArg.container).toBeDefined()
  })

  it('passes the key principal of a key-authenticated request to the agent runtime', async () => {
    seedAgentRegistryForTests([makeAgent({ id: 'customers.assistant', moduleId: 'customers' })])
    const keyAuth = { sub: 'api_key:key-1', isApiKey: true, keyId: 'key-1', tenantId: 'tenant-1', orgId: 'org-1' }
    authMock.mockResolvedValue(keyAuth)
    resolveToolPrincipalIdsMock.mockResolvedValue({ principalApiKeyId: 'key-1', apiKeyUserId: 'user-1' })

    const response = await POST(
      buildRequest({ agent: 'customers.assistant', body: { messages: [{ role: 'user', content: 'Hello' }] } }) as any,
    )

    expect(response.status).toBe(200)
    expect(resolveToolPrincipalIdsMock).toHaveBeenCalledWith(expect.anything(), keyAuth)
    expect(runAiAgentTextMock.mock.calls[0][0].authContext).toMatchObject({ userId: 'api_key:key-1', principalApiKeyId: 'key-1', apiKeyUserId: 'user-1' })
  })

  it('passes a generated runId with the chat channel and the request correlation id', async () => {
    seedAgentRegistryForTests([makeAgent({ id: 'customers.assistant', moduleId: 'customers' })])

    await POST(
      buildRequest({
        agent: 'customers.assistant',
        body: { messages: [{ role: 'user', content: 'Hello assistant' }] },
        headers: { 'x-correlation-id': ' corr-42 ' },
      }) as any,
    )

    const callArg = runAiAgentTextMock.mock.calls[0][0] as {
      runId?: string
      trace?: { channel?: string; correlationId?: string }
    }
    expect(callArg.runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(callArg.trace).toEqual({ channel: 'chat', correlationId: 'corr-42' })
  })

  it('keeps the chat channel and a generated correlation id for client-supplied playground metadata', async () => {
    seedAgentRegistryForTests([makeAgent({ id: 'customers.assistant', moduleId: 'customers' })])

    await POST(
      buildRequest({
        agent: 'customers.assistant',
        body: {
          messages: [{ role: 'user', content: 'Hello assistant' }],
          pageContext: { source: 'playground', pageId: 'ai_assistant.playground' },
        },
      }) as any,
    )

    const callArg = runAiAgentTextMock.mock.calls[0][0] as {
      runId?: string
      trace?: { channel?: string; correlationId?: string }
    }
    expect(callArg.trace?.channel).toBe('chat')
    expect(callArg.trace?.correlationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(callArg.trace?.correlationId).not.toBe(callArg.runId)
  })

  it('persists the accepted user message and the assistant message after the stream finishes', async () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'customers.assistant',
        moduleId: 'customers',
        acceptedMediaTypes: ['image'],
      }),
    ])
    runAiAgentTextMock.mockResolvedValueOnce(
      new Response(
        [
          'data: {"type":"text-delta","delta":"Hello"}\n\n',
          'data: {"type":"text-delta","delta":" world"}\n\n',
          'data: [DONE]\n\n',
        ].join(''),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      ),
    )

    const response = await POST(
      buildRequest({
        agent: 'customers.assistant',
        body: {
          conversationId: 'conv-persist-1',
          attachmentIds: ['8e38729a-1e07-4d9e-88ad-93d93fea3904'],
          messages: [
            {
              id: 'msg-user-1',
              role: 'user',
              content: 'Hello assistant',
              files: [
                {
                  id: '8e38729a-1e07-4d9e-88ad-93d93fea3904',
                  name: 'IMG_5328.JPEG',
                  type: 'image/jpeg',
                },
              ],
            },
          ],
        },
      }) as any,
    )
    await response.text()

    expect(createOrGetConversationMock).toHaveBeenCalledWith(
      {
        conversationId: 'conv-persist-1',
        agentId: 'customers.assistant',
        pageContext: null,
      },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
      },
    )
    expect(appendConversationMessageMock).toHaveBeenNthCalledWith(
      1,
      'conv-persist-1',
      expect.objectContaining({
        clientMessageId: 'msg-user-1',
        role: 'user',
        content: 'Hello assistant',
        attachmentIds: ['8e38729a-1e07-4d9e-88ad-93d93fea3904'],
        files: [
          {
            id: '8e38729a-1e07-4d9e-88ad-93d93fea3904',
            name: 'IMG_5328.JPEG',
            mimeType: 'image/jpeg',
          },
        ],
      }),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
      }),
    )
    expect(appendConversationMessageMock).toHaveBeenNthCalledWith(
      2,
      'conv-persist-1',
      expect.objectContaining({
        clientMessageId: 'msg-user-1:assistant',
        role: 'assistant',
        content: 'Hello world',
        metadata: { runId: (runAiAgentTextMock.mock.calls[0][0] as { runId: string }).runId },
      }),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
      }),
    )
  })

  it('returns 403 conversation_read_only and does not invoke runAiAgentText when createOrGet throws AiChatConversationAccessError', async () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'customers.assistant',
        moduleId: 'customers',
      }),
    ])
    const accessError = new Error('Conversation is not accessible to the caller.')
    accessError.name = 'AiChatConversationAccessError'
    createOrGetConversationMock.mockRejectedValueOnce(accessError)

    const response = await POST(
      buildRequest({
        agent: 'customers.assistant',
        body: {
          conversationId: 'conv-other-user',
          messages: [{ id: 'msg-user-1', role: 'user', content: 'Trying to reply to shared chat' }],
        },
      }) as any,
    )

    expect(response.status).toBe(403)
    const json = await response.json()
    expect(json.code).toBe('conversation_read_only')
    expect(runAiAgentTextMock).not.toHaveBeenCalled()
    expect(appendConversationMessageMock).not.toHaveBeenCalled()
  })


  it('persists the end-of-turn citations chunk as a citations ui part', async () => {
    seedAgentRegistryForTests([makeAgent({ id: 'customers.assistant', moduleId: 'customers' })])
    const payload = {
      citations: [{ kind: 'record', ref: 'customers:customer_deal:a', label: 'Deal A' }],
      read: [{ kind: 'record', ref: 'customers:customer_deal:a', label: 'Deal A' }],
      readTotal: 1,
    }
    runAiAgentTextMock.mockResolvedValueOnce(
      new Response(
        [
          'data: {"type":"text-delta","delta":"Deal A"}\n\n',
          `data: ${JSON.stringify({ type: 'data-ai-citations', data: payload })}\n\n`,
          'data: {"type":"finish"}\n\n',
          'data: [DONE]\n\n',
        ].join(''),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    )
    const response = await POST(
      buildRequest({
        agent: 'customers.assistant',
        body: {
          conversationId: 'conv-citations-1',
          messages: [{ id: 'msg-user-c', role: 'user', content: 'Which deal?' }],
        },
      }) as any,
    )
    await response.text()
    expect(appendConversationMessageMock).toHaveBeenNthCalledWith(
      2,
      'conv-citations-1',
      expect.objectContaining({
        role: 'assistant',
        content: 'Deal A',
        uiParts: [{ componentId: 'ai_assistant:citations', payload, key: 'turn-citations' }],
      }),
      expect.anything(),
    )
  })

  it('does not persist a user message when runtime provider validation rejects after the precheck', async () => {
    const { RuntimeBaseurlNotAllowlistedError } = await import('../../../../lib/baseurl-allowlist')
    seedAgentRegistryForTests([makeAgent({ id: 'customers.assistant', moduleId: 'customers' })])
    runAiAgentTextMock.mockRejectedValueOnce(new RuntimeBaseurlNotAllowlistedError())
    const response = await POST(buildRequest({
      agent: 'customers.assistant',
      body: { conversationId: 'rejected-provider-turn', messages: [{ id: 'rejected-message', role: 'user', content: 'hello' }] },
    }) as Parameters<typeof POST>[0])
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'baseurl_not_allowlisted' })
    expect(appendConversationMessageMock).not.toHaveBeenCalled()
  })

  it('returns a generic 500 and reports an unexpected dispatch failure', async () => {
    seedAgentRegistryForTests([makeAgent({ id: 'customers.assistant', moduleId: 'customers' })])
    const failure = new Error('Mock runtime failure')
    runAiAgentTextMock.mockRejectedValueOnce(failure)

    const response = await POST(buildRequest({
      agent: 'customers.assistant',
      body: { messages: [{ role: 'user', content: 'Test message' }] },
    }) as Parameters<typeof POST>[0])

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Agent dispatch failed.', code: 'internal_error' })
    expect(reportAiAssistantError).toHaveBeenCalledWith(failure, 'ai_assistant.chat_dispatch_failed')
  })

  it('maps AgentPolicyError thrown by the runtime to the canonical HTTP status', async () => {
    const { AgentPolicyError } = await import('../../../../lib/agent-tools')
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
    ])
    runAiAgentTextMock.mockRejectedValueOnce(
      new AgentPolicyError('tool_not_whitelisted', 'Tool not whitelisted'),
    )

    const response = await POST(
      buildRequest({
        agent: 'customers.assistant',
        body: { messages: [{ role: 'user', content: 'hi' }] },
      }) as any,
    )

    expect(response.status).toBe(409)
    const json = await response.json()
    expect(json.code).toBe('tool_not_whitelisted')
  })

  it('returns the localized error for a disallowed saved endpoint', async () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
    ])
    runAiAgentTextMock.mockRejectedValueOnce(new StoredAiBaseUrlNotAllowlistedError())

    const response = await POST(buildRequest({
      agent: 'customers.assistant',
      body: { messages: [{ role: 'user', content: 'Test message' }] },
    }) as Parameters<typeof POST>[0])

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      code: 'baseurl_not_allowlisted',
      error: 'The saved AI endpoint is no longer allowed. Contact your administrator to update the AI settings.',
    })
  })

  describe('Phase 4a — query-param override validation', () => {
    function buildRequestWithOverrides(overrides: {
      provider?: string
      model?: string
      baseUrl?: string
    }): Request {
      const url = new URL('http://localhost/api/ai/chat')
      url.searchParams.set('agent', 'customers.assistant')
      if (overrides.provider) url.searchParams.set('provider', overrides.provider)
      if (overrides.model) url.searchParams.set('model', overrides.model)
      if (overrides.baseUrl) url.searchParams.set('baseUrl', overrides.baseUrl)
      return new Request(url, {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        headers: { 'content-type': 'application/json' },
      })
    }

    it('returns 400 with code runtime_override_disabled when agent has allowRuntimeOverride: false', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers', allowRuntimeOverride: false }),
      ])

      const response = await POST(buildRequestWithOverrides({ provider: 'openai' }) as any)

      expect(response.status).toBe(400)
      const json = await response.json()
      expect(json.code).toBe('runtime_override_disabled')
    })

    it('honors the deprecated allowRuntimeModelOverride: false alias when the canonical flag is absent', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers', allowRuntimeModelOverride: false }),
      ])

      const response = await POST(buildRequestWithOverrides({ provider: 'openai' }) as any)

      expect(response.status).toBe(400)
      expect((await response.json()).code).toBe('runtime_override_disabled')
    })

    it('lets the canonical allowRuntimeOverride: true win over allowRuntimeModelOverride: false', async () => {
      getMock.mockReturnValue(null)
      seedAgentRegistryForTests([
        makeAgent({
          id: 'customers.assistant',
          moduleId: 'customers',
          allowRuntimeOverride: true,
          allowRuntimeModelOverride: false,
        }),
      ])

      const response = await POST(buildRequestWithOverrides({ provider: 'unknown-provider' }) as any)

      expect(response.status).toBe(400)
      expect((await response.json()).code).toBe('provider_unknown')
    })

    it('returns 400 with code provider_unknown when provider is not registered', async () => {
      getMock.mockReturnValue(null)
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const response = await POST(buildRequestWithOverrides({ provider: 'unknown-provider' }) as any)

      expect(response.status).toBe(400)
      const json = await response.json()
      expect(json.code).toBe('provider_unknown')
    })

    it('returns 400 with code provider_not_configured when provider is registered but not configured', async () => {
      getMock.mockReturnValue({ id: 'openai', isConfigured: () => false })
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const response = await POST(buildRequestWithOverrides({ provider: 'openai' }) as any)

      expect(response.status).toBe(400)
      const json = await response.json()
      expect(json.code).toBe('provider_not_configured')
    })

    it('returns 400 with code baseurl_not_allowlisted when baseUrl is not in the allowlist', async () => {
      isBaseurlAllowlistedMock.mockReturnValue(false)
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const response = await POST(buildRequestWithOverrides({ baseUrl: 'https://evil.example.com/v1' }) as any)

      expect(response.status).toBe(400)
      const json = await response.json()
      expect(json.code).toBe('baseurl_not_allowlisted')
    })

    it('accepts valid provider and model overrides and forwards requestOverride to runAiAgentText', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      await POST(buildRequestWithOverrides({ provider: 'openai', model: 'gpt-5-mini' }) as any)

      expect(runAiAgentTextMock).toHaveBeenCalledTimes(1)
      const callArg = runAiAgentTextMock.mock.calls[0][0] as {
        requestOverride?: { providerId?: string | null; modelId?: string | null; baseURL?: string | null }
      }
      expect(callArg.requestOverride).toEqual({
        providerId: 'openai',
        modelId: 'gpt-5-mini',
        baseURL: null,
      })
    })

    it('does NOT set requestOverride when no override query params are present', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      await POST(
        buildRequest({ agent: 'customers.assistant', body: { messages: [{ role: 'user', content: 'hi' }] } }) as any,
      )

      const callArg = runAiAgentTextMock.mock.calls[0][0] as { requestOverride?: unknown }
      expect(callArg.requestOverride).toBeUndefined()
    })

    it('accepts valid baseUrl that passes the allowlist check', async () => {
      isBaseurlAllowlistedMock.mockReturnValue(true)
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const response = await POST(
        buildRequestWithOverrides({ baseUrl: 'https://openrouter.ai/api/v1' }) as any,
      )

      expect(response.status).toBe(200)
      const callArg = runAiAgentTextMock.mock.calls[0][0] as {
        requestOverride?: { providerId?: string | null; modelId?: string | null; baseURL?: string | null }
      }
      expect(callArg.requestOverride?.baseURL).toBe('https://openrouter.ai/api/v1')
    })

    describe('with the real AI_RUNTIME_BASEURL_ALLOWLIST helper (issue #7228)', () => {
      const originalAllowlist = process.env.AI_RUNTIME_BASEURL_ALLOWLIST
      const actualBaseurlAllowlist = jest.requireActual<typeof import('../../../../lib/baseurl-allowlist')>(
        '../../../../lib/baseurl-allowlist',
      )

      beforeEach(() => {
        process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'api.openai.com,http://localhost:11434'
        readBaseurlAllowlistMock.mockImplementation(actualBaseurlAllowlist.readBaseurlAllowlist)
        isBaseurlAllowlistedMock.mockImplementation(actualBaseurlAllowlist.isBaseurlAllowlisted)
        seedAgentRegistryForTests([
          makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
        ])
      })

      afterEach(() => {
        if (originalAllowlist === undefined) delete process.env.AI_RUNTIME_BASEURL_ALLOWLIST
        else process.env.AI_RUNTIME_BASEURL_ALLOWLIST = originalAllowlist
      })

      it.each([
        ['http://api.openai.com/v1'],
        ['https://api.openai.com:8443/v1'],
        ['https://localhost:11434/v1'],
      ])('rejects %s with baseurl_not_allowlisted and never dispatches', async (baseUrl) => {
        const response = await POST(buildRequestWithOverrides({ baseUrl }) as any)

        expect(response.status).toBe(400)
        const json = await response.json()
        expect(json.code).toBe('baseurl_not_allowlisted')
        expect(runAiAgentTextMock).not.toHaveBeenCalled()
      })

      it.each([
        ['https://api.openai.com/v1'],
        ['http://localhost:11434/v1'],
      ])('forwards %s', async (baseUrl) => {
        const response = await POST(buildRequestWithOverrides({ baseUrl }) as any)

        expect(response.status).toBe(200)
        const callArg = runAiAgentTextMock.mock.calls[0][0] as { requestOverride?: { baseURL?: string | null } }
        expect(callArg.requestOverride?.baseURL).toBe(baseUrl)
      })

      describe('provider-scoped entries', () => {
        const baseUrl = 'https://model-proxy.example.invalid/v1'
        const providers = ['fixture-primary', 'fixture-secondary'].map((id) => ({
          id,
          defaultModel: 'fixture-model',
          isConfigured: () => true,
          createModel: jest.fn(),
          resolveApiKey: jest.fn(),
        }))

        beforeEach(() => {
          process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'fixture-primary=https://model-proxy.example.invalid'
          listMock.mockReturnValue(providers)
          getMock.mockImplementation((id: string) => providers.find((provider) => provider.id === id))
          resolveFirstConfiguredMock.mockImplementation(({ order }: { order?: readonly string[] }) =>
            providers.find((provider) => provider.id === order?.[0]) ?? providers[0],
          )
        })

        it('allows a URL without an explicit provider when the saved default matches', async () => {
          agentRuntimeOverrideGetDefaultMock.mockResolvedValue({ providerId: 'fixture-primary' })

          const response = await POST(buildRequestWithOverrides({ baseUrl }) as Parameters<typeof POST>[0])

          expect(response.status).toBe(200)
          expect(runAiAgentTextMock).toHaveBeenCalledWith(expect.objectContaining({
            requestOverride: expect.objectContaining({ baseURL: baseUrl }),
          }))
          expect(providers[0].createModel).not.toHaveBeenCalled()
        })

        it('rejects a URL for a different effective provider before persisting or dispatching', async () => {
          const response = await POST(buildRequestWithOverrides({
            baseUrl,
            provider: 'fixture-primary',
            model: 'fixture-secondary/fixture-model',
          }) as Parameters<typeof POST>[0])

          expect(response.status).toBe(400)
          expect(await response.json()).toMatchObject({ code: 'baseurl_not_allowlisted' })
          expect(appendConversationMessageMock).not.toHaveBeenCalled()
          expect(runAiAgentTextMock).not.toHaveBeenCalled()
          expect(providers[1].createModel).not.toHaveBeenCalled()
        })

        it('fails closed when the saved provider lookup is unavailable', async () => {
          agentRuntimeOverrideGetDefaultMock.mockRejectedValue(new Error('fixture lookup failure'))

          const response = await POST(buildRequestWithOverrides({ baseUrl }) as Parameters<typeof POST>[0])

          expect(response.status).toBe(503)
          expect(await response.json()).toMatchObject({ code: 'tenant_allowlist_unavailable' })
          expect(runAiAgentTextMock).not.toHaveBeenCalled()
        })
      })
    })
  })

  describe('Phase 1780-5 / 1780-6 — env + tenant allowlist rejections', () => {
    function buildRequestWithOverrides(overrides: {
      provider?: string
      model?: string
    }): Request {
      const url = new URL('http://localhost/api/ai/chat')
      url.searchParams.set('agent', 'customers.assistant')
      if (overrides.provider) url.searchParams.set('provider', overrides.provider)
      if (overrides.model) url.searchParams.set('model', overrides.model)
      return new Request(url, {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        headers: { 'content-type': 'application/json' },
      })
    }

    const savedEnv: Record<string, string | undefined> = {}
    const ENV_KEYS = [
      'OM_AI_AVAILABLE_PROVIDERS',
      'OM_AI_AVAILABLE_MODELS_OPENAI',
      'OM_AI_AVAILABLE_MODELS_ANTHROPIC',
    ]

    beforeEach(() => {
      for (const key of ENV_KEYS) {
        savedEnv[key] = process.env[key]
        delete process.env[key]
      }
      getMock.mockImplementation((id: string) => {
        if (id === 'openai') return { id: 'openai', isConfigured: () => true }
        if (id === 'anthropic') return { id: 'anthropic', isConfigured: () => true }
        return null
      })
      listMock.mockReturnValue([
        { id: 'openai', isConfigured: () => true },
        { id: 'anthropic', isConfigured: () => true },
      ])
    })

    afterEach(() => {
      for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = savedEnv[key]
        }
      }
    })

    it('returns 400 provider_not_allowlisted when OM_AI_AVAILABLE_PROVIDERS excludes the requested provider', async () => {
      process.env.OM_AI_AVAILABLE_PROVIDERS = 'anthropic'
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const response = await POST(buildRequestWithOverrides({ provider: 'openai' }) as any)

      expect(response.status).toBe(400)
      const json = await response.json()
      expect(json.code).toBe('provider_not_allowlisted')
      expect(json.error).toContain('OM_AI_AVAILABLE_PROVIDERS')
    })

    it('returns 400 model_not_allowlisted when OM_AI_AVAILABLE_MODELS_OPENAI excludes the requested model', async () => {
      process.env.OM_AI_AVAILABLE_MODELS_OPENAI = 'gpt-4o'
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const response = await POST(
        buildRequestWithOverrides({ provider: 'openai', model: 'gpt-5-mini' }) as any,
      )

      expect(response.status).toBe(400)
      const json = await response.json()
      expect(json.code).toBe('model_not_allowlisted')
      expect(json.error).toContain('OM_AI_AVAILABLE_MODELS_OPENAI')
    })

    it('returns 503 tenant_allowlist_unavailable when the tenant allowlist lookup throws (fail closed)', async () => {
      tenantAllowlistGetSnapshotMock.mockRejectedValueOnce(new Error('db connection refused'))
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const response = await POST(buildRequestWithOverrides({ provider: 'openai' }) as any)

      expect(response.status).toBe(503)
      const json = await response.json()
      expect(json.code).toBe('tenant_allowlist_unavailable')
    })

    it('returns 400 model_not_allowlisted with "env ∩ tenant" wording when the tenant snapshot narrows the env allowlist', async () => {
      process.env.OM_AI_AVAILABLE_PROVIDERS = 'openai'
      process.env.OM_AI_AVAILABLE_MODELS_OPENAI = 'gpt-4o,gpt-5-mini'
      tenantAllowlistGetSnapshotMock.mockResolvedValue({
        allowedProviders: ['openai'],
        allowedModelsByProvider: { openai: ['gpt-4o'] },
      })
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const response = await POST(
        buildRequestWithOverrides({ provider: 'openai', model: 'gpt-5-mini' }) as any,
      )

      expect(response.status).toBe(400)
      const json = await response.json()
      expect(json.code).toBe('model_not_allowlisted')
      expect(json.error).toContain('env ∩ tenant')
    })
  })

  describe('Phase 4 (1782) — loopBudget query-param (TC-AI-AGENT-LOOP-002)', () => {
    function buildRequestWithLoopBudget(loopBudget: string): Request {
      const url = new URL('http://localhost/api/ai/chat')
      url.searchParams.set('agent', 'customers.assistant')
      url.searchParams.set('loopBudget', loopBudget)
      return new Request(url, {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        headers: { 'content-type': 'application/json' },
      })
    }

    it('forwards tight preset budget to runAiAgentText', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      await POST(buildRequestWithLoopBudget('tight') as any)

      expect(runAiAgentTextMock).toHaveBeenCalledTimes(1)
      const callArg = runAiAgentTextMock.mock.calls[0][0] as {
        loop?: {
          maxSteps?: number
          budget?: { maxToolCalls?: number; maxWallClockMs?: number; maxTokens?: number }
        }
      }
      expect(callArg.loop?.maxSteps).toBe(3)
      expect(callArg.loop?.budget).toEqual({
        maxToolCalls: 3,
        maxWallClockMs: 10_000,
        maxTokens: 50_000,
      })
    })

    it('forwards loose preset budget to runAiAgentText', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      await POST(buildRequestWithLoopBudget('loose') as any)

      expect(runAiAgentTextMock).toHaveBeenCalledTimes(1)
      const callArg = runAiAgentTextMock.mock.calls[0][0] as {
        loop?: {
          maxSteps?: number
          budget?: { maxToolCalls?: number; maxWallClockMs?: number; maxTokens?: number }
        }
      }
      expect(callArg.loop?.maxSteps).toBe(20)
      expect(callArg.loop?.budget).toEqual({
        maxToolCalls: 20,
        maxWallClockMs: 120_000,
        maxTokens: 500_000,
      })
    })

    it('sends no loop override when loopBudget=default', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      await POST(buildRequestWithLoopBudget('default') as any)

      expect(runAiAgentTextMock).toHaveBeenCalledTimes(1)
      const callArg = runAiAgentTextMock.mock.calls[0][0] as {
        loop?: unknown
      }
      expect(callArg.loop).toBeUndefined()
    })

    it('returns 400 runtime_override_disabled when loopBudget=tight and allowRuntimeOverride: false', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers', allowRuntimeOverride: false }),
      ])

      const response = await POST(buildRequestWithLoopBudget('tight') as any)

      expect(response.status).toBe(400)
      const json = await response.json()
      expect(json.code).toBe('runtime_override_disabled')
    })

    it('accepts loopBudget=tight when loop.allowRuntimeOverride is true (default)', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const response = await POST(buildRequestWithLoopBudget('tight') as any)

      expect(response.status).toBe(200)
    })
  })

  describe('organization allowlist resolution for org-less callers (#13997)', () => {
    const attachmentIds = ['8e38729a-1e07-4d9e-88ad-93d93fea3904']

    it('passes resolved allowedOrganizationIds to runAiAgentText for an org-less API key', async () => {
      seedAgentRegistryForTests([
        makeAgent({
          id: 'catalog.assistant',
          moduleId: 'catalog',
          acceptedMediaTypes: ['image'],
          requiredFeatures: ['catalog.products.view'],
        }),
      ])
      authMock.mockResolvedValueOnce({
        sub: 'api_key:key-org-b',
        tenantId: 'tenant-1',
        orgId: null,
        isApiKey: true,
        keyId: 'key-org-b',
      })
      loadAclMock.mockResolvedValueOnce({
        features: ['ai_assistant.view', 'catalog.products.view'],
        isSuperAdmin: false,
      })
      resolveToolPrincipalIdsMock.mockResolvedValueOnce({ principalApiKeyId: 'key-org-b' })
      resolveAiToolScopeMock.mockResolvedValueOnce({
        tenantId: 'tenant-1',
        organizationId: null,
        organizationIds: ['org-b'],
        denyAll: false,
        where: { tenantId: 'tenant-1', organizationId: { $in: ['org-b'] } },
      })

      const response = await POST(
        buildRequest({
          agent: 'catalog.assistant',
          body: {
            messages: [{ role: 'user', content: 'Inspect attachment' }],
            attachmentIds,
          },
        }) as any,
      )

      expect(response.status).toBe(200)
      expect(resolveAiToolScopeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-1',
          organizationId: null,
          userId: 'api_key:key-org-b',
          principalApiKeyId: 'key-org-b',
          tool: { requiredFeatures: ['ai_assistant.view', 'catalog.products.view'] },
        }),
      )
      const callArg = runAiAgentTextMock.mock.calls[0][0] as {
        authContext: { allowedOrganizationIds?: string[] | null }
      }
      expect(callArg.authContext.allowedOrganizationIds).toEqual(['org-b'])
    })

    it('passes allowedOrganizationIds: [] when resolveAiToolScope denies an org-less API key', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'catalog.assistant', moduleId: 'catalog', acceptedMediaTypes: ['image'] }),
      ])
      authMock.mockResolvedValueOnce({
        sub: 'api_key:key-empty',
        tenantId: 'tenant-1',
        orgId: null,
        isApiKey: true,
        keyId: 'key-empty',
      })
      resolveToolPrincipalIdsMock.mockResolvedValueOnce({ principalApiKeyId: 'key-empty' })
      resolveAiToolScopeMock.mockResolvedValueOnce({
        tenantId: 'tenant-1',
        organizationId: null,
        organizationIds: [],
        denyAll: true,
        where: { tenantId: 'tenant-1', organizationId: { $in: [] } },
      })

      const response = await POST(
        buildRequest({
          agent: 'catalog.assistant',
          body: { messages: [{ role: 'user', content: 'hi' }], attachmentIds },
        }) as any,
      )

      expect(response.status).toBe(200)
      const callArg = runAiAgentTextMock.mock.calls[0][0] as {
        authContext: { allowedOrganizationIds?: string[] | null }
      }
      expect(callArg.authContext.allowedOrganizationIds).toEqual([])
    })

    it('does not restrict allowedOrganizationIds for a superadmin with orgId: null', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'catalog.assistant', moduleId: 'catalog', acceptedMediaTypes: ['image'] }),
      ])
      authMock.mockResolvedValueOnce({
        sub: 'api_key:key-super',
        tenantId: 'tenant-1',
        orgId: null,
        isApiKey: true,
        keyId: 'key-super',
      })
      loadAclMock.mockResolvedValueOnce({ features: ['*'], isSuperAdmin: true })
      resolveToolPrincipalIdsMock.mockResolvedValueOnce({ principalApiKeyId: 'key-super' })

      const response = await POST(
        buildRequest({
          agent: 'catalog.assistant',
          body: { messages: [{ role: 'user', content: 'hi' }], attachmentIds },
        }) as any,
      )

      expect(response.status).toBe(200)
      expect(resolveAiToolScopeMock).not.toHaveBeenCalled()
      const callArg = runAiAgentTextMock.mock.calls[0][0] as {
        authContext: { allowedOrganizationIds?: string[] | null }
      }
      expect(callArg.authContext.allowedOrganizationIds).toBeUndefined()
    })
  })
})
