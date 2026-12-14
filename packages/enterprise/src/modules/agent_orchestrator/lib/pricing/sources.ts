import { toDecimalString } from './costCalculator'
import type { PriceMeter, PriceRule, PriceSchedule, PriceSource, ServiceTier } from './types'

/**
 * Pure parsers for the two public price catalogs (spec: pricing sync):
 *
 * - LiteLLM `model_prices_and_context_window.json` — PRIMARY. Per-token USD,
 *   tier/context variants as key suffixes (`input_cost_per_token_above_272k_tokens_priority`).
 * - models.dev `api.json` — CROSS-CHECK. Per-1M USD, `{ input, output,
 *   cache_read, cache_write, reasoning, tiers: [{ tier: { type: 'context', size } }] }`.
 *
 * Both are normalized to {@link PriceSchedule} with per-1M decimal strings.
 * Unknown keys are ignored; a malformed entry is skipped, never thrown.
 */

type Json = Record<string, unknown>

function obj(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
}

function price(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

const LITELLM_BASE_KEYS: Record<string, PriceMeter> = {
  input_cost_per_token: 'input',
  output_cost_per_token: 'output',
  cache_read_input_token_cost: 'cache_read',
  cache_creation_input_token_cost: 'cache_write_5m',
  cache_creation_input_token_cost_above_1hr: 'cache_write_1h',
  output_cost_per_reasoning_token: 'reasoning',
  input_cost_per_audio_token: 'input_audio',
  output_cost_per_audio_token: 'output_audio',
}

const LITELLM_TIER_SUFFIX: Record<string, ServiceTier> = {
  batches: 'batch',
  flex: 'flex',
  priority: 'priority',
}

/** LiteLLM provider ids → the provider ids the model factory uses. */
const LITELLM_PROVIDER_ALIASES: Record<string, string> = {
  gemini: 'google',
  'vertex_ai-language-models': 'google-vertex',
  vertex_ai: 'google-vertex',
  bedrock: 'amazon-bedrock',
  bedrock_converse: 'amazon-bedrock',
  azure: 'azure',
  azure_ai: 'azure',
}

const LITELLM_CHAT_MODES = new Set(['chat', 'responses', 'completion'])

const KEY_PATTERN = new RegExp(
  `^(${Object.keys(LITELLM_BASE_KEYS)
    .sort((left, right) => right.length - left.length)
    .join('|')})(?:_above_(\\d+)k_tokens)?(?:_(batches|flex|priority))?$`,
)

export function parseLiteLlmEntry(key: string, entry: unknown, effectiveFrom: string): PriceSchedule | null {
  const record = obj(entry)
  if (!record) return null
  const mode = typeof record.mode === 'string' ? record.mode : 'chat'
  if (!LITELLM_CHAT_MODES.has(mode)) return null
  const rawProvider = typeof record.litellm_provider === 'string' ? record.litellm_provider : null
  if (!rawProvider) return null
  const provider = LITELLM_PROVIDER_ALIASES[rawProvider] ?? rawProvider
  const rules: PriceRule[] = []
  for (const [field, value] of Object.entries(record)) {
    const match = KEY_PATTERN.exec(field)
    if (!match) continue
    const amount = price(value)
    if (amount == null) continue
    const meter = LITELLM_BASE_KEYS[match[1]]
    const when: NonNullable<PriceRule['when']> = {}
    if (match[2]) when.minPromptTokens = Number(match[2]) * 1000
    if (match[3]) when.serviceTier = LITELLM_TIER_SUFFIX[match[3]]
    rules.push({
      meter,
      usdPerMillion: toDecimalString(amount * 1_000_000),
      ...(Object.keys(when).length > 0 ? { when } : {}),
    })
  }
  if (!rules.some((rule) => rule.meter === 'input' && !rule.when) || !rules.some((rule) => rule.meter === 'output' && !rule.when)) {
    return null
  }
  const contextWindow = price(record.max_input_tokens) ?? price(record.max_tokens)
  return {
    id: `litellm:${effectiveFrom}:${key}`,
    provider,
    model: key,
    effectiveFrom,
    source: 'litellm',
    currency: 'USD',
    rules: sortRules(rules),
    contextWindow: contextWindow != null ? Math.round(contextWindow) : null,
  }
}

export function parseLiteLlmCatalog(payload: unknown, effectiveFrom: string): PriceSchedule[] {
  const root = obj(payload)
  if (!root) return []
  const schedules: PriceSchedule[] = []
  for (const [key, entry] of Object.entries(root)) {
    if (key === 'sample_spec') continue
    const schedule = parseLiteLlmEntry(key, entry, effectiveFrom)
    if (schedule) schedules.push(schedule)
  }
  return schedules
}

const MODELS_DEV_METERS: Record<string, PriceMeter> = {
  input: 'input',
  output: 'output',
  cache_read: 'cache_read',
  cache_write: 'cache_write_5m',
  reasoning: 'reasoning',
  input_audio: 'input_audio',
  output_audio: 'output_audio',
}

function modelsDevRules(cost: Json, minPromptTokens?: number): PriceRule[] {
  const rules: PriceRule[] = []
  for (const [field, meter] of Object.entries(MODELS_DEV_METERS)) {
    const amount = price(cost[field])
    if (amount == null) continue
    rules.push({
      meter,
      usdPerMillion: toDecimalString(amount),
      ...(minPromptTokens ? { when: { minPromptTokens } } : {}),
    })
  }
  return rules
}

export function parseModelsDevCatalog(payload: unknown, effectiveFrom: string): PriceSchedule[] {
  const root = obj(payload)
  if (!root) return []
  const schedules: PriceSchedule[] = []
  for (const [providerId, providerEntry] of Object.entries(root)) {
    const models = obj(obj(providerEntry)?.models)
    if (!models) continue
    for (const [modelId, modelEntry] of Object.entries(models)) {
      const model = obj(modelEntry)
      const cost = obj(model?.cost)
      if (!model || !cost) continue
      const rules = modelsDevRules(cost)
      if (!rules.some((rule) => rule.meter === 'input') || !rules.some((rule) => rule.meter === 'output')) continue
      const tiers = Array.isArray(cost.tiers) ? cost.tiers : []
      let tiered = false
      for (const tier of tiers) {
        const tierRecord = obj(tier)
        const spec = obj(tierRecord?.tier)
        const size = price(spec?.size)
        if (!tierRecord || spec?.type !== 'context' || !size) continue
        rules.push(...modelsDevRules(tierRecord, Math.round(size)))
        tiered = true
      }
      const over200k = obj(cost.context_over_200k)
      if (!tiered && over200k) rules.push(...modelsDevRules(over200k, 200_000))
      const limit = obj(model.limit)
      const contextWindow = price(limit?.input) ?? price(limit?.context)
      schedules.push({
        id: `models_dev:${effectiveFrom}:${providerId}/${modelId}`,
        provider: providerId,
        model: modelId,
        effectiveFrom,
        source: 'models_dev',
        currency: 'USD',
        rules: sortRules(rules),
        contextWindow: contextWindow != null ? Math.round(contextWindow) : null,
      })
    }
  }
  return schedules
}

const METER_ORDER: PriceMeter[] = [
  'input',
  'cache_read',
  'cache_write_5m',
  'cache_write_1h',
  'output',
  'reasoning',
  'input_audio',
  'output_audio',
  'request',
]

export function sortRules(rules: PriceRule[]): PriceRule[] {
  const tierRank = (rule: PriceRule) => ['standard', 'batch', 'flex', 'priority'].indexOf(rule.when?.serviceTier ?? 'standard')
  return [...rules].sort(
    (left, right) =>
      METER_ORDER.indexOf(left.meter) - METER_ORDER.indexOf(right.meter) ||
      tierRank(left) - tierRank(right) ||
      (left.when?.minPromptTokens ?? 0) - (right.when?.minPromptTokens ?? 0) ||
      (left.when?.region ?? '').localeCompare(right.when?.region ?? ''),
  )
}

/** Stable content key of a rule set — a sync inserts a new version only when this changes. */
export function rulesContentHash(rules: readonly PriceRule[]): string {
  return JSON.stringify(
    sortRules([...rules]).map((rule) => [rule.meter, rule.usdPerMillion, rule.when?.minPromptTokens ?? 0, rule.when?.serviceTier ?? '', rule.when?.region ?? '']),
  )
}

export const UNIFORM_DISCREPANCY_METER = 'all'

export type PriceDiscrepancy = {
  provider: string
  model: string
  meter: PriceMeter | typeof UNIFORM_DISCREPANCY_METER
  primarySource: PriceSource
  primaryValue: string
  checkSource: PriceSource
  checkValue: string
  diffPct: number
}

const UNIFORM_RATIO_TOLERANCE = 0.005

function isCacheMeter(meter: PriceMeter): boolean {
  return meter.startsWith('cache_')
}

/**
 * Standard-tier, no-threshold meters that differ by more than `thresholdPct`
 * between the primary and the cross-check source. Two kinds of noise are
 * dropped: a cache meter priced 0 on one side (one source does not publish it),
 * and a model whose every meter differs by the same ratio (e.g. a regional
 * surcharge), which is reported once as meter `all` with the input values.
 */
export function findDiscrepancies(primary: PriceSchedule, check: PriceSchedule, thresholdPct: number): PriceDiscrepancy[] {
  const base = (schedule: PriceSchedule) =>
    new Map(
      schedule.rules
        .filter((rule) => !rule.when || Object.keys(rule.when).length === 0)
        .map((rule) => [rule.meter, rule.usdPerMillion] as const),
    )
  const left = base(primary)
  const right = base(check)
  const differing: Array<PriceDiscrepancy & { ratio: number }> = []
  const ratios: number[] = []
  for (const [meter, primaryValue] of left) {
    const checkValue = right.get(meter)
    if (checkValue == null) continue
    const a = Number(primaryValue)
    const b = Number(checkValue)
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue
    if ((a === 0) !== (b === 0) && isCacheMeter(meter)) continue
    if (a > 0 && b > 0) ratios.push(b / a)
    const denominator = Math.max(a, b)
    const diffPct = denominator === 0 ? 0 : (Math.abs(a - b) / denominator) * 100
    if (diffPct <= thresholdPct) continue
    differing.push({
      provider: primary.provider,
      model: primary.model,
      meter,
      primarySource: primary.source,
      primaryValue,
      checkSource: check.source,
      checkValue,
      diffPct: Math.round(diffPct * 10) / 10,
      ratio: a > 0 ? b / a : Number.NaN,
    })
  }
  const strip = ({ ratio: _ratio, ...entry }: PriceDiscrepancy & { ratio: number }): PriceDiscrepancy => entry
  const uniform =
    differing.length >= 2 &&
    differing.length === ratios.length &&
    Math.max(...ratios) / Math.min(...ratios) - 1 <= UNIFORM_RATIO_TOLERANCE
  if (!uniform) return differing.map(strip)
  const lead = differing.find((entry) => entry.meter === 'input') ?? differing[0]
  return [{ ...strip(lead), meter: UNIFORM_DISCREPANCY_METER }]
}
