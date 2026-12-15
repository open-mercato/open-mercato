/**
 * Model pricing vocabulary (spec 2026-12-10-agent-cost-accounting-and-process-kpis).
 *
 * A model's price is a list of METERS with conditions, not an input/output pair:
 * cache reads, cache writes (5m / 1h), reasoning, audio and per-request fees are
 * priced separately, a context threshold moves the whole request to a higher
 * tier, and the service tier (batch / flex / priority) changes every rate.
 * Prices are decimal strings per 1M units — never floats — so a long-lived
 * catalog never accumulates binary rounding error.
 */

export const PRICE_METERS = [
  'input',
  'cache_read',
  'cache_write_5m',
  'cache_write_1h',
  'output',
  'reasoning',
  'input_audio',
  'output_audio',
  'request',
] as const
export type PriceMeter = (typeof PRICE_METERS)[number]

export const SERVICE_TIERS = ['standard', 'batch', 'flex', 'priority'] as const
export type ServiceTier = (typeof SERVICE_TIERS)[number]

export const PRICE_SOURCES = ['builtin', 'litellm', 'models_dev', 'override', 'env'] as const
export type PriceSource = (typeof PRICE_SOURCES)[number]

export type PriceRule = {
  meter: PriceMeter
  /** USD per 1M units (tokens; requests for the `request` meter), as a decimal string. */
  usdPerMillion: string
  when?: {
    /** The whole request moves to this rule once the prompt reaches this many tokens. */
    minPromptTokens?: number
    serviceTier?: ServiceTier
    region?: string
  }
}

export type PriceSchedule = {
  /** Pricing version id — a DB row id, or `builtin:<snapshotDate>:<provider>/<model>`. */
  id: string
  provider: string
  model: string
  effectiveFrom: string
  source: PriceSource
  currency: string
  rules: PriceRule[]
  contextWindow?: number | null
  organizationId?: string | null
}

/**
 * One provider-agnostic usage record. `output` EXCLUDES reasoning tokens;
 * `promptTotal` is every prompt token (uncached + cache read + cache write)
 * and only selects the context tier.
 */
export type NormalizedUsage = {
  inputUncached: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
  output: number
  reasoning: number
  inputAudio: number
  outputAudio: number
  requests: number
  promptTotal: number
  serviceTier: ServiceTier
  /** True when the split was guessed (e.g. only totals were reported). */
  estimated?: boolean
}

export type CostLine = {
  meter: PriceMeter
  units: number
  usdPerMillion: string
  /** Cost of this line in pico-units of the schedule currency (1e-12), as a decimal string. */
  costPico: string
}

export type CostBreakdown = {
  pricingVersionId: string
  source: PriceSource
  currency: string
  lines: CostLine[]
  totalPico: string
  /** Rounded to micros (1e-6) — the aggregation column. */
  totalMicros: number
}

export function emptyUsage(serviceTier: ServiceTier = 'standard'): NormalizedUsage {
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
    serviceTier,
  }
}

export function addUsage(left: NormalizedUsage, right: NormalizedUsage): NormalizedUsage {
  return {
    inputUncached: left.inputUncached + right.inputUncached,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite5m: left.cacheWrite5m + right.cacheWrite5m,
    cacheWrite1h: left.cacheWrite1h + right.cacheWrite1h,
    output: left.output + right.output,
    reasoning: left.reasoning + right.reasoning,
    inputAudio: left.inputAudio + right.inputAudio,
    outputAudio: left.outputAudio + right.outputAudio,
    requests: left.requests + right.requests,
    promptTotal: Math.max(left.promptTotal, right.promptTotal),
    serviceTier: left.serviceTier === right.serviceTier ? left.serviceTier : left.serviceTier,
    ...(left.estimated || right.estimated ? { estimated: true } : {}),
  }
}
