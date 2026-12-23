import { readLlmSpanMetadata, type LlmUsage } from './genAiAttributes'
import { sumOptionalNumbers } from './runCompare'

export type ReasoningOutputRelation = 'included' | 'separate' | 'unknown'

export type ReasoningTokenRunInput = {
  reasoningTokens?: number | null
  runtime?: string | null
}

export type ReasoningTokenSpanMetadata = {
  usage: Pick<LlmUsage, 'reasoningTokens'>
}

export type ReasoningTokenSpanInput = {
  kind: string
  attributes: unknown
}

/**
 * Whether a runtime's run-level `outputTokens` already includes reasoning tokens:
 * - `native` (AI SDK 7) reports total completion including reasoning (`included`).
 * - `opencode` reports OpenCode's `tokens.output` excluding `tokens.reasoning` (`separate`).
 * - Other / external runtimes are not guaranteed either way (`unknown`).
 */
export function reasoningOutputRelation(runtime: string | null | undefined): ReasoningOutputRelation {
  if (runtime === 'native') return 'included'
  if (runtime === 'opencode') return 'separate'
  return 'unknown'
}

/**
 * Resolves a run's displayable reasoning ("thinking") token total.
 *
 * Prefers a positive run-level `usage_detail.reasoning` count, then falls back
 * to summing the LLM spans' `usage.reasoningTokens` (covering legacy pre-#12280
 * runs and ingested runs whose totals-only `usage_detail` carries `reasoning: 0`).
 * Returns `null` when absent or zero so the UI never displays a misleading `0`.
 */
export function resolveRunReasoningTokens(
  run: Pick<ReasoningTokenRunInput, 'reasoningTokens'>,
  llmMetadata?: ReadonlyArray<ReasoningTokenSpanMetadata>,
): number | null {
  const runLevel = run.reasoningTokens
  if (typeof runLevel === 'number' && Number.isFinite(runLevel) && runLevel > 0) {
    return runLevel
  }
  if (!llmMetadata || llmMetadata.length === 0) return null
  const fromSpans = sumOptionalNumbers(llmMetadata.map((meta) => meta.usage.reasoningTokens))
  return fromSpans !== null && fromSpans > 0 ? fromSpans : null
}

/**
 * Resolves a run's displayable reasoning token total from raw trace spans,
 * skipping span attribute parsing whenever the run-level total is already positive.
 */
export function resolveRunReasoningTokensFromSpans(
  run: Pick<ReasoningTokenRunInput, 'reasoningTokens'>,
  spans?: ReadonlyArray<ReasoningTokenSpanInput>,
): number | null {
  const runLevel = run.reasoningTokens
  if (typeof runLevel === 'number' && Number.isFinite(runLevel) && runLevel > 0) {
    return runLevel
  }
  if (!spans || spans.length === 0) return null
  const llmMetadata = spans
    .filter((span) => span.kind === 'llm')
    .map((span) => readLlmSpanMetadata(span.attributes))
  return resolveRunReasoningTokens(run, llmMetadata)
}
