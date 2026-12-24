/** @jest-environment node */

/**
 * Regression suite for the Step 5.1 factory-delegation shim in
 * `packages/inbox-ops/src/modules/inbox_ops/lib/llmProvider.ts`.
 *
 * Asserts that:
 *   1. The public export surface (`resolveExtractionProviderId`,
 *      `createStructuredModel`, `withTimeout`,
 *      `runExtractionWithConfiguredProvider`) is unchanged.
 *   2. `runExtractionWithConfiguredProvider` delegates to
 *      `createModelFactory` for model resolution (via the in-module
 *      `__inboxOpsLlmProviderInternal` seam) and calls
 *      `factory.resolveModel({ moduleId: 'inbox_ops', callerOverride })`.
 *   3. Existing consumers importing from the shim continue to receive the
 *      same model instance the factory produces.
 */

import { generateObject } from 'ai'
import { z } from 'zod'
import { AiModelFactoryError } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory'
import { llmProviderRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/llm-registry'
import * as llmProvider from '../lib/llmProvider'
import { extractionOutputSchema } from '../data/validators'

jest.mock('ai', () => ({
  generateObject: jest.fn(),
}))

type ExtractionObject = ReturnType<typeof extractionOutputSchema.parse>

const FAKE_EXTRACTION_OBJECT = {
  emailClassification: 'inquiry',
  confidenceScore: 0.9,
  language: 'en',
  participants: [],
  extractedItems: [],
  proposedActions: [],
  discrepancies: [],
  summary: 'fake',
} as unknown as ExtractionObject

describe('inbox_ops llmProvider shim', () => {
  const originalFactory = llmProvider.__inboxOpsLlmProviderInternal.createModelFactory
  const originalContainer = llmProvider.__inboxOpsLlmProviderInternal.createContainer

  beforeEach(() => {
    jest.clearAllMocks()
    ;(generateObject as jest.Mock).mockResolvedValue({
      object: FAKE_EXTRACTION_OBJECT,
      usage: { totalTokens: 123 },
    })
  })

  afterEach(() => {
    llmProvider.__inboxOpsLlmProviderInternal.createModelFactory = originalFactory
    llmProvider.__inboxOpsLlmProviderInternal.createContainer = originalContainer
  })

  it('preserves the pre-Step-5.1 public API shape', () => {
    expect(typeof llmProvider.resolveExtractionProviderId).toBe('function')
    expect(typeof llmProvider.createStructuredModel).toBe('function')
    expect(typeof llmProvider.withTimeout).toBe('function')
    expect(typeof llmProvider.runExtractionWithConfiguredProvider).toBe('function')
  })

  it('delegates runExtractionWithConfiguredProvider to createModelFactory', async () => {
    const fakeModel = { __kind: 'fake-model-from-factory' }
    const resolveModel = jest.fn(() => ({
      model: fakeModel,
      modelId: 'claude-haiku-fake',
      providerId: 'anthropic',
      source: 'module_env' as const,
    }))
    const createModelFactoryMock = jest.fn(() => ({ resolveModel }))
    const fakeContainer = { __fake: true }
    const createContainerMock = jest.fn(() => fakeContainer)

    llmProvider.__inboxOpsLlmProviderInternal.createModelFactory =
      createModelFactoryMock as unknown as typeof originalFactory
    llmProvider.__inboxOpsLlmProviderInternal.createContainer =
      createContainerMock as unknown as typeof originalContainer

    const result = await llmProvider.runExtractionWithConfiguredProvider({
      systemPrompt: 'system prompt',
      userPrompt: 'user prompt',
      modelOverride: 'caller-pinned',
      timeoutMs: 1000,
    })

    expect(createContainerMock).toHaveBeenCalledTimes(1)
    expect(createModelFactoryMock).toHaveBeenCalledTimes(1)
    expect(createModelFactoryMock).toHaveBeenCalledWith(fakeContainer)
    expect(resolveModel).toHaveBeenCalledWith({
      moduleId: 'inbox_ops',
      callerOverride: 'caller-pinned',
    })
    expect(generateObject).toHaveBeenCalledTimes(1)
    const generateCall = (generateObject as jest.Mock).mock.calls[0][0]
    expect(generateCall.model).toBe(fakeModel)
    expect(generateCall.schema).toBe(extractionOutputSchema)
    expect(generateCall.system).toBe('system prompt')
    expect(generateCall.prompt).toBe('user prompt')
    expect(result.object).toBe(FAKE_EXTRACTION_OBJECT)
    expect(result.totalTokens).toBe(123)
    expect(result.modelWithProvider).toBe('anthropic/claude-haiku-fake')
  })

  it('opts extraction out of OpenAI strict structured outputs (#6287)', async () => {
    const resolveModel = jest.fn(() => ({
      model: { __kind: 'openai-model' },
      modelId: 'gpt-5-mini',
      providerId: 'openai',
      source: 'env_default' as const,
    }))
    llmProvider.__inboxOpsLlmProviderInternal.createModelFactory = (() => ({
      resolveModel,
    })) as unknown as typeof originalFactory
    llmProvider.__inboxOpsLlmProviderInternal.createContainer =
      (() => ({})) as unknown as typeof originalContainer

    await llmProvider.runExtractionWithConfiguredProvider({
      systemPrompt: 's',
      userPrompt: 'u',
      timeoutMs: 1000,
    })

    const generateCall = (generateObject as jest.Mock).mock.calls[0][0]
    expect(generateCall.providerOptions).toEqual({ openai: { strictJsonSchema: false } })
  })

  it('forwards the same model instance the factory produces', async () => {
    const uniqueModel = { __kind: 'identity-marker', nonce: Math.random() }
    const resolveModel = jest.fn(() => ({
      model: uniqueModel,
      modelId: 'identity-model',
      providerId: 'anthropic',
      source: 'agent_default' as const,
    }))
    llmProvider.__inboxOpsLlmProviderInternal.createModelFactory = (() => ({
      resolveModel,
    })) as unknown as typeof originalFactory
    llmProvider.__inboxOpsLlmProviderInternal.createContainer =
      (() => ({})) as unknown as typeof originalContainer

    await llmProvider.runExtractionWithConfiguredProvider({
      systemPrompt: 'x',
      userPrompt: 'y',
      timeoutMs: 1000,
    })
    const generateCall = (generateObject as jest.Mock).mock.calls[0][0]
    expect(generateCall.model).toBe(uniqueModel)
  })

  it('passes undefined callerOverride through when modelOverride is absent', async () => {
    const resolveModel = jest.fn(() => ({
      model: { __kind: 'm' },
      modelId: 'provider-default',
      providerId: 'openai',
      source: 'provider_default' as const,
    }))
    llmProvider.__inboxOpsLlmProviderInternal.createModelFactory = (() => ({
      resolveModel,
    })) as unknown as typeof originalFactory
    llmProvider.__inboxOpsLlmProviderInternal.createContainer =
      (() => ({})) as unknown as typeof originalContainer

    await llmProvider.runExtractionWithConfiguredProvider({
      systemPrompt: 's',
      userPrompt: 'u',
      timeoutMs: 1000,
    })
    expect(resolveModel).toHaveBeenCalledWith({
      moduleId: 'inbox_ops',
      callerOverride: undefined,
    })
  })

  it('builds a single-prefixed modelWithProvider for a gateway resolution', async () => {
    const resolveModel = jest.fn(() => ({
      model: { __kind: 'gw' },
      modelId: 'anthropic/claude-sonnet-4.5',
      providerId: 'openrouter',
      source: 'env_default' as const,
    }))
    llmProvider.__inboxOpsLlmProviderInternal.createModelFactory = (() => ({
      resolveModel,
    })) as unknown as typeof originalFactory
    llmProvider.__inboxOpsLlmProviderInternal.createContainer =
      (() => ({})) as unknown as typeof originalContainer

    const result = await llmProvider.runExtractionWithConfiguredProvider({
      systemPrompt: 's',
      userPrompt: 'u',
      timeoutMs: 1000,
    })
    expect(result.modelWithProvider).toBe('openrouter/anthropic/claude-sonnet-4.5')
  })

  it('exposes resolveConfiguredStructuredModel that routes through the factory (shared by categorize/translation)', async () => {
    expect(typeof llmProvider.resolveConfiguredStructuredModel).toBe('function')
    const model = { __kind: 'shared-model' }
    const resolveModel = jest.fn(() => ({
      model,
      modelId: 'anthropic/claude-sonnet-4.5',
      providerId: 'openrouter',
      source: 'module_env' as const,
    }))
    llmProvider.__inboxOpsLlmProviderInternal.createModelFactory = (() => ({
      resolveModel,
    })) as unknown as typeof originalFactory
    llmProvider.__inboxOpsLlmProviderInternal.createContainer =
      (() => ({})) as unknown as typeof originalContainer

    const res = await llmProvider.resolveConfiguredStructuredModel({ moduleId: 'inbox_ops' })
    expect(res.model).toBe(model)
    expect(res.modelWithProvider).toBe('openrouter/anthropic/claude-sonnet-4.5')
    expect(resolveModel).toHaveBeenCalledWith({ moduleId: 'inbox_ops', callerOverride: undefined })
  })

  it('propagates AiModelFactoryError loudly when no provider is configured', async () => {
    const resolveModel = jest.fn(() => {
      throw new AiModelFactoryError(
        'no_provider_configured',
        'No LLM provider is configured. Set OM_AI_PROVIDER plus a matching API key.',
      )
    })
    llmProvider.__inboxOpsLlmProviderInternal.createModelFactory = (() => ({
      resolveModel,
    })) as unknown as typeof originalFactory
    llmProvider.__inboxOpsLlmProviderInternal.createContainer =
      (() => ({})) as unknown as typeof originalContainer

    await expect(
      llmProvider.resolveConfiguredStructuredModel({ moduleId: 'inbox_ops' }),
    ).rejects.toThrow(AiModelFactoryError)
  })
})

describe('extractionOutputSchema vs OpenAI strict structured outputs', () => {
  type JsonSchemaNode = {
    properties?: Record<string, JsonSchemaNode>
    required?: string[]
    items?: JsonSchemaNode
    anyOf?: JsonSchemaNode[]
  }

  const collectNonRequiredKeys = (node: JsonSchemaNode, path: string): string[] => {
    const own = node.properties
      ? Object.keys(node.properties)
          .filter((key) => !(node.required ?? []).includes(key))
          .map((key) => `${path}.${key}`)
      : []
    const nested = [
      ...Object.entries(node.properties ?? {}).flatMap(([key, child]) =>
        collectNonRequiredKeys(child, `${path}.${key}`),
      ),
      ...(node.items ? collectNonRequiredKeys(node.items, `${path}[]`) : []),
      ...(node.anyOf ?? []).flatMap((variant) => collectNonRequiredKeys(variant, path)),
    ]
    return [...own, ...nested]
  }

  it('declares optional keys, which is why extraction must keep strictJsonSchema disabled', () => {
    const jsonSchema = z.toJSONSchema(extractionOutputSchema, { io: 'output' }) as JsonSchemaNode
    expect(collectNonRequiredKeys(jsonSchema, '$')).toContain('$.proposedActions[].requiredFeature')
  })
})

describe('resolveExtractionProviderId — registry-backed resolution and loud failure', () => {
  const EXTRA_ENV_KEYS = [
    'OM_AI_PROVIDER',
    'AZURE_OPENAI_RESOURCE_NAME',
    'AZURE_RESOURCE_NAME',
    'AZURE_OPENAI_BASE_URL',
    'OLLAMA_BASE_URL',
    'LM_STUDIO_BASE_URL',
    'LITELLM_BASE_URL',
  ] as const

  const resolveScrubbedKeys = (): string[] =>
    Array.from(
      new Set([
        ...EXTRA_ENV_KEYS,
        ...llmProviderRegistry.list().flatMap((provider) => provider.envKeys),
      ]),
    )

  let scrubbedKeys: string[] = []
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    scrubbedKeys = resolveScrubbedKeys()
    for (const key of scrubbedKeys) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of scrubbedKeys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('throws a descriptive error naming OM_AI_PROVIDER and missing API key when OM_AI_PROVIDER is unconfigured', () => {
    process.env.OM_AI_PROVIDER = 'openrouter'
    expect(() => llmProvider.resolveExtractionProviderId()).toThrow(/OM_AI_PROVIDER="openrouter".*OPENROUTER_API_KEY/)
  })

  it('throws a descriptive error when OM_AI_PROVIDER is unknown', () => {
    process.env.OM_AI_PROVIDER = 'nonexistent-provider'
    expect(() => llmProvider.resolveExtractionProviderId()).toThrow(/OM_AI_PROVIDER="nonexistent-provider"/)
  })

  it('honors a configured canonical OM_AI_PROVIDER including gateway providers', () => {
    process.env.OM_AI_PROVIDER = 'openrouter'
    process.env.OPENROUTER_API_KEY = 'sk-or-test'
    expect(llmProvider.resolveExtractionProviderId()).toBe('openrouter')
  })

  it('resolves the first configured registry provider when OM_AI_PROVIDER is unset', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    expect(llmProvider.resolveExtractionProviderId()).toBe('anthropic')
  })

  it('throws loudly when no provider is configured', () => {
    expect(() => llmProvider.resolveExtractionProviderId()).toThrow(/OM_AI_PROVIDER/)
  })

  it('normalizes snake_case provider aliases in resolveExtractionProviderId and createStructuredModel', async () => {
    process.env.OM_AI_PROVIDER = 'lm_studio'
    process.env.LM_STUDIO_API_KEY = 'sk-lm-test'
    expect(llmProvider.resolveExtractionProviderId()).toBe('lm-studio')
    const model = await llmProvider.createStructuredModel('lm_studio', 'sk-lm-test', 'local-model')
    expect(model).toBeDefined()
  })

  it('creates structured models through llmProviderRegistry for any registered provider', async () => {
    const model = await llmProvider.createStructuredModel('openai', 'sk-test', 'gpt-4o-mini')
    expect(model).toBeDefined()
    await expect(
      llmProvider.createStructuredModel('unknown-provider', 'sk-test', 'm'),
    ).rejects.toThrow(/Unsupported provider/)
  })
})
