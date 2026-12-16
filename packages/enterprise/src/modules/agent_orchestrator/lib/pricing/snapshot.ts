import { parseLiteLlmCatalog, sortRules } from './sources'
import type { PriceMeter, PriceRule, PriceSchedule, ServiceTier } from './types'

/**
 * The built-in price snapshot is the last-resort catalog layer: it ships in
 * code, so costs work offline, on first boot and in air-gapped deployments.
 * It is a dated, compact extract of LiteLLM for the providers the model
 * factory can route to, regenerated with
 * `yarn mercato agent_orchestrator pricing-snapshot`.
 *
 * Compact row: `[provider, model, contextWindow | 0, rules]`, each rule
 * `[meter, usdPerMillion, minPromptTokens | 0, serviceTier | '']`.
 */

export type CompactRule = [PriceMeter, string, number, ServiceTier | '']
export type CompactScheduleRow = [string, string, number, CompactRule[]]
export type CompactSnapshot = { snapshotDate: string; source: 'litellm'; rows: CompactScheduleRow[] }

export const SNAPSHOT_PROVIDERS = ['openai', 'anthropic', 'google', 'mistral', 'deepseek', 'xai', 'groq'] as const

function isDatedAlias(model: string): boolean {
  return /-\d{4}-\d{2}-\d{2}$/.test(model) || /-\d{8}$/.test(model)
}

/** Builds the compact snapshot from a LiteLLM payload: chat models of the routed providers, no dated aliases. */
export function buildCompactSnapshot(litellmPayload: unknown, snapshotDate: string): CompactSnapshot {
  const schedules = parseLiteLlmCatalog(litellmPayload, snapshotDate)
  const allowed = new Set<string>(SNAPSHOT_PROVIDERS)
  const rows: CompactScheduleRow[] = []
  for (const schedule of schedules) {
    if (!allowed.has(schedule.provider)) continue
    if (schedule.model.includes('/') || isDatedAlias(schedule.model)) continue
    rows.push([
      schedule.provider,
      schedule.model,
      schedule.contextWindow ?? 0,
      schedule.rules.map((rule) => [rule.meter, rule.usdPerMillion, rule.when?.minPromptTokens ?? 0, rule.when?.serviceTier ?? '']),
    ])
  }
  rows.sort((left, right) => left[0].localeCompare(right[0]) || left[1].localeCompare(right[1]))
  return { snapshotDate, source: 'litellm', rows }
}

export function expandCompactSnapshot(snapshot: CompactSnapshot): PriceSchedule[] {
  const effectiveFrom = `${snapshot.snapshotDate}T00:00:00.000Z`
  return snapshot.rows.map(([provider, model, contextWindow, compactRules]) => {
    const rules: PriceRule[] = compactRules.map(([meter, usdPerMillion, minPromptTokens, serviceTier]) => {
      const when: NonNullable<PriceRule['when']> = {}
      if (minPromptTokens) when.minPromptTokens = minPromptTokens
      if (serviceTier) when.serviceTier = serviceTier
      return { meter, usdPerMillion, ...(Object.keys(when).length > 0 ? { when } : {}) }
    })
    return {
      id: `builtin:${snapshot.snapshotDate}:${provider}/${model}`,
      provider,
      model,
      effectiveFrom,
      source: 'builtin' as const,
      currency: 'USD',
      rules: sortRules(rules),
      contextWindow: contextWindow || null,
    }
  })
}
