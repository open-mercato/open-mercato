import type {
  CostBreakdown,
  CostLine,
  NormalizedUsage,
  PriceMeter,
  PriceRule,
  PriceSchedule,
  ServiceTier,
} from './types'

/**
 * Pure cost calculator: `computeCost(usage, schedule)` → a per-meter breakdown.
 *
 * Arithmetic is integer-only. A price of `X` USD per 1M units is `X × 10^6`
 * pico-USD per unit (1 pico = 1e-12), so `units × rate` stays exact in BigInt
 * however many requests are summed. Only the final total is rounded, to
 * micros, for the aggregation column.
 */

const PICO_SCALE = 6
const PICO_PER_MICRO = 1_000_000n

/** `"0.0375"` → `37500n` (pico-units per unit). Rejects anything but a plain non-negative decimal. */
export function usdPerMillionToPicoPerUnit(value: string): bigint {
  const trimmed = value.trim()
  if (!/^\d+(\.\d+)?$/.test(trimmed)) throw new Error(`[internal] invalid decimal price: ${value}`)
  const [whole, fraction = ''] = trimmed.split('.')
  const padded = (fraction + '0'.repeat(PICO_SCALE)).slice(0, PICO_SCALE)
  const dropped = fraction.slice(PICO_SCALE)
  let result = BigInt(whole) * 10n ** BigInt(PICO_SCALE) + BigInt(padded || '0')
  if (dropped && Number(dropped[0]) >= 5) result += 1n
  return result
}

/** A finite non-negative number → a canonical decimal string (no exponent). */
export function toDecimalString(value: number): string {
  if (!Number.isFinite(value) || value < 0) throw new Error(`[internal] invalid price number: ${value}`)
  const fixed = value.toFixed(12)
  const trimmed = fixed.replace(/0+$/, '').replace(/\.$/, '')
  return trimmed === '' ? '0' : trimmed
}

function ruleScore(rule: PriceRule): number {
  const when = rule.when ?? {}
  return (when.serviceTier ? 4 : 0) + (when.region ? 1 : 0) + (when.minPromptTokens ? 2 : 0)
}

function ruleMatches(rule: PriceRule, promptTotal: number, tier: ServiceTier, region: string | null): boolean {
  const when = rule.when ?? {}
  if (when.serviceTier && when.serviceTier !== tier) return false
  if (when.region && when.region !== region) return false
  if (when.minPromptTokens && promptTotal < when.minPromptTokens) return false
  return true
}

/**
 * The rule that prices `meter` for this request: the most specific matching one
 * (tier beats context threshold beats region; a higher threshold beats a lower
 * one). A schedule without a tier-specific rule falls back to the standard rate.
 */
export function selectRule(
  rules: readonly PriceRule[],
  meter: PriceMeter,
  promptTotal: number,
  tier: ServiceTier,
  region: string | null = null,
): PriceRule | null {
  let best: PriceRule | null = null
  for (const rule of rules) {
    if (rule.meter !== meter || !ruleMatches(rule, promptTotal, tier, region)) continue
    if (!best) {
      best = rule
      continue
    }
    const scoreDiff = ruleScore(rule) - ruleScore(best)
    const thresholdDiff = (rule.when?.minPromptTokens ?? 0) - (best.when?.minPromptTokens ?? 0)
    if (scoreDiff > 0 || (scoreDiff === 0 && thresholdDiff > 0)) best = rule
  }
  return best
}

/** Meters that bill at another meter's rate when the schedule has no rule of their own. */
const METER_FALLBACK: Partial<Record<PriceMeter, PriceMeter>> = {
  reasoning: 'output',
  cache_write_1h: 'cache_write_5m',
  cache_write_5m: 'input',
  cache_read: 'input',
  input_audio: 'input',
  output_audio: 'output',
}

function resolveRule(
  rules: readonly PriceRule[],
  meter: PriceMeter,
  promptTotal: number,
  tier: ServiceTier,
  region: string | null,
): PriceRule | null {
  let current: PriceMeter | undefined = meter
  while (current) {
    const rule = selectRule(rules, current, promptTotal, tier, region)
    if (rule) return rule
    current = METER_FALLBACK[current]
  }
  return null
}

const USAGE_METERS: Array<[PriceMeter, (usage: NormalizedUsage) => number]> = [
  ['input', (usage) => usage.inputUncached],
  ['cache_read', (usage) => usage.cacheRead],
  ['cache_write_5m', (usage) => usage.cacheWrite5m],
  ['cache_write_1h', (usage) => usage.cacheWrite1h],
  ['output', (usage) => usage.output],
  ['reasoning', (usage) => usage.reasoning],
  ['input_audio', (usage) => usage.inputAudio],
  ['output_audio', (usage) => usage.outputAudio],
]

function picoToMicros(pico: bigint): number {
  const half = PICO_PER_MICRO / 2n
  return Number((pico + half) / PICO_PER_MICRO)
}

/**
 * Cost of ONE model request. Returns null when a metered quantity has no
 * applicable rule at all (an incomplete schedule must not silently under-bill).
 */
export function computeCost(
  usage: NormalizedUsage,
  schedule: PriceSchedule,
  options: { region?: string | null } = {},
): CostBreakdown | null {
  const region = options.region ?? null
  const lines: CostLine[] = []
  let total = 0n
  for (const [meter, read] of USAGE_METERS) {
    const units = Math.max(0, Math.round(read(usage)))
    if (units === 0) continue
    const rule = resolveRule(schedule.rules, meter, usage.promptTotal, usage.serviceTier, region)
    if (!rule) return null
    const cost = BigInt(units) * usdPerMillionToPicoPerUnit(rule.usdPerMillion)
    total += cost
    lines.push({ meter, units, usdPerMillion: rule.usdPerMillion, costPico: cost.toString() })
  }
  if (usage.requests > 0) {
    const rule = selectRule(schedule.rules, 'request', usage.promptTotal, usage.serviceTier, region)
    if (rule) {
      const cost = BigInt(usage.requests) * usdPerMillionToPicoPerUnit(rule.usdPerMillion)
      total += cost
      lines.push({ meter: 'request', units: usage.requests, usdPerMillion: rule.usdPerMillion, costPico: cost.toString() })
    }
  }
  return {
    pricingVersionId: schedule.id,
    source: schedule.source,
    currency: schedule.currency,
    lines,
    totalPico: total.toString(),
    totalMicros: picoToMicros(total),
  }
}

/**
 * Sum per-request breakdowns (one per model step) into the run total. Lines
 * merge per meter and rate, so a run whose later steps crossed a context tier
 * shows both rates. All parts must share the currency; mixed → null.
 */
export function sumCostBreakdowns(parts: readonly CostBreakdown[]): CostBreakdown | null {
  if (parts.length === 0) return null
  const currency = parts[0].currency
  if (parts.some((part) => part.currency !== currency)) return null
  const merged = new Map<string, CostLine>()
  let total = 0n
  for (const part of parts) {
    total += BigInt(part.totalPico)
    for (const line of part.lines) {
      const key = `${line.meter}@${line.usdPerMillion}`
      const existing = merged.get(key)
      if (existing) {
        existing.units += line.units
        existing.costPico = (BigInt(existing.costPico) + BigInt(line.costPico)).toString()
      } else {
        merged.set(key, { ...line })
      }
    }
  }
  const last = parts[parts.length - 1]
  return {
    pricingVersionId: last.pricingVersionId,
    source: last.source,
    currency,
    lines: [...merged.values()],
    totalPico: total.toString(),
    totalMicros: picoToMicros(total),
  }
}

/** Legacy whole-minor-unit (cents) value of a breakdown, rounded half up. */
export function breakdownToMinor(breakdown: CostBreakdown): number {
  const picoPerMinor = 10n ** 10n
  return Number((BigInt(breakdown.totalPico) + picoPerMinor / 2n) / picoPerMinor)
}

export type CacheSimulationInput = {
  promptTokens: number
  callsPerWindow: number
  /** Share of calls (after the first) that hit the cache, 0..1. */
  cacheHitRatio: number
  outputTokensPerCall: number
  schedule: PriceSchedule
  writeMeter?: 'cache_write_5m' | 'cache_write_1h'
}

/**
 * What-if: the cost of `callsPerWindow` calls with the same prompt inside one
 * cache TTL window, with and without prompt caching. The first call writes the
 * cache; later calls read it at `cacheHitRatio`, the rest pay full input.
 */
export function simulateCache(input: CacheSimulationInput): { withoutCacheMicros: number; withCacheMicros: number } | null {
  const calls = Math.max(0, Math.floor(input.callsPerWindow))
  const prompt = Math.max(0, Math.floor(input.promptTokens))
  const ratio = Math.min(1, Math.max(0, input.cacheHitRatio))
  const writeMeter = input.writeMeter ?? 'cache_write_5m'
  const base = { ...emptyRequest(), output: Math.max(0, Math.floor(input.outputTokensPerCall)) * calls, promptTotal: prompt }
  const without = computeCost({ ...base, inputUncached: prompt * calls }, input.schedule)
  const hits = Math.round(Math.max(0, calls - 1) * ratio)
  const misses = Math.max(0, calls - 1 - hits)
  const withCacheUsage: NormalizedUsage = {
    ...base,
    inputUncached: prompt * misses,
    cacheRead: prompt * hits,
    cacheWrite5m: calls > 0 && writeMeter === 'cache_write_5m' ? prompt : 0,
    cacheWrite1h: calls > 0 && writeMeter === 'cache_write_1h' ? prompt : 0,
  }
  const withCache = computeCost(withCacheUsage, input.schedule)
  if (!without || !withCache) return null
  return { withoutCacheMicros: without.totalMicros, withCacheMicros: withCache.totalMicros }
}

function emptyRequest(): NormalizedUsage {
  return {
    inputUncached: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    output: 0,
    reasoning: 0,
    inputAudio: 0,
    outputAudio: 0,
    requests: 0,
    promptTotal: 0,
    serviceTier: 'standard',
  }
}
