import { emptyUsage, type NormalizedUsage, type ServiceTier } from './types'

/**
 * Provider usage → {@link NormalizedUsage}. Token counts always come from the
 * response — never estimated — and every provider reports cache differently:
 *
 * - OpenAI: `prompt_tokens` INCLUDES `prompt_tokens_details.cached_tokens`;
 *   `completion_tokens` INCLUDES reasoning.
 * - Anthropic: `input_tokens` EXCLUDES cache; `cache_read_input_tokens` and
 *   `cache_creation_input_tokens` are separate, the latter split 5m / 1h.
 * - Gemini: `cachedContentTokenCount` is INCLUDED in `promptTokenCount`;
 *   `thoughtsTokenCount` is separate from `candidatesTokenCount`.
 * - AI SDK 7 already splits input (noCache / cacheRead / cacheWrite) and output
 *   (text / reasoning); its `raw` carries the provider shape for the 5m/1h split.
 */

type Json = Record<string, unknown>

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function obj(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
}

const TIER_ALIASES: Record<string, ServiceTier> = {
  default: 'standard',
  standard: 'standard',
  auto: 'standard',
  batch: 'batch',
  flex: 'flex',
  priority: 'priority',
  scale: 'priority',
}

export function normalizeServiceTier(value: unknown): ServiceTier {
  return typeof value === 'string' ? TIER_ALIASES[value.toLowerCase()] ?? 'standard' : 'standard'
}

function finish(usage: NormalizedUsage): NormalizedUsage {
  usage.promptTotal = usage.inputUncached + usage.cacheRead + usage.cacheWrite5m + usage.cacheWrite1h + usage.inputAudio
  return usage
}

/** Splits a cache-write total into 5m / 1h using an Anthropic `cache_creation` object when present. */
function splitCacheWrite(total: number, creation: Json | null): { fiveMin: number; oneHour: number } {
  const oneHour = num(creation?.ephemeral_1h_input_tokens) ?? 0
  const fiveMinReported = num(creation?.ephemeral_5m_input_tokens)
  const fiveMin = fiveMinReported ?? Math.max(0, total - oneHour)
  return { fiveMin, oneHour }
}

/** OpenAI Chat Completions or Responses API `usage`. */
export function normalizeOpenAiUsage(raw: unknown, serviceTier?: unknown): NormalizedUsage | null {
  const usage = obj(raw)
  if (!usage) return null
  const prompt = num(usage.prompt_tokens) ?? num(usage.input_tokens)
  const completion = num(usage.completion_tokens) ?? num(usage.output_tokens)
  if (prompt == null && completion == null) return null
  const promptDetails = obj(usage.prompt_tokens_details) ?? obj(usage.input_tokens_details)
  const completionDetails = obj(usage.completion_tokens_details) ?? obj(usage.output_tokens_details)
  const cached = Math.min(prompt ?? 0, num(promptDetails?.cached_tokens) ?? 0)
  const audioIn = num(promptDetails?.audio_tokens) ?? 0
  const reasoning = Math.min(completion ?? 0, num(completionDetails?.reasoning_tokens) ?? 0)
  const audioOut = num(completionDetails?.audio_tokens) ?? 0
  const result = emptyUsage(normalizeServiceTier(serviceTier))
  result.inputUncached = Math.max(0, (prompt ?? 0) - cached - audioIn)
  result.cacheRead = cached
  result.inputAudio = audioIn
  result.reasoning = reasoning
  result.outputAudio = audioOut
  result.output = Math.max(0, (completion ?? 0) - reasoning - audioOut)
  result.requests = 1
  return finish(result)
}

/** Anthropic Messages API `usage`. */
export function normalizeAnthropicUsage(raw: unknown): NormalizedUsage | null {
  const usage = obj(raw)
  if (!usage) return null
  const input = num(usage.input_tokens)
  const output = num(usage.output_tokens)
  if (input == null && output == null) return null
  const cacheRead = num(usage.cache_read_input_tokens) ?? 0
  const cacheWrite = num(usage.cache_creation_input_tokens) ?? 0
  const split = splitCacheWrite(cacheWrite, obj(usage.cache_creation))
  const result = emptyUsage(normalizeServiceTier(usage.service_tier))
  result.inputUncached = input ?? 0
  result.cacheRead = cacheRead
  result.cacheWrite5m = split.fiveMin
  result.cacheWrite1h = split.oneHour
  result.output = output ?? 0
  result.requests = 1
  return finish(result)
}

/** Gemini `usageMetadata`. */
export function normalizeGeminiUsage(raw: unknown): NormalizedUsage | null {
  const usage = obj(raw)
  if (!usage) return null
  const prompt = num(usage.promptTokenCount)
  const candidates = num(usage.candidatesTokenCount)
  if (prompt == null && candidates == null) return null
  const cached = Math.min(prompt ?? 0, num(usage.cachedContentTokenCount) ?? 0)
  const result = emptyUsage()
  result.inputUncached = Math.max(0, (prompt ?? 0) - cached)
  result.cacheRead = cached
  result.output = candidates ?? 0
  result.reasoning = num(usage.thoughtsTokenCount) ?? 0
  result.requests = 1
  return finish(result)
}

/**
 * AI SDK 7 `LanguageModelUsage` (also accepts the v5 flat shape:
 * `cachedInputTokens` / `reasoningTokens`). `inputTokens` is the TOTAL prompt;
 * `outputTokens` the TOTAL completion including reasoning.
 */
export function normalizeAiSdkUsage(raw: unknown, options: { serviceTier?: unknown } = {}): NormalizedUsage | null {
  const usage = obj(raw)
  if (!usage) return null
  const inputTotal = num(usage.inputTokens)
  const outputTotal = num(usage.outputTokens)
  if (inputTotal == null && outputTotal == null) return null
  const inputDetails = obj(usage.inputTokenDetails)
  const outputDetails = obj(usage.outputTokenDetails)
  const cacheRead = num(inputDetails?.cacheReadTokens) ?? num(usage.cachedInputTokens) ?? 0
  const cacheWrite = num(inputDetails?.cacheWriteTokens) ?? 0
  const noCache = num(inputDetails?.noCacheTokens)
  const reasoning = num(outputDetails?.reasoningTokens) ?? num(usage.reasoningTokens) ?? 0
  const text = num(outputDetails?.textTokens)
  const rawProvider = obj(usage.raw)
  const split = splitCacheWrite(cacheWrite, obj(rawProvider?.cache_creation))
  const result = emptyUsage(normalizeServiceTier(options.serviceTier ?? rawProvider?.service_tier))
  result.inputUncached = noCache ?? Math.max(0, (inputTotal ?? 0) - cacheRead - cacheWrite)
  result.cacheRead = cacheRead
  result.cacheWrite5m = split.fiveMin
  result.cacheWrite1h = split.oneHour
  result.reasoning = Math.min(reasoning, outputTotal ?? reasoning)
  result.output = text ?? Math.max(0, (outputTotal ?? 0) - result.reasoning)
  result.requests = 1
  const hasDetails = inputDetails != null || usage.cachedInputTokens !== undefined
  if (!hasDetails) result.estimated = true
  return finish(result)
}

/** Totals-only usage (legacy rows, OpenCode summaries): all input uncached, flagged as estimated. */
export function normalizeTotalsUsage(inputTokens: number | null | undefined, outputTokens: number | null | undefined): NormalizedUsage | null {
  if (inputTokens == null && outputTokens == null) return null
  const result = emptyUsage()
  result.inputUncached = Math.max(0, inputTokens ?? 0)
  result.output = Math.max(0, outputTokens ?? 0)
  result.requests = 1
  result.estimated = true
  return finish(result)
}
