import type { AiAgentDefinition } from '../ai-agent-definition'
import { MockLanguageModelV4 } from 'ai/test'
import { simulateReadableStream } from 'ai'

let currentModel: MockLanguageModelV4
let mockProviderId = 'test-provider'
let mockDefaultModel = 'provider-default-model'

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => ({
  llmProviderRegistry: {
    resolveFirstConfigured: () => ({
      id: mockProviderId,
      defaultModel: mockDefaultModel,
      resolveApiKey: () => 'test-api-key',
      createModel: () => currentModel,
      isConfigured: () => true,
    }),
    get: () => null,
  },
}))

import { z } from 'zod'
import { resetAgentRegistryForTests, seedAgentRegistryForTests } from '../agent-registry'
import { toolRegistry } from '../tool-registry'
import { runAiAgentObject, runAiAgentText, type PreparedAiSdkObjectOptions } from '../agent-runtime'

function buildUsage() {
  return {
    inputTokens: { total: 4, noCache: 4, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 2, text: 2, reasoning: undefined },
  }
}

function buildTextModel(): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: 'test-provider',
    modelId: 'provider-default-model',
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: 'Hello' },
          { type: 'text-end', id: 'text-1' },
          { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: buildUsage() },
        ],
      }),
    }),
  })
}

function buildObjectModel(): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: 'test-provider',
    modelId: 'provider-default-model',
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ name: 'Widget' }) }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: buildUsage(),
      warnings: [],
    }),
  })
}

function makeAgent(overrides: Partial<AiAgentDefinition>): AiAgentDefinition {
  return {
    id: 'catalog.assistant',
    moduleId: 'catalog',
    label: 'Assistant',
    description: 'Assistant description',
    systemPrompt: 'System prompt base.',
    allowedTools: [],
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

const baseMessages = [{ role: 'user' as const, id: 'msg-1', parts: [{ type: 'text' as const, text: 'hi' }] }]

const objectOutput = { schemaName: 'Product', schema: z.object({ name: z.string() }) }

const settingKeys = ['temperature', 'topP', 'topK', 'maxOutputTokens', 'seed', 'stopSequences', 'presencePenalty', 'frequencyPenalty'] as const

function pickSettings(options: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  for (const key of settingKeys) {
    if (options[key] !== undefined) picked[key] = options[key]
  }
  if (options.providerOptions !== undefined) picked.providerOptions = options.providerOptions
  return picked
}

async function runChat(agent: AiAgentDefinition, callSettings?: Record<string, unknown>) {
  currentModel = buildTextModel()
  seedAgentRegistryForTests([agent])
  const response = await runAiAgentText({
    agentId: agent.id,
    messages: baseMessages as never,
    authContext: baseAuth,
    ...(callSettings ? { callSettings } : {}),
  })
  await response.text()
  expect(currentModel.doStreamCalls).toHaveLength(1)
  return currentModel.doStreamCalls[0] as unknown as Record<string, unknown>
}

async function runObject(agent: AiAgentDefinition, callSettings?: Record<string, unknown>) {
  currentModel = buildObjectModel()
  seedAgentRegistryForTests([agent])
  const result = await runAiAgentObject({
    agentId: agent.id,
    input: 'extract',
    authContext: baseAuth,
    output: objectOutput,
    ...(callSettings ? { callSettings } : {}),
  })
  expect(result.mode).toBe('generate')
  expect(currentModel.doGenerateCalls).toHaveLength(1)
  return currentModel.doGenerateCalls[0] as unknown as Record<string, unknown>
}

describe('agent runtime call settings forwarding', () => {
  beforeEach(() => {
    mockProviderId = 'test-provider'
    mockDefaultModel = 'provider-default-model'
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  afterAll(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  it('chat: sends no call settings when none are declared', async () => {
    const options = await runChat(makeAgent({}))
    expect(pickSettings(options)).toEqual({})
  })

  it('chat: call settings override model settings per key and reach the provider', async () => {
    const options = await runChat(
      makeAgent({
        modelSettings: {
          temperature: 0.1,
          maxOutputTokens: 256,
          providerOptions: { testProvider: { reasoning: 'low' } },
        },
      }),
      { temperature: 0.7, seed: 42 },
    )
    expect(pickSettings(options)).toEqual({
      temperature: 0.7,
      maxOutputTokens: 256,
      seed: 42,
      providerOptions: { testProvider: { reasoning: 'low' } },
    })
  })

  it('chat: stray non-contract keys in modelSettings never override wrapper-owned SDK fields', async () => {
    const strayPrepareStep = jest.fn(() => ({}))
    const options = await runChat(
      makeAgent({
        modelSettings: {
          temperature: 0.2,
          system: 'INJECTED SYSTEM PROMPT',
          prepareStep: strayPrepareStep,
        } as unknown as AiAgentDefinition['modelSettings'],
      }),
    )
    expect(pickSettings(options)).toEqual({ temperature: 0.2 })
    const serializedPrompt = JSON.stringify(options.prompt)
    expect(serializedPrompt).toContain('System prompt base.')
    expect(serializedPrompt).not.toContain('INJECTED SYSTEM PROMPT')
    expect(strayPrepareStep).not.toHaveBeenCalled()
  })

  it('object: sends no call settings when none are declared', async () => {
    const options = await runObject(makeAgent({ executionMode: 'object' }))
    expect(pickSettings(options)).toEqual({})
  })

  it('object: call settings override model settings per key and reach the provider', async () => {
    const options = await runObject(
      makeAgent({ executionMode: 'object', modelSettings: { temperature: 0.2, topP: 0.5 } }),
      { topP: 0.9, stopSequences: ['END'] },
    )
    expect(pickSettings(options)).toEqual({ temperature: 0.2, topP: 0.9, stopSequences: ['END'] })
  })

  it('object: passes effective call settings to the generateObject callback only when declared', async () => {
    currentModel = buildObjectModel()
    const received: PreparedAiSdkObjectOptions[] = []
    const callback = async (options: PreparedAiSdkObjectOptions) => {
      received.push(options)
      return { object: { name: 'Widget' } } as never
    }
    seedAgentRegistryForTests([makeAgent({ executionMode: 'object', modelSettings: { temperature: 0.3 } })])
    await runAiAgentObject({
      agentId: 'catalog.assistant',
      input: 'extract',
      authContext: baseAuth,
      output: objectOutput,
      callSettings: { maxOutputTokens: 64 },
      generateObject: callback,
    })
    resetAgentRegistryForTests()
    seedAgentRegistryForTests([makeAgent({ executionMode: 'object' })])
    await runAiAgentObject({
      agentId: 'catalog.assistant',
      input: 'extract',
      authContext: baseAuth,
      output: objectOutput,
      generateObject: callback,
    })
    expect(received[0].callSettings).toEqual({ temperature: 0.3, maxOutputTokens: 64 })
    expect('callSettings' in received[1]).toBe(false)
  })

  it('chat: translates reasoningEffort for openai into providerOptions without leaking top-level reasoningEffort', async () => {
    mockProviderId = 'openai'
    mockDefaultModel = 'gpt-5-mini'
    const options = await runChat(makeAgent({ modelSettings: { reasoningEffort: 'high' } }))
    expect(pickSettings(options)).toEqual({
      providerOptions: { openai: { reasoningEffort: 'high' } },
    })
    expect('reasoningEffort' in options).toBe(false)
  })

  it('object: translates reasoningEffort for anthropic budget model and preserves maxOutputTokens', async () => {
    mockProviderId = 'anthropic'
    mockDefaultModel = 'claude-haiku-4-5-20251001'
    const options = await runObject(
      makeAgent({ executionMode: 'object', modelSettings: { maxOutputTokens: 512, reasoningEffort: 'medium' } }),
    )
    expect(pickSettings(options)).toEqual({
      maxOutputTokens: 512,
      providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 4096 } } },
    })
    expect('reasoningEffort' in options).toBe(false)
  })

  it.each(['openai', 'azure'])('chat and object: clamp none for the original GPT-5 model on %s', async (providerId) => {
    mockProviderId = providerId
    mockDefaultModel = 'gpt-5-mini'
    const chatOptions = await runChat(makeAgent({ modelSettings: { reasoningEffort: 'none' } }))
    const objectOptions = await runObject(
      makeAgent({ executionMode: 'object', modelSettings: { reasoningEffort: 'none' } }),
    )
    for (const options of [chatOptions, objectOptions]) {
      expect(pickSettings(options)).toEqual({
        providerOptions: { openai: { reasoningEffort: 'minimal' } },
      })
      expect('reasoningEffort' in options).toBe(false)
    }
  })

  it('chat: translates reasoningEffort for google gemini 3 into thinkingConfig', async () => {
    mockProviderId = 'google'
    mockDefaultModel = 'gemini-3-flash-preview'
    const options = await runChat(makeAgent({}), { reasoningEffort: 'low' })
    expect(pickSettings(options)).toEqual({
      providerOptions: { google: { thinkingConfig: { thinkingLevel: 'low' } } },
    })
  })

  it('object: clamps least-supported Google Gemini reasoningEffort tiers at the provider boundary', async () => {
    mockProviderId = 'google'
    mockDefaultModel = 'gemini-3.1-pro-preview'
    const pro31 = await runObject(
      makeAgent({ executionMode: 'object', modelSettings: { reasoningEffort: 'none' } }),
    )
    expect(pickSettings(pro31)).toEqual({
      providerOptions: { google: { thinkingConfig: { thinkingLevel: 'low' } } },
    })

    mockDefaultModel = 'gemini-2.5-pro'
    const pro25 = await runObject(
      makeAgent({ executionMode: 'object', modelSettings: { reasoningEffort: 'none' } }),
    )
    expect(pickSettings(pro25)).toEqual({
      providerOptions: { google: { thinkingConfig: { thinkingBudget: 128 } } },
    })

    mockDefaultModel = 'gemini-2.0-flash'
    const flash20 = await runObject(
      makeAgent({ executionMode: 'object', modelSettings: { temperature: 0.2, reasoningEffort: 'medium' } }),
    )
    expect(pickSettings(flash20)).toEqual({ temperature: 0.2 })
  })

  it('object: ignores reasoningEffort gracefully for unknown/local providers like ollama', async () => {
    mockProviderId = 'ollama'
    mockDefaultModel = 'llama3.3'
    const options = await runObject(
      makeAgent({ executionMode: 'object', modelSettings: { temperature: 0.1, reasoningEffort: 'high' } }),
    )
    expect(pickSettings(options)).toEqual({ temperature: 0.1 })
    expect('reasoningEffort' in options).toBe(false)
  })
})

describe('agent runtime call settings vs allowRuntimeOverride', () => {
  beforeEach(() => {
    mockProviderId = 'test-provider'
    mockDefaultModel = 'provider-default-model'
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  afterAll(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  it('chat: rejects per-call call settings when allowRuntimeOverride is false', async () => {
    currentModel = buildTextModel()
    seedAgentRegistryForTests([makeAgent({ allowRuntimeOverride: false })])
    await expect(
      runAiAgentText({
        agentId: 'catalog.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        callSettings: { temperature: 1.5 },
      }),
    ).rejects.toMatchObject({ name: 'AgentPolicyError', code: 'runtime_override_disabled' })
    expect(currentModel.doStreamCalls).toHaveLength(0)
  })

  it('object: rejects per-call call settings when allowRuntimeOverride is false', async () => {
    currentModel = buildObjectModel()
    seedAgentRegistryForTests([makeAgent({ executionMode: 'object', allowRuntimeOverride: false })])
    await expect(
      runAiAgentObject({
        agentId: 'catalog.assistant',
        input: 'extract',
        authContext: baseAuth,
        output: objectOutput,
        callSettings: { stopSequences: ['"'] },
      }),
    ).rejects.toMatchObject({ name: 'AgentPolicyError', code: 'runtime_override_disabled' })
    expect(currentModel.doGenerateCalls).toHaveLength(0)
  })

  it('object: honors the deprecated allowRuntimeModelOverride: false alias', async () => {
    currentModel = buildObjectModel()
    seedAgentRegistryForTests([makeAgent({ executionMode: 'object', allowRuntimeModelOverride: false })])
    await expect(
      runAiAgentObject({
        agentId: 'catalog.assistant',
        input: 'extract',
        authContext: baseAuth,
        output: objectOutput,
        callSettings: { temperature: 0 },
      }),
    ).rejects.toMatchObject({ code: 'runtime_override_disabled' })
  })

  it('still applies the agent modelSettings when allowRuntimeOverride is false and no call settings are sent', async () => {
    const options = await runObject(
      makeAgent({ executionMode: 'object', allowRuntimeOverride: false, modelSettings: { temperature: 0.2 } }),
    )
    expect(pickSettings(options)).toEqual({ temperature: 0.2 })
  })

  it('treats an empty call settings object as no override', async () => {
    const options = await runObject(makeAgent({ executionMode: 'object', allowRuntimeOverride: false }), {})
    expect(pickSettings(options)).toEqual({})
  })

  it('accepts per-call call settings when allowRuntimeOverride is true', async () => {
    const options = await runChat(makeAgent({ allowRuntimeOverride: true }), { temperature: 0.4 })
    expect(pickSettings(options)).toEqual({ temperature: 0.4 })
  })
})
