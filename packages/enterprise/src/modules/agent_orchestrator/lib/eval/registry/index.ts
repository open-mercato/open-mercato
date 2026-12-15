import type { Json, ScorerDefinition, ScorerDescriptor, ScorerRunView, ScorerVerdict } from '../types'
import { SKIP_REASON, skipped } from '../types'
import { agentScorers } from './agent'
import { economicsScorers } from './economics'
import { judgeScorers } from './judge'
import { structuredScorers } from './structured'
import { textScorers } from './text'
import { toolScorers } from './tools'

/**
 * The single source of truth for scorer identity. 23 definitions — 22 deterministic
 * plus `llm_judge` — consumed by the online plane (EvalRuntimeService), the offline
 * plane (replay engine, CI gate) and `GET /eval-scorers`, which generates the
 * assertion form from `fields`.
 */
const definitions: ReadonlyArray<ScorerDefinition<never>> = [
  ...textScorers,
  ...structuredScorers,
  ...toolScorers,
  ...economicsScorers,
  ...agentScorers,
  ...judgeScorers,
] as unknown as ReadonlyArray<ScorerDefinition<never>>

const registry = new Map<string, ScorerDefinition<never>>(
  definitions.map((definition) => [definition.scorerKey, definition]),
)

export function getScorerDefinition(scorerKey: string): ScorerDefinition<never> | undefined {
  return registry.get(scorerKey)
}

export function listScorerDefinitions(): ReadonlyArray<ScorerDefinition<never>> {
  return definitions
}

/** The registry scorer an assertion runs: its non-null `scorer_key` column. */
export function resolveScorerKey(assertion: { scorerKey: string }): string {
  return assertion.scorerKey
}

/** Serializable projection for the browser — never ships `configSchema` or `score`. */
export function describeScorers(): ScorerDescriptor[] {
  return definitions.map((definition) => ({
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

/**
 * Validates a raw config against its scorer's schema.
 *
 * `mode: 'write'` uses the stricter `writeConfigSchema` where one exists — range
 * and shape checks belong at the API boundary (422), never at evaluation time,
 * because rejecting a STORED config there turns an existing verdict into a skip
 * and can flip a gate open.
 */
export function parseScorerConfig(
  scorerKey: string,
  rawConfig: unknown,
  mode: 'read' | 'write' = 'read',
): ScorerConfigParseResult {
  const definition = getScorerDefinition(scorerKey)
  if (!definition) return { ok: false, issues: [`unknown scorer "${scorerKey}"`] }

  const source = (rawConfig as Record<string, unknown> | null) ?? {}
  const schema = mode === 'write' ? definition.writeConfigSchema ?? definition.configSchema : definition.configSchema
  const parsed = schema.safeParse(source)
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
