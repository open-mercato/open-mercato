import type { Json, ScorerDefinition, ScorerDescriptor, ScorerRunView, ScorerVerdict } from '../types'
import { SKIP_REASON, skipped } from '../types'
import { agentScorers } from './agent'
import { economicsScorers } from './economics'
import { judgeScorers } from './judge'
import { structuredScorers } from './structured'
import { textScorers } from './text'
import { toolScorers } from './tools'

/**
 * The single source of truth for scorer identity. 25 built-in definitions — 24
 * deterministic plus `llm_judge` — plus any custom deterministic scorers registered
 * at runtime via `registerEvalScorer`. Consumed by the online plane
 * (EvalRuntimeService), the offline plane (replay engine, CI gate) and
 * `GET /eval-scorers`, which generates the assertion form from `fields`.
 */
const builtinDefinitions: ReadonlyArray<ScorerDefinition<never>> = [
  ...textScorers,
  ...structuredScorers,
  ...toolScorers,
  ...economicsScorers,
  ...agentScorers,
  ...judgeScorers,
] as unknown as ReadonlyArray<ScorerDefinition<never>>

const builtinRegistry = new Map<string, ScorerDefinition<never>>(
  builtinDefinitions.map((definition) => [definition.scorerKey, definition]),
)

export const CUSTOM_EVAL_SCORER_KEY_PATTERN = /^[a-z][a-z0-9_]*\.[a-z0-9][a-z0-9_.-]*$/
export const CUSTOM_EVAL_SCORER_KEY_MAX_LENGTH = 100

const customRegistry = new Map<string, ScorerDefinition<never>>()

export function registerEvalScorer<TConfig = unknown>(definition: ScorerDefinition<TConfig>): void {
  if (!definition || typeof definition !== 'object') {
    throw new Error('[internal] eval scorer definition must be an object')
  }
  const { scorerKey } = definition
  if (typeof scorerKey !== 'string' || scorerKey.length === 0) {
    throw new Error(`[internal] invalid eval scorer key "${String(scorerKey)}" (expected "<module>.<name>")`)
  }
  if (builtinRegistry.has(scorerKey)) {
    throw new Error(`[internal] eval scorer "${scorerKey}" collides with a built-in scorer`)
  }
  if (
    scorerKey.length > CUSTOM_EVAL_SCORER_KEY_MAX_LENGTH ||
    !CUSTOM_EVAL_SCORER_KEY_PATTERN.test(scorerKey)
  ) {
    throw new Error(
      `[internal] invalid eval scorer key "${scorerKey}" (expected "<module>.<name>", max ${CUSTOM_EVAL_SCORER_KEY_MAX_LENGTH} chars)`,
    )
  }
  if (customRegistry.has(scorerKey)) {
    throw new Error(`[internal] duplicate eval scorer "${scorerKey}"`)
  }
  if (definition.kind !== 'deterministic') {
    throw new Error(`[internal] custom eval scorer "${scorerKey}" must have kind "deterministic"`)
  }
  if (typeof definition.score !== 'function') {
    throw new Error(`[internal] custom eval scorer "${scorerKey}" must provide a score function`)
  }
  if (!definition.configSchema || typeof definition.configSchema.safeParse !== 'function') {
    throw new Error(`[internal] custom eval scorer "${scorerKey}" must provide a zod configSchema`)
  }
  if (typeof definition.needsExpected !== 'function') {
    throw new Error(`[internal] custom eval scorer "${scorerKey}" must provide a needsExpected function`)
  }
  if (!Array.isArray(definition.fields)) {
    throw new Error(`[internal] custom eval scorer "${scorerKey}" must provide a fields array`)
  }
  if (typeof definition.labelKey !== 'string' || definition.labelKey.length === 0) {
    throw new Error(`[internal] custom eval scorer "${scorerKey}" must provide a non-empty labelKey`)
  }
  customRegistry.set(scorerKey, definition as unknown as ScorerDefinition<never>)
}

export function unregisterEvalScorer(scorerKey: string): boolean {
  return customRegistry.delete(scorerKey)
}

export function resetCustomEvalScorersForTests(): void {
  customRegistry.clear()
}

export function getScorerDefinition(scorerKey: string): ScorerDefinition<never> | undefined {
  return builtinRegistry.get(scorerKey) ?? customRegistry.get(scorerKey)
}

export function listScorerDefinitions(): ReadonlyArray<ScorerDefinition<never>> {
  return [...builtinDefinitions, ...customRegistry.values()]
}

/** The registry scorer an assertion runs: its non-null `scorer_key` column. */
export function resolveScorerKey(assertion: { scorerKey: string }): string {
  return assertion.scorerKey
}

/** Serializable projection for the browser — never ships `configSchema` or `score`. */
export function describeScorers(): ScorerDescriptor[] {
  return listScorerDefinitions().map((definition) => ({
    scorerKey: definition.scorerKey,
    labelKey: definition.labelKey,
    group: definition.group,
    kind: definition.kind,
    fields: definition.fields,
  }))
}

export type ScorerConfigParseResult =
  | { ok: true; config: unknown }
  | { ok: false; issues: string[] }

/** Validates a raw config against its scorer's schema. */
export function parseScorerConfig(scorerKey: string, rawConfig: unknown): ScorerConfigParseResult {
  const definition = getScorerDefinition(scorerKey)
  if (!definition) return { ok: false, issues: [`unknown scorer "${scorerKey}"`] }

  const source = (rawConfig as Record<string, unknown> | null) ?? {}
  const parsed = definition.configSchema.safeParse(source)
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map((issue) => `${issue.path.join('.') || '.'}: ${issue.message}`) }
  }
  return { ok: true, config: parsed.data }
}

/**
 * Runs one assertion end to end: validates config, applies the runtime
 * `needsExpected` skip, delegates to the pure scorer, then applies `negate`
 * centrally so no individual scorer implements it.
 *
 * An invalid config or an unknown key yields a SKIPPED verdict, never a failed
 * one — a config typo must stay visible without flipping `AgentRun.evalPassed`.
 */
export function runScorer(
  scorerKey: string,
  run: ScorerRunView,
  expected: Json | null,
  rawConfig: unknown,
): ScorerVerdict {
  const definition = getScorerDefinition(scorerKey)
  if (!definition) return skipped(SKIP_REASON.unknownScorer, { scorerKey })

  const parsed = parseScorerConfig(scorerKey, rawConfig)
  if (!parsed.ok) return skipped(SKIP_REASON.invalidConfig, { scorerKey, issues: parsed.issues })

  const config = parsed.config as never
  if (definition.needsExpected(config) && expected === null) return skipped(SKIP_REASON.noExpected, { scorerKey })

  const verdict = definition.score(run, expected, config)
  const negate = Boolean((parsed.config as { negate?: boolean }).negate)
  if (!negate || verdict.passed === null) return verdict

  return {
    passed: !verdict.passed,
    score: verdict.score === null ? null : 1 - verdict.score,
    evidence: verdict.evidence,
  }
}
