const generateObjectMock = jest.fn()
const streamObjectMock = jest.fn()
const generateTextMock = jest.fn()
const convertToModelMessagesMock = jest.fn((messages: unknown) => messages)
const recordAgentRunMock = jest.fn()

jest.mock('ai', () => {
  const actual = jest.requireActual('ai')
  return {
    ...actual,
    generateObject: (...args: unknown[]) => generateObjectMock(...args),
    streamObject: (...args: unknown[]) => streamObjectMock(...args),
    generateText: (...args: unknown[]) => generateTextMock(...args),
    convertToModelMessages: (messages: unknown) => convertToModelMessagesMock(messages),
  }
})

jest.mock('../agent-run-recorder', () => {
  const actual = jest.requireActual('../agent-run-recorder')
  return {
    ...actual,
    recordAgentRun: (...args: unknown[]) => recordAgentRunMock(...args),
  }
})

jest.mock('../report-ai-assistant-error', () => ({ reportAiAssistantError: jest.fn() }))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => {
  const makeProvider = (id: string) => ({
    id,
    defaultModel: `${id}-default-model`,
    isConfigured: () => true,
    resolveApiKey: () => `${id}-api-key`,
    createModel: (options: { modelId: string }) => ({ providerId: id, modelId: options.modelId }),
  })
  const providers = [makeProvider('default-provider'), makeProvider('allowed-provider')]
  return {
    llmProviderRegistry: {
      register: () => undefined,
      resolveFirstConfigured: () => providers[0],
      get: (id: string) => providers.find((provider) => provider.id === id) ?? null,
      list: () => providers,
    },
  }
})

import { asValue, createContainer, InjectionMode, type AwilixContainer } from 'awilix'
import { z } from 'zod'
import {
  resolveOptionalAgentObjectRunner,
  type AgentObjectRunner,
  type AgentObjectRunnerInput,
} from '@open-mercato/shared/lib/ai/agent-object-runner'
import type { AiAgentDefinition } from '../ai-agent-definition'
import type { AiToolDefinition } from '../types'
import { AiTenantModelAllowlist } from '../../data/entities'
import { register } from '../../di'
import { resetAgentRegistryForTests, seedAgentRegistryForTests } from '../agent-registry'
import { flushPendingAgentRunSettles } from '../agent-run-capture'
import { runAiAgentObject } from '../agent-runtime'
import { registerMcpTool, toolRegistry } from '../tool-registry'

const reportAiAssistantErrorMock = jest.requireMock('../report-ai-assistant-error')
  .reportAiAssistantError as jest.Mock

const AGENT_ID = 'customers.email_thread_summarizer'
const outputSchema = z.object({ summary: z.string() })
type Output = z.infer<typeof outputSchema>

const authContext = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userId: 'user-1',
  features: ['customers.email.summarize'],
  isSuperAdmin: false,
}

type AllowlistRow = { allowedProviders: string[] | null; allowedModelsByProvider: Record<string, string[]> }

function makeAgent(overrides: Partial<AiAgentDefinition> = {}): AiAgentDefinition {
  return {
    id: AGENT_ID,
    moduleId: 'customers',
    label: 'Email thread summarizer',
    description: 'Summarizes one email thread.',
    systemPrompt: 'Summarize the thread.',
    allowedTools: [],
    executionMode: 'object',
    readOnly: true,
    mutationPolicy: 'read-only',
    requiredFeatures: ['customers.email.summarize'],
    output: { schemaName: 'DeclaredSchema', schema: outputSchema, mode: 'generate' },
    ...overrides,
  }
}

function makeReadTool(name: string): AiToolDefinition {
  return {
    name,
    description: `${name} description`,
    inputSchema: z.object({ id: z.string() }),
    handler: async () => ({ ok: true }),
  }
}

function usedModel(): { providerId: string; modelId: string } {
  const callArgs = generateObjectMock.mock.calls[0][0] as { model: { providerId: string; modelId: string } }
  return callArgs.model
}

describe('agent object runner adapter on the real runtime', () => {
  let containers: AwilixContainer[] = []

  beforeEach(() => {
    jest.clearAllMocks()
    recordAgentRunMock.mockResolvedValue(true)
    resetAgentRegistryForTests()
    toolRegistry.clear()
    generateObjectMock.mockResolvedValue({
      object: { summary: 'ok' },
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 2 },
    })
  })

  afterEach(async () => {
    await Promise.all(containers.map((container) => container.dispose()))
    containers = []
  })

  afterAll(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  function openRequestScope(allowlistRow: AllowlistRow | null): AwilixContainer {
    const root = createContainer({ injectionMode: InjectionMode.CLASSIC })
    register(root)
    const em = {
      findOne: jest.fn(async (entity: unknown) => (entity === AiTenantModelAllowlist && allowlistRow ? { ...allowlistRow, updatedAt: new Date() } : null)),
      find: jest.fn(async () => []),
    }
    const scope = root.createScope().register({ em: asValue(em) })
    containers = [scope, root]
    return scope
  }

  function resolveRunner(scope: AwilixContainer): AgentObjectRunner {
    const runner = resolveOptionalAgentObjectRunner(scope)
    if (!runner) throw new Error('[internal] agent object runner is not registered')
    return runner
  }

  function buildInput(container: AwilixContainer): AgentObjectRunnerInput<Output> {
    return {
      agentId: AGENT_ID,
      input: 'Subject: renewal',
      schemaName: 'CustomersEmailThreadSummary',
      outputSchema,
      container,
      authContext,
    }
  }

  it('uses the default provider when the tenant has no allowlist', async () => {
    seedAgentRegistryForTests([makeAgent()])
    const scope = openRequestScope(null)

    await resolveRunner(scope).runObject(buildInput(scope))

    expect(usedModel()).toEqual({ providerId: 'default-provider', modelId: 'default-provider-default-model' })
  })

  it('honours a tenant allowlist that excludes the default provider', async () => {
    seedAgentRegistryForTests([makeAgent()])
    const scope = openRequestScope({ allowedProviders: ['allowed-provider'], allowedModelsByProvider: {} })

    const result = await resolveRunner(scope).runObject(buildInput(scope))

    expect(result).toEqual({ object: { summary: 'ok' } })
    expect(generateObjectMock).toHaveBeenCalledTimes(1)
    expect(usedModel()).toEqual({ providerId: 'allowed-provider', modelId: 'allowed-provider-default-model' })
  })

  it('honours a tenant allowlist that restricts the models of the provider', async () => {
    seedAgentRegistryForTests([makeAgent()])
    const scope = openRequestScope({
      allowedProviders: ['default-provider'],
      allowedModelsByProvider: { 'default-provider': ['tenant-approved-model'] },
    })

    await resolveRunner(scope).runObject(buildInput(scope))

    expect(usedModel()).toEqual({ providerId: 'default-provider', modelId: 'tenant-approved-model' })
  })

  it('never persists a run trace, while the same run without the adapter does', async () => {
    seedAgentRegistryForTests([makeAgent()])
    const scope = openRequestScope(null)

    await resolveRunner(scope).runObject(buildInput(scope))
    await flushPendingAgentRunSettles()
    expect(recordAgentRunMock).not.toHaveBeenCalled()

    await runAiAgentObject({ agentId: AGENT_ID, input: 'Subject: renewal', authContext, container: scope })
    await flushPendingAgentRunSettles()
    expect(recordAgentRunMock).toHaveBeenCalledTimes(1)
  })

  it('passes the port schema and keeps generate mode when the agent declares stream mode', async () => {
    seedAgentRegistryForTests([
      makeAgent({ output: { schemaName: 'DeclaredSchema', schema: z.object({ other: z.number() }), mode: 'stream' } }),
    ])
    const scope = openRequestScope(null)

    const result = await resolveRunner(scope).runObject(buildInput(scope))

    expect(result).toEqual({ object: { summary: 'ok' } })
    expect(streamObjectMock).not.toHaveBeenCalled()
    const callArgs = generateObjectMock.mock.calls[0][0] as { schemaName: string; schema: unknown }
    expect(callArgs.schemaName).toBe('CustomersEmailThreadSummary')
    expect(callArgs.schema).toBe(outputSchema)
  })

  it('stays on the toolless generateObject path when the agent resolves tools', async () => {
    registerMcpTool(makeReadTool('customers.read_deal'), { moduleId: 'customers' })
    seedAgentRegistryForTests([makeAgent({ allowedTools: ['customers.read_deal'] })])
    const scope = openRequestScope(null)

    await resolveRunner(scope).runObject(buildInput(scope))

    expect(generateTextMock).not.toHaveBeenCalled()
    expect(generateObjectMock).toHaveBeenCalledTimes(1)
    expect(generateObjectMock.mock.calls[0][0]).not.toHaveProperty('tools')
  })

  it('aborts the model call when the caller signal aborts', async () => {
    seedAgentRegistryForTests([makeAgent()])
    const scope = openRequestScope(null)
    const abortController = new AbortController()

    await resolveRunner(scope).runObject({ ...buildInput(scope), abortSignal: abortController.signal })

    const modelSignal = (generateObjectMock.mock.calls[0][0] as { abortSignal: AbortSignal }).abortSignal
    expect(modelSignal.aborted).toBe(false)
    abortController.abort()
    expect(modelSignal.aborted).toBe(true)
  })

  it('rethrows the same model error and neither records nor reports it', async () => {
    seedAgentRegistryForTests([makeAgent()])
    const scope = openRequestScope(null)
    const failure = Object.assign(new Error('provider rejected: Subject: renewal'), {
      requestBodyValues: { prompt: 'Subject: renewal' },
    })
    generateObjectMock.mockRejectedValue(failure)
    const runner = resolveRunner(scope)
    const stdoutWrite = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const stderrWrite = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    let logged = ''
    try {
      await expect(runner.runObject(buildInput(scope))).rejects.toBe(failure)
      await flushPendingAgentRunSettles()
      logged = [...stdoutWrite.mock.calls, ...stderrWrite.mock.calls].map(([chunk]) => String(chunk)).join('')
    } finally {
      stdoutWrite.mockRestore()
      stderrWrite.mockRestore()
    }

    expect(logged).not.toContain('provider rejected')
    expect(logged).not.toContain('Subject: renewal')
    expect(recordAgentRunMock).not.toHaveBeenCalled()
    expect(reportAiAssistantErrorMock).not.toHaveBeenCalled()
  })

  it('rethrows the runtime policy error for a caller without the agent feature', async () => {
    seedAgentRegistryForTests([makeAgent()])
    const scope = openRequestScope(null)

    await expect(
      resolveRunner(scope).runObject({ ...buildInput(scope), authContext: { ...authContext, features: [] } }),
    ).rejects.toMatchObject({ name: 'AgentPolicyError', code: 'agent_features_denied' })
    expect(generateObjectMock).not.toHaveBeenCalled()
  })
})
