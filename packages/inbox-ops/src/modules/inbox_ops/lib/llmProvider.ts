import { generateObject } from 'ai'
import type { AwilixContainer } from 'awilix'
import { createContainer } from 'awilix'
import {
  createModelFactory,
  type AiModelFactory,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory'
import { llmProviderRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/llm-registry'
import { canonicalProviderId } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-allowlist'
import { joinProviderModel } from '@open-mercato/shared/lib/ai/model-id'
import { extractionOutputSchema } from '../data/validators'

// Vercel AI SDK provider factories return LanguageModelV1 but generateObject()
// expects a narrower LanguageModel union. The types are structurally compatible
// at runtime; the cast is required until the AI SDK unifies its model types.
type AiModel = Parameters<typeof generateObject>[0]['model']
function asAiModel(model: unknown): AiModel {
  return model as AiModel
}

/**
 * Resolves the configured LLM provider id for inbox_ops extraction via the
 * shared `llmProviderRegistry`.
 *
 * Honors `OM_AI_PROVIDER` first, then the first configured provider in the
 * registry. Throws a descriptive Error naming `OM_AI_PROVIDER` and the missing
 * API key when no provider is configured or the requested provider is unknown
 * or unconfigured.
 */
export function resolveExtractionProviderId(): string {
  const explicit = (process.env.OM_AI_PROVIDER ?? '').trim().toLowerCase()
  if (explicit.length > 0) {
    const knownProviderIds = llmProviderRegistry.list().map((entry) => entry.id)
    const canonical = canonicalProviderId(explicit, knownProviderIds) ?? explicit
    const provider = llmProviderRegistry.get(canonical)
    if (!provider) {
      throw new Error(
        `OM_AI_PROVIDER="${explicit}" is not a registered LLM provider. ` +
          `Configure OM_AI_PROVIDER with a supported provider id and its API key.`,
      )
    }
    if (!provider.isConfigured(process.env)) {
      const envKey = provider.getConfiguredEnvKey(process.env)
      throw new Error(
        `OM_AI_PROVIDER="${explicit}" is set but that provider is not configured. ` +
          `Set ${envKey} in your environment.`,
      )
    }
    return provider.id
  }

  const firstConfigured = llmProviderRegistry.resolveFirstConfigured({ env: process.env })
  if (firstConfigured) {
    return firstConfigured.id
  }

  throw new Error(
    'No LLM provider is configured. Set OM_AI_PROVIDER and a matching provider API key ' +
      '(such as OPENAI_API_KEY, ANTHROPIC_API_KEY, or GOOGLE_GENERATIVE_AI_API_KEY).',
  )
}

export async function createStructuredModel(
  providerId: string,
  apiKey: string,
  modelId: string,
): Promise<AiModel> {
  const normalized = providerId.trim().toLowerCase()
  const knownProviderIds = llmProviderRegistry.list().map((entry) => entry.id)
  const canonical = canonicalProviderId(normalized, knownProviderIds) ?? normalized
  const provider = llmProviderRegistry.get(canonical)
  if (!provider) {
    throw new Error(`Unsupported provider: ${providerId}`)
  }
  return asAiModel(provider.createModel({ apiKey, modelId }))
}

export async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs)
  })

  try {
    return await Promise.race([operation, timeoutPromise])
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle)
    }
  }
}

/**
 * Test-only seam for the factory-delegation regression suite. Production
 * callers MUST use {@link runExtractionWithConfiguredProvider} directly; the
 * suite overrides this binding via `jest.spyOn` to assert the shim actually
 * reaches `createModelFactory` without stubbing `@open-mercato/ai-assistant`.
 */
export const __inboxOpsLlmProviderInternal = {
  createModelFactory,
  createContainer,
}

/**
 * Resolves a concrete structured-output AI SDK model for inbox_ops through the
 * shared {@link createModelFactory}.
 *
 * Honors `OM_AI_PROVIDER`, `OM_AI_INBOX_OPS_MODEL` (legacy `INBOX_OPS_AI_MODEL`),
 * and `input.modelOverride`. Propagates {@link AiModelFactoryError} when no
 * provider is configured or the requested provider cannot be resolved.
 */
export async function resolveConfiguredStructuredModel(input: {
  moduleId?: string
  modelOverride?: string | null
} = {}): Promise<{ model: AiModel; modelWithProvider: string }> {
  const container = __inboxOpsLlmProviderInternal.createContainer()
  const factory: AiModelFactory = __inboxOpsLlmProviderInternal.createModelFactory(
    container as AwilixContainer,
  )
  const resolution = factory.resolveModel({
    moduleId: input.moduleId ?? 'inbox_ops',
    callerOverride: input.modelOverride ?? undefined,
  })
  return {
    model: asAiModel(resolution.model),
    modelWithProvider: joinProviderModel(resolution.providerId, resolution.modelId),
  }
}

/**
 * OpenAI strict structured outputs require every property to be listed in
 * `required`, but {@link extractionOutputSchema} carries optional keys, so
 * `@ai-sdk/openai`'s default `strictJsonSchema: true` gets every request
 * rejected with HTTP 400 (#6287). Other providers ignore the `openai` namespace.
 */
const EXTRACTION_PROVIDER_OPTIONS = {
  openai: { strictJsonSchema: false },
}

export async function runExtractionWithConfiguredProvider(input: {
  systemPrompt: string
  userPrompt: string
  modelOverride?: string | null
  timeoutMs: number
}): Promise<{
  object: ReturnType<typeof extractionOutputSchema.parse>
  totalTokens: number
  modelWithProvider: string
}> {
  const { model, modelWithProvider } = await resolveConfiguredStructuredModel({
    moduleId: 'inbox_ops',
    modelOverride: input.modelOverride,
  })

  const result = await withTimeout(
    generateObject({
      model,
      schema: extractionOutputSchema,
      system: input.systemPrompt,
      prompt: input.userPrompt,
      temperature: 0,
      providerOptions: EXTRACTION_PROVIDER_OPTIONS,
    }),
    input.timeoutMs,
    `LLM extraction timed out after ${input.timeoutMs}ms`,
  )

  return {
    object: result.object,
    totalTokens: Number(result.usage?.totalTokens ?? 0) || 0,
    modelWithProvider,
  }
}
