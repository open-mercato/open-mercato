import { z } from 'zod'

export const AI_AGENT_REASONING_EFFORTS = ['none', 'low', 'medium', 'high'] as const

export type AiAgentReasoningEffort = (typeof AI_AGENT_REASONING_EFFORTS)[number]

export const aiAgentReasoningEffortSchema = z.enum(AI_AGENT_REASONING_EFFORTS)

export type AiAgentCallSettings = {
  temperature?: number
  topP?: number
  topK?: number
  maxOutputTokens?: number
  seed?: number
  stopSequences?: string[]
  presencePenalty?: number
  frequencyPenalty?: number
  reasoningEffort?: AiAgentReasoningEffort
  providerOptions?: Record<string, unknown>
}

export type AiAgentRunChannel = 'chat' | 'playground' | 'run-object' | 'mcp' | 'tools-api' | 'internal'

export type AiAgentRunTraceOptions = {
  persist?: boolean
  channel?: AiAgentRunChannel
  correlationId?: string
}

export type AiAgentPromptResolvedEvent = {
  agentId: string
  systemPrompt: string
  promptOverride: { id: string; version: number } | null
  pageContextHydrated: boolean
  attachmentCount: number
  provider: string | null
  modelId: string | null
}

export type AiAgentModelCallStartEvent = {
  callId: string
  stepNumber: number
  provider: string
  modelId: string
  system: string | undefined
  messages: unknown[]
  tools: ReadonlyArray<Record<string, unknown>> | undefined
  responseFormat: unknown | undefined
  callSettings: AiAgentCallSettings
  startedAtMs: number
  synthesized?: boolean
  callerManaged?: boolean
}

export type AiAgentModelCallUsage = {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  reasoningTokens?: number
}

export type AiAgentModelCallEndEvent = {
  callId: string
  finishReason: string
  responseId: string | null
  responseModelId: string | null
  usage: AiAgentModelCallUsage
  content: unknown[]
  providerMetadata?: Record<string, unknown>
  responseTimeMs: number
  endedAtMs: number
}

export type AiAgentCallObserver = {
  onPromptResolved?(event: AiAgentPromptResolvedEvent): void | Promise<void>
  onModelCallStart?(event: AiAgentModelCallStartEvent): void | Promise<void>
  onModelCallEnd?(event: AiAgentModelCallEndEvent): void | Promise<void>
}

export const aiAgentCallSettingsSchema = z
  .object({
    temperature: z.number().min(0).optional(),
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    seed: z.number().int().optional(),
    stopSequences: z.array(z.string().min(1)).optional(),
    presencePenalty: z.number().optional(),
    frequencyPenalty: z.number().optional(),
    reasoningEffort: aiAgentReasoningEffortSchema.optional(),
    providerOptions: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

export const AI_AGENT_CALL_SETTING_KEYS = [
  'temperature',
  'topP',
  'topK',
  'maxOutputTokens',
  'seed',
  'stopSequences',
  'presencePenalty',
  'frequencyPenalty',
  'reasoningEffort',
  'providerOptions',
] as const satisfies ReadonlyArray<keyof AiAgentCallSettings>

export const AI_AGENT_HTTP_MAX_OUTPUT_TOKENS = 32_768

export const AI_AGENT_HTTP_MAX_STOP_SEQUENCES = 4

export const AI_AGENT_HTTP_MAX_STOP_SEQUENCE_LENGTH = 64

export const aiAgentHttpCallSettingsSchema = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().min(1).max(1000).optional(),
    maxOutputTokens: z.number().int().min(1).max(AI_AGENT_HTTP_MAX_OUTPUT_TOKENS).optional(),
    seed: z.number().int().optional(),
    stopSequences: z
      .array(z.string().min(1).max(AI_AGENT_HTTP_MAX_STOP_SEQUENCE_LENGTH))
      .max(AI_AGENT_HTTP_MAX_STOP_SEQUENCES)
      .optional(),
    presencePenalty: z.number().min(-2).max(2).optional(),
    frequencyPenalty: z.number().min(-2).max(2).optional(),
    reasoningEffort: aiAgentReasoningEffortSchema.optional(),
  })
  .strict()

export type AiAgentHttpCallSettings = z.infer<typeof aiAgentHttpCallSettingsSchema>

export type SdkCallSettingsContext = {
  providerId?: string | null
  modelId?: string | null
}

/**
 * Token budgets mapped to Anthropic budget-based extended thinking (`type: 'enabled'`)
 * for models without adaptive thinking (Claude 4 / 4.5 / Haiku 4.5).
 * Matches `@ai-sdk/anthropic` (`budgetTokens >= 1024`).
 */
export const ANTHROPIC_REASONING_BUDGET_TOKENS = {
  low: 1024,
  medium: 4096,
  high: 16_384,
} as const satisfies Record<Exclude<AiAgentReasoningEffort, 'none'>, number>

/** Minimum non-zero thinking budget accepted by `gemini-2.5-pro` (cannot disable thinking with `0`). */
export const GOOGLE_GEMINI25_PRO_MIN_THINKING_BUDGET = 128

/** Token budgets mapped to `@ai-sdk/google` `thinkingConfig.thinkingBudget` for Gemini 2.5 models. */
export const GOOGLE_GEMINI25_REASONING_BUDGET_TOKENS = {
  none: 0,
  low: 1024,
  medium: 4096,
  high: 16_384,
} as const satisfies Record<AiAgentReasoningEffort, number>

function isAnthropicAdaptiveThinkingModel(modelId: string): boolean {
  if (!modelId) return false
  return (
    modelId.includes('claude-sonnet-4-6') ||
    modelId.includes('claude-opus-4-6') ||
    modelId.includes('claude-opus-4-7') ||
    modelId.includes('claude-opus-4-8') ||
    modelId.includes('claude-sonnet-5') ||
    modelId.includes('claude-opus-5') ||
    modelId.includes('claude-fable-5')
  )
}

function normalizeGoogleModelId(modelId: string): string {
  return modelId.trim().toLowerCase().replace(/^models\//, '')
}

function isGoogleNonThinkingModel(modelId: string): boolean {
  if (!modelId) return false
  return /(?:^|\/)gemini-(?:1(?:\.|-|$)|2\.0(?:\.|-|$))/.test(modelId)
}

function isGoogleGemini25Model(modelId: string): boolean {
  if (!modelId) return false
  return /(?:^|\/)gemini-2\.5(?:\.|-|$)/.test(modelId)
}

function isGoogleGemini25ProModel(modelId: string): boolean {
  return /(?:^|\/)gemini-2\.5-pro(?:\.|-|$)/.test(modelId)
}

function isGoogleGemini30ProModel(modelId: string): boolean {
  return /(?:^|\/)gemini-3(?:\.0)?-pro(?:\.|-|$)/.test(modelId)
}

function isGoogleGeminiProWithoutMinimalModel(modelId: string): boolean {
  return (
    /(?:^|\/)gemini-3\.\d+-pro(?:\.|-|$)/.test(modelId) ||
    /(?:^|\/)gemini-pro(?:-latest)?$/.test(modelId)
  )
}

function resolveGoogleReasoningEffortProviderOptions(
  reasoningEffort: AiAgentReasoningEffort,
  rawModelId: string,
): Record<string, unknown> | undefined {
  const modelId = normalizeGoogleModelId(rawModelId)

  if (isGoogleNonThinkingModel(modelId)) {
    return undefined
  }

  if (isGoogleGemini25Model(modelId)) {
    const thinkingBudget =
      reasoningEffort === 'none' && isGoogleGemini25ProModel(modelId)
        ? GOOGLE_GEMINI25_PRO_MIN_THINKING_BUDGET
        : GOOGLE_GEMINI25_REASONING_BUDGET_TOKENS[reasoningEffort]
    return {
      google: {
        thinkingConfig: { thinkingBudget },
      },
    }
  }

  if (isGoogleGemini30ProModel(modelId)) {
    // Gemini 3.0 Pro supports `low` and `high` only (`none` clamps up to `low`; `medium` maps to `high`).
    const thinkingLevel = reasoningEffort === 'none' || reasoningEffort === 'low' ? 'low' : 'high'
    return {
      google: {
        thinkingConfig: { thinkingLevel },
      },
    }
  }

  if (isGoogleGeminiProWithoutMinimalModel(modelId)) {
    // Gemini 3.1+ Pro supports `low`, `medium`, `high` (`none` clamps up to the least-supported `low`).
    const thinkingLevel = reasoningEffort === 'none' ? 'low' : reasoningEffort
    return {
      google: {
        thinkingConfig: { thinkingLevel },
      },
    }
  }

  // Gemini 3+ Flash / Flash-Lite / Gemini 4+ / unspecified model support `minimal`, `low`, `medium`, `high`.
  const thinkingLevel = reasoningEffort === 'none' ? 'minimal' : reasoningEffort
  return {
    google: {
      thinkingConfig: { thinkingLevel },
    },
  }
}

/**
 * Translates the provider-agnostic `reasoningEffort` enum into provider-specific
 * Vercel AI SDK `providerOptions`, constrained to the selected model's supported tiers.
 *
 * - **OpenAI / Azure** (`@ai-sdk/openai`, `@ai-sdk/azure`): `{ openai: { reasoningEffort } }`
 * - **Anthropic** (`@ai-sdk/anthropic`):
 *   - `'none'` → `{ anthropic: { thinking: { type: 'disabled' } } }`
 *   - adaptive Claude 4.6+ models → `{ anthropic: { thinking: { type: 'adaptive' }, effort } }`
 *   - budget-based Claude models / unspecified model → `{ anthropic: { thinking: { type: 'enabled', budgetTokens } } }`
 * - **Google** (`@ai-sdk/google`):
 *   - Gemini 2.5 Pro → `thinkingBudget` with `'none'` clamped to the minimum supported nonzero budget (`128`)
 *   - Gemini 2.5 Flash / Flash-Lite → `thinkingBudget` (`0`, `1024`, `4096`, `16384`)
 *   - Gemini 3.0 Pro → `thinkingLevel` constrained to `'low'` / `'high'` (`'none'` → `'low'`, `'medium'` → `'high'`)
 *   - Gemini 3.1+ Pro → `thinkingLevel` constrained to `'low'` / `'medium'` / `'high'` (`'none'` → `'low'`)
 *   - Gemini 3+ Flash / Flash-Lite / unspecified model → `thinkingLevel` (`'none'` → `'minimal'`, `'low'`, `'medium'`, `'high'`)
 *   - Pre-2.5 non-thinking models (`gemini-1.*`, `gemini-2.0-*`) → `undefined` (graceful no-op)
 * - **Unknown / local providers** (e.g. Ollama, Groq, OpenRouter): returns `undefined` (graceful no-op).
 */
export function resolveReasoningEffortProviderOptions(
  reasoningEffort: AiAgentReasoningEffort | undefined,
  context?: SdkCallSettingsContext,
): Record<string, unknown> | undefined {
  if (!reasoningEffort) return undefined
  const providerId = context?.providerId?.trim().toLowerCase() ?? ''
  if (!providerId) return undefined
  const modelId = context?.modelId?.trim().toLowerCase() ?? ''

  if (providerId === 'openai' || providerId === 'azure') {
    const isOriginalGpt5Model = /^gpt-5(?:-(?:mini|nano))?(?:-\d{4}-\d{2}-\d{2})?$/.test(modelId)
    const supportedEffort = reasoningEffort === 'none' && isOriginalGpt5Model ? 'minimal' : reasoningEffort
    return { openai: { reasoningEffort: supportedEffort } }
  }

  if (providerId === 'anthropic') {
    if (reasoningEffort === 'none') {
      return { anthropic: { thinking: { type: 'disabled' } } }
    }
    if (isAnthropicAdaptiveThinkingModel(modelId)) {
      return {
        anthropic: {
          thinking: { type: 'adaptive' },
          effort: reasoningEffort,
        },
      }
    }
    return {
      anthropic: {
        thinking: {
          type: 'enabled',
          budgetTokens: ANTHROPIC_REASONING_BUDGET_TOKENS[reasoningEffort],
        },
      },
    }
  }

  if (providerId === 'google') {
    return resolveGoogleReasoningEffortProviderOptions(reasoningEffort, modelId)
  }

  return undefined
}

function pickCallSettings(source: AiAgentCallSettings | undefined): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  if (!source || typeof source !== 'object') return picked
  const record = source as Record<string, unknown>
  for (const key of AI_AGENT_CALL_SETTING_KEYS) {
    if (record[key] !== undefined) picked[key] = record[key]
  }
  return picked
}

export function mergeCallSettings(
  modelSettings: AiAgentCallSettings | undefined,
  callSettings: AiAgentCallSettings | undefined,
): AiAgentCallSettings {
  return { ...pickCallSettings(modelSettings), ...pickCallSettings(callSettings) } as AiAgentCallSettings
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function mergeProviderOptions(
  baseOptions: Record<string, unknown> | undefined,
  overrideOptions: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!overrideOptions) return baseOptions
  if (!baseOptions) return overrideOptions
  const merged: Record<string, unknown> = { ...baseOptions }
  for (const [providerKey, providerValue] of Object.entries(overrideOptions)) {
    const existing = merged[providerKey]
    merged[providerKey] =
      isPlainRecord(existing) && isPlainRecord(providerValue) ? { ...existing, ...providerValue } : providerValue
  }
  return merged
}

export function toSdkCallSettings(
  settings: AiAgentCallSettings,
  baseProviderOptions?: Record<string, unknown>,
  context?: SdkCallSettingsContext,
): Omit<AiAgentCallSettings, 'providerOptions' | 'reasoningEffort'> & { providerOptions?: Record<string, unknown> } {
  const { providerOptions, reasoningEffort, ...rest } = pickCallSettings(settings) as AiAgentCallSettings
  let derivedProviderOptions = resolveReasoningEffortProviderOptions(reasoningEffort, context)

  const providerId = context?.providerId?.trim().toLowerCase() ?? ''
  if (derivedProviderOptions && isPlainRecord(providerOptions)) {
    if (
      providerId === 'azure' &&
      isPlainRecord(providerOptions.azure) &&
      providerOptions.azure.reasoningEffort !== undefined
    ) {
      derivedProviderOptions = undefined
    } else if (
      providerId === 'anthropic' &&
      isPlainRecord(providerOptions.anthropic) &&
      providerOptions.anthropic.thinking !== undefined &&
      providerOptions.anthropic.effort === undefined &&
      isPlainRecord(derivedProviderOptions.anthropic) &&
      'effort' in derivedProviderOptions.anthropic
    ) {
      const { effort: _omittedEffort, ...anthropicWithoutEffort } = derivedProviderOptions.anthropic
      derivedProviderOptions = { ...derivedProviderOptions, anthropic: anthropicWithoutEffort }
    }
  }

  const withDerivedProviderOptions = mergeProviderOptions(baseProviderOptions, derivedProviderOptions)
  const mergedProviderOptions = mergeProviderOptions(withDerivedProviderOptions, providerOptions)
  return mergedProviderOptions !== undefined ? { ...rest, providerOptions: mergedProviderOptions } : rest
}
