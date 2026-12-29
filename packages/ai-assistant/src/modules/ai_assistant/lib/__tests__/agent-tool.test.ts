import { z } from 'zod'
import type { AiAgentDefinition } from '../ai-agent-definition'
import type { AiAgentRunDispatcher } from '../agent-run-dispatcher'
import type { McpToolContext } from '../types'

const runAiAgentObjectMock = jest.fn()
const mockAgents = new Map<string, Partial<AiAgentDefinition>>()

jest.mock('../agent-runtime', () => ({
  runAiAgentObject: (...args: unknown[]) => runAiAgentObjectMock(...args),
}))

jest.mock('../agent-registry', () => ({
  loadAgentRegistry: async () => undefined,
  getAgent: (id: string) => mockAgents.get(id),
}))

jest.mock('../tool-loader', () => ({
  ensureModuleToolsLoaded: async () => undefined,
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: () => {
      throw new Error('not registered')
    },
  }),
}))

jest.mock('../tool-executor', () => ({
  executeTool: async (name: string, args: unknown, context: unknown) => {
    const { toolRegistry: registry } = await import('../tool-registry')
    const registered = registry.getTool(name)
    if (!registered) return { success: false, error: `Tool "${name}" not found` }
    return { success: true, result: await registered.handler(args as never, context as never) }
  },
}))

import { AgentPolicyError, resolveAiAgentTools } from '../agent-tools'
import { resolveAgentRunMutationPolicyOverride } from '../agent-channel-policy'
import { registerMcpTool, toolRegistry } from '../tool-registry'
import { AiAgentDispatchDeniedError } from '../agent-run-dispatcher'
import { AgentToolError } from '../agent-tool-error'
import {
  AGENT_TOOL_DEFAULT_TIMEOUT_MS,
  defineAgentTool,
  isAgentToolFeatureSuperset,
  toAgentRunChannel,
} from '../agent-tool'

const AGENT_ID = 'catalog.product_reviewer'
const reviewSchema = z.object({ verdict: z.string() })

function seedAgent(overrides: Partial<AiAgentDefinition> = {}): void {
  mockAgents.set(AGENT_ID, {
    id: AGENT_ID,
    moduleId: 'catalog',
    executionMode: 'object',
    allowedTools: [],
    requiredFeatures: ['catalog.products.view'],
    output: { schemaName: 'Review', schema: reviewSchema },
    ...overrides,
  })
}

function buildContext(
  overrides: Partial<McpToolContext> = {},
  dispatcher: AiAgentRunDispatcher | null = null,
): McpToolContext {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    container: {
      resolve: (name: string) => {
        if (name === 'aiAgentRunDispatcher' && dispatcher) return dispatcher
        throw new Error('not registered')
      },
    } as unknown as McpToolContext['container'],
    userFeatures: ['catalog.products.view'],
    isSuperAdmin: false,
    ...overrides,
  }
}

function buildTool(overrides: Partial<Parameters<typeof defineAgentTool>[0]> = {}) {
  return defineAgentTool({
    name: 'catalog.review_product',
    description: 'Review a product',
    agentId: AGENT_ID,
    inputSchema: z.object({ input: z.string() }),
    ...overrides,
  })
}

function buildDispatcher(overrides: Partial<AiAgentRunDispatcher> = {}): AiAgentRunDispatcher & {
  runObject: jest.Mock
} {
  return {
    owns: (agentId: string) => agentId === AGENT_ID,
    isAvailable: async () => true,
    runObject: jest.fn(async () => ({ result: { verdict: 'ok' }, agentRunId: 'ao-run-1' })),
    ...overrides,
  } as AiAgentRunDispatcher & { runObject: jest.Mock }
}

describe('defineAgentTool', () => {
  beforeEach(() => {
    mockAgents.clear()
    runAiAgentObjectMock.mockReset()
    runAiAgentObjectMock.mockResolvedValue({ mode: 'generate', object: { verdict: 'good' }, runId: 'run-1' })
  })

  it('declares a read-only agent tool with the wrapper output schema', () => {
    const tool = buildTool({ outputSchema: reviewSchema })
    expect(tool.isMutation).toBe(false)
    expect(tool.tags).toEqual(['agent'])
    expect(tool.agentRef).toEqual({ agentId: AGENT_ID, engine: 'ai-assistant' })
    const outputSchema = tool.mcp?.outputSchema
    expect(outputSchema?.safeParse({ result: { verdict: 'x' }, agentId: AGENT_ID, runId: null, agentRunId: null }).success).toBe(true)
    expect(outputSchema?.safeParse({ result: { verdict: 1 }, agentId: AGENT_ID, runId: null, agentRunId: null }).success).toBe(false)
  })

  it('leaves requiredFeatures unset for the tool loader to materialize from the agent', () => {
    seedAgent()
    const tool = buildTool()
    expect(tool.requiredFeatures).toBeUndefined()
    expect(Object.getOwnPropertyDescriptor(tool, 'requiredFeatures')).toBeUndefined()
  })

  it('keeps explicit requiredFeatures as a plain value', () => {
    const tool = buildTool({ requiredFeatures: ['catalog.products.view', 'catalog.products.manage'] })
    expect(tool.requiredFeatures).toEqual(['catalog.products.view', 'catalog.products.manage'])
  })

  it('runs the ai-assistant engine with the channel, mutation mode and correlation id', async () => {
    seedAgent()
    const tool = buildTool()
    const result = await tool.handler(
      { input: 'Review product 42' },
      buildContext({ channel: 'mcp', mutationMode: 'direct', correlationId: 'corr-1', apiKeyId: 'key-1' }),
    )

    expect(result).toEqual({ result: { verdict: 'good' }, agentId: AGENT_ID, runId: 'run-1', agentRunId: null })
    expect(runAiAgentObjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: AGENT_ID,
        input: 'Review product 42',
        enableTools: true,
        sessionId: 'corr-1',
        channel: 'mcp',
        mutationMode: 'direct',
        apiKeyId: 'key-1',
        correlationId: 'corr-1',
        trace: { channel: 'mcp', correlationId: 'corr-1' },
        authContext: expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' }),
      }),
    )
  })

  it('passes the key principal of the calling context to the nested agent run', async () => {
    seedAgent()
    await buildTool().handler(
      { input: 'Review product 42' },
      buildContext({ principalApiKeyId: 'key-1', apiKeyUserId: 'user-9' }),
    )

    expect(runAiAgentObjectMock.mock.calls[0][0].authContext).toMatchObject({
      userId: 'user-1',
      principalApiKeyId: 'key-1',
      apiKeyUserId: 'user-9',
    })
  })

  it('passes no key principal to the nested agent run for a caller without one', async () => {
    seedAgent()
    await buildTool().handler({ input: 'Review product 42' }, buildContext({ apiKeyUserId: 'user-9' }))

    const authContext = runAiAgentObjectMock.mock.calls[0][0].authContext
    expect(authContext).not.toHaveProperty('principalApiKeyId')
    expect(authContext).not.toHaveProperty('apiKeyUserId')
  })

  it('maps the in-process agent channel to the chat run channel and uses toPrompt', async () => {
    seedAgent()
    const tool = defineAgentTool({
      name: 'catalog.review_product',
      description: 'Review a product',
      agentId: AGENT_ID,
      inputSchema: z.object({ input: z.string() }),
      toPrompt: (input) => `Prompt: ${input.input}`,
    })
    await tool.handler({ input: 'x' }, buildContext())
    const call = runAiAgentObjectMock.mock.calls[0][0]
    expect(call.input).toBe('Prompt: x')
    expect(call.channel).toBe('agent')
    expect(call.trace.channel).toBe('chat')
    expect(typeof call.correlationId).toBe('string')
    expect(call.sessionId).toBe(call.correlationId)
  })

  it('maps a policy denial to AGENT_POLICY_DENIED with the deny code', async () => {
    seedAgent()
    const tool = buildTool()
    const error = await tool.handler({ input: 'x' }, buildContext({ userFeatures: [] })).catch((caught) => caught)
    expect(error).toBeInstanceOf(AgentToolError)
    expect(error).toMatchObject({ code: 'AGENT_POLICY_DENIED', denyCode: 'agent_features_denied' })
    expect(error.message).not.toContain('catalog.products.view')
    expect(runAiAgentObjectMock).not.toHaveBeenCalled()
  })

  it('refuses to start a nested agent run on the external-runtime channel', async () => {
    seedAgent()
    const error = await buildTool()
      .handler({ input: 'x' }, buildContext({ channel: 'external-runtime' }))
      .catch((caught) => caught)
    expect(error).toMatchObject({ code: 'AGENT_POLICY_DENIED', denyCode: 'execution_mode_not_supported' })
    expect(runAiAgentObjectMock).not.toHaveBeenCalled()
  })

  it('maps a runtime AgentPolicyError to AGENT_POLICY_DENIED', async () => {
    seedAgent()
    runAiAgentObjectMock.mockRejectedValue(new AgentPolicyError('execution_mode_not_supported', 'nope'))
    const error = await buildTool().handler({ input: 'x' }, buildContext()).catch((caught) => caught)
    expect(error).toMatchObject({ code: 'AGENT_POLICY_DENIED', denyCode: 'execution_mode_not_supported' })
  })

  it('rejects an object that does not match the agent output schema', async () => {
    seedAgent()
    runAiAgentObjectMock.mockResolvedValue({ mode: 'generate', object: { verdict: 7 }, runId: 'run-1' })
    await expect(buildTool().handler({ input: 'x' }, buildContext())).rejects.toThrow(/does not match its output schema/)
  })

  it('rejects an object that does not match the tool output schema', async () => {
    seedAgent()
    const tool = buildTool({ outputSchema: z.object({ verdict: z.literal('excellent') }) })
    await expect(tool.handler({ input: 'x' }, buildContext())).rejects.toThrow(/does not match its output schema/)
  })

  it('returns AGENT_DISPATCHER_UNAVAILABLE for an unknown agent with no dispatcher', async () => {
    const error = await buildTool().handler({ input: 'x' }, buildContext()).catch((caught) => caught)
    expect(error).toMatchObject({ code: 'AGENT_DISPATCHER_UNAVAILABLE' })
    expect(runAiAgentObjectMock).not.toHaveBeenCalled()
  })

  it('fails when explicit requiredFeatures are narrower than the agent features', async () => {
    seedAgent({ requiredFeatures: ['catalog.products.view', 'catalog.products.manage'] })
    const tool = buildTool({ requiredFeatures: ['catalog.products.view'] })
    await expect(tool.handler({ input: 'x' }, buildContext())).rejects.toThrow(/requiredFeatures must cover/)
    expect(runAiAgentObjectMock).not.toHaveBeenCalled()
  })

  it('validates the feature superset with wildcard grants', () => {
    expect(isAgentToolFeatureSuperset(['catalog.*'], ['catalog.products.view'])).toBe(true)
    expect(isAgentToolFeatureSuperset(['catalog.products.view'], ['catalog.products.manage'])).toBe(false)
    expect(isAgentToolFeatureSuperset([], undefined)).toBe(true)
  })

  it('routes an owned agent id through the dispatcher', async () => {
    const dispatcher = buildDispatcher()
    const tool = buildTool()
    const result = await tool.handler(
      { input: 'x' },
      buildContext({ channel: 'tools-api', correlationId: 'corr-9', apiKeyId: 'key-9' }, dispatcher),
    )

    expect(result).toEqual({ result: { verdict: 'ok' }, agentId: AGENT_ID, runId: null, agentRunId: 'ao-run-1' })
    expect(runAiAgentObjectMock).not.toHaveBeenCalled()
    const dispatchInput = dispatcher.runObject.mock.calls[0][0]
    expect(dispatchInput).toMatchObject({
      agentId: AGENT_ID,
      input: { input: 'x' },
      via: 'tool',
      channel: 'tools-api',
      correlationId: 'corr-9',
      timeoutMs: AGENT_TOOL_DEFAULT_TIMEOUT_MS,
      caller: {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        apiKeyId: 'key-9',
        features: ['catalog.products.view'],
        isSuperAdmin: false,
      },
    })
    expect(dispatchInput.signal).toBeInstanceOf(AbortSignal)
  })

  it('returns AGENT_DISPATCHER_UNAVAILABLE when the owning dispatcher is unavailable', async () => {
    const dispatcher = buildDispatcher({ isAvailable: async () => false })
    const error = await buildTool().handler({ input: 'x' }, buildContext({}, dispatcher)).catch((caught) => caught)
    expect(error).toMatchObject({ code: 'AGENT_DISPATCHER_UNAVAILABLE' })
    expect(dispatcher.runObject).not.toHaveBeenCalled()
  })

  it('maps a typed dispatcher denial to AGENT_POLICY_DENIED', async () => {
    const dispatcher = buildDispatcher()
    dispatcher.runObject.mockRejectedValue(new AiAgentDispatchDeniedError('agent_invoke_denied', AGENT_ID))
    const error = await buildTool().handler({ input: 'x' }, buildContext({}, dispatcher)).catch((caught) => caught)
    expect(error).toMatchObject({ code: 'AGENT_POLICY_DENIED', denyCode: 'agent_invoke_denied' })
  })

  it('maps a dispatched agent_attachment_error to AGENT_POLICY_DENIED', async () => {
    const dispatcher = buildDispatcher()
    dispatcher.runObject.mockRejectedValue(
      new AiAgentDispatchDeniedError('agent_attachment_error', AGENT_ID, '[internal] bad file', {
        httpStatus: 422,
        detailCode: 'agent_attachment_not_accepted',
      }),
    )
    const error = await buildTool().handler({ input: 'x' }, buildContext({}, dispatcher)).catch((caught) => caught)
    expect(error).toMatchObject({ code: 'AGENT_POLICY_DENIED', denyCode: 'agent_attachment_error' })
  })

  it('uses the ai-assistant engine when the dispatcher does not own the agent', async () => {
    seedAgent()
    const dispatcher = buildDispatcher({ owns: () => false })
    const result = await buildTool().handler({ input: 'x' }, buildContext({}, dispatcher))
    expect(result.runId).toBe('run-1')
    expect(dispatcher.runObject).not.toHaveBeenCalled()
  })

  it('dispatches an agent missing from the ai-assistant registry when the cold dispatcher reports it available', async () => {
    const dispatcher = buildDispatcher({ owns: () => false })
    const result = await buildTool().handler({ input: 'x' }, buildContext({}, dispatcher))
    expect(result).toEqual({ result: { verdict: 'ok' }, agentId: AGENT_ID, runId: null, agentRunId: 'ao-run-1' })
    expect(runAiAgentObjectMock).not.toHaveBeenCalled()
  })

  it('returns AGENT_DISPATCHER_UNAVAILABLE for an agent neither registry knows', async () => {
    const dispatcher = buildDispatcher({ owns: () => false, isAvailable: async () => false })
    const error = await buildTool().handler({ input: 'x' }, buildContext({}, dispatcher)).catch((caught) => caught)
    expect(error).toMatchObject({ code: 'AGENT_DISPATCHER_UNAVAILABLE' })
    expect(dispatcher.runObject).not.toHaveBeenCalled()
  })

  it('times out a dispatcher run and aborts its signal', async () => {
    let capturedSignal: AbortSignal | undefined
    const dispatcher = buildDispatcher()
    dispatcher.runObject.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      capturedSignal = signal
      return new Promise(() => undefined)
    })
    const tool = buildTool({ timeoutMs: 5 })
    await expect(tool.handler({ input: 'x' }, buildContext({}, dispatcher))).rejects.toThrow(/timed out/)
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('aborts a dispatcher run when the caller signal aborts', async () => {
    let capturedSignal: AbortSignal | undefined
    const dispatcher = buildDispatcher()
    dispatcher.runObject.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      capturedSignal = signal
      return new Promise(() => undefined)
    })
    const caller = new AbortController()
    const pending = buildTool().handler({ input: 'x' }, buildContext({ abortSignal: caller.signal }, dispatcher))
    await new Promise((resolve) => setImmediate(resolve))
    expect(capturedSignal?.aborted).toBe(false)
    caller.abort()
    await expect(pending).rejects.toThrow(/cancelled by the caller/)
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('does not start a dispatcher run when the caller signal is already aborted', async () => {
    const dispatcher = buildDispatcher()
    const caller = new AbortController()
    caller.abort()
    await expect(
      buildTool().handler({ input: 'x' }, buildContext({ abortSignal: caller.signal }, dispatcher)),
    ).rejects.toThrow(/cancelled by the caller/)
    expect(dispatcher.runObject).not.toHaveBeenCalled()
  })

  it('aborts a local run when the caller signal aborts', async () => {
    seedAgent()
    let capturedSignal: AbortSignal | undefined
    runAiAgentObjectMock.mockImplementation(({ abortSignal }: { abortSignal: AbortSignal }) => {
      capturedSignal = abortSignal
      return new Promise(() => undefined)
    })
    const caller = new AbortController()
    const pending = buildTool().handler({ input: 'x' }, buildContext({ abortSignal: caller.signal }))
    await new Promise((resolve) => setImmediate(resolve))
    caller.abort()
    await expect(pending).rejects.toThrow(/cancelled by the caller/)
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('returns pendingActionIds when the local run queued writes and advertises them as optional', async () => {
    seedAgent()
    runAiAgentObjectMock.mockResolvedValue({
      mode: 'generate',
      object: { verdict: 'good' },
      runId: 'run-1',
      pendingActionIds: ['pa-1', 'pa-2'],
    })
    const tool = buildTool()
    const result = await tool.handler({ input: 'x' }, buildContext({ channel: 'mcp', mutationMode: 'approval' }))
    expect(result).toEqual({
      result: { verdict: 'good' },
      agentId: AGENT_ID,
      runId: 'run-1',
      agentRunId: null,
      pendingActionIds: ['pa-1', 'pa-2'],
    })
    const outputSchema = tool.mcp?.outputSchema
    expect(outputSchema?.safeParse(result).success).toBe(true)
    expect(outputSchema?.safeParse({ result: {}, agentId: AGENT_ID, runId: null, agentRunId: null }).success).toBe(true)
  })

  it('omits pendingActionIds when the local run queued nothing', async () => {
    seedAgent()
    runAiAgentObjectMock.mockResolvedValue({ mode: 'generate', object: { verdict: 'good' }, runId: 'run-1', pendingActionIds: [] })
    const result = await buildTool().handler({ input: 'x' }, buildContext())
    expect(result).not.toHaveProperty('pendingActionIds')
  })

  it('passes the timeout signal to the local run and aborts it on timeout', async () => {
    seedAgent()
    let capturedSignal: AbortSignal | undefined
    runAiAgentObjectMock.mockImplementation(({ abortSignal }: { abortSignal: AbortSignal }) => {
      capturedSignal = abortSignal
      return new Promise(() => undefined)
    })
    const tool = buildTool({ timeoutMs: 5 })
    await expect(tool.handler({ input: 'x' }, buildContext())).rejects.toThrow(/timed out/)
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('times out a stream-mode local run whose object never settles', async () => {
    seedAgent()
    let capturedSignal: AbortSignal | undefined
    runAiAgentObjectMock.mockImplementation(async ({ abortSignal }: { abortSignal: AbortSignal }) => {
      capturedSignal = abortSignal
      return { mode: 'stream', object: new Promise(() => undefined), runId: 'run-1' }
    })
    const tool = buildTool({ timeoutMs: 5 })
    await expect(tool.handler({ input: 'x' }, buildContext())).rejects.toThrow(/timed out/)
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('sends the API key owner as the dispatcher caller userId', async () => {
    const dispatcher = buildDispatcher()
    await buildTool().handler(
      { input: 'x' },
      buildContext(
        { userId: 'api_key:key-9', apiKeyId: 'key-9', requesterUserId: 'owner-1', channel: 'tools-api' },
        dispatcher,
      ),
    )
    expect(dispatcher.runObject.mock.calls[0][0].caller).toMatchObject({ userId: 'owner-1', apiKeyId: 'key-9' })
  })

  it('keeps the session user as the dispatcher caller userId without an API key', async () => {
    const dispatcher = buildDispatcher()
    await buildTool().handler({ input: 'x' }, buildContext({ requesterUserId: 'someone-else' }, dispatcher))
    expect(dispatcher.runObject.mock.calls[0][0].caller).toMatchObject({ userId: 'user-1', apiKeyId: null })
  })

  it('runs the agent policy check before dispatching a locally known agent', async () => {
    seedAgent()
    const dispatcher = buildDispatcher()
    const error = await buildTool()
      .handler({ input: 'x' }, buildContext({ userFeatures: [] }, dispatcher))
      .catch((caught) => caught)
    expect(error).toMatchObject({ code: 'AGENT_POLICY_DENIED', denyCode: 'agent_features_denied' })
    expect(dispatcher.runObject).not.toHaveBeenCalled()
  })

  it('checks explicit requiredFeatures against a locally known agent before dispatching', async () => {
    seedAgent({ requiredFeatures: ['catalog.products.view', 'catalog.products.manage'] })
    const dispatcher = buildDispatcher()
    const tool = buildTool({ requiredFeatures: ['catalog.products.view'] })
    await expect(
      tool.handler({ input: 'x' }, buildContext({ userFeatures: ['catalog.*'] }, dispatcher)),
    ).rejects.toThrow(/requiredFeatures must cover/)
    expect(dispatcher.runObject).not.toHaveBeenCalled()
  })

  it('runs a nested agent read-only when the outer agent was called over mcp with mutations denied', async () => {
    seedAgent({ mutationPolicy: 'confirm-required', readOnly: false })
    mockAgents.set('catalog.outer', {
      id: 'catalog.outer',
      moduleId: 'catalog',
      label: 'Outer',
      description: 'Outer agent',
      systemPrompt: 'Outer',
      allowedTools: ['catalog.review_product'],
      requiredFeatures: ['catalog.products.view'],
    })
    toolRegistry.clear()
    registerMcpTool(buildTool({ requiredFeatures: ['catalog.products.view'] }), { moduleId: 'catalog' })
    try {
      const outer = await resolveAiAgentTools({
        agentId: 'catalog.outer',
        authContext: {
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          userId: 'user-1',
          features: ['catalog.products.view'],
          isSuperAdmin: false,
        },
        channel: 'mcp',
        mutationMode: 'deny',
        apiKeyId: 'key-1',
        correlationId: 'corr-outer',
      })
      const nested = outer.tools.catalog__review_product as {
        execute: (args: unknown, options?: unknown) => Promise<unknown>
      }
      await nested.execute({ input: 'Review product 42' }, { toolCallId: 'call-1', messages: [] })

      expect(runAiAgentObjectMock).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: AGENT_ID, channel: 'mcp', mutationMode: 'deny', apiKeyId: 'key-1' }),
      )
      const innerRun = runAiAgentObjectMock.mock.calls[0][0] as {
        channel: 'mcp'
        mutationMode: 'deny'
        container: unknown
      }
      expect(
        resolveAgentRunMutationPolicyOverride({
          channel: innerRun.channel,
          mutationMode: innerRun.mutationMode,
          declaredPolicy: 'confirm-required',
          tenantOverride: null,
          canQueueMutations: typeof innerRun.container !== 'undefined',
        }),
      ).toBe('read-only')
    } finally {
      toolRegistry.clear()
    }
  })

  it('maps tool channels to agent run channels', () => {
    expect(toAgentRunChannel('mcp')).toBe('mcp')
    expect(toAgentRunChannel('tools-api')).toBe('tools-api')
    expect(toAgentRunChannel('agent')).toBe('chat')
    expect(toAgentRunChannel(undefined)).toBe('chat')
  })
})
