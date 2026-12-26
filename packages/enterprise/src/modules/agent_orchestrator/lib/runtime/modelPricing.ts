/**
 * Minimal per-model pricing config (data-honesty spec §3.2, gate decision Q8).
 *
 * Cost shown in the cockpit is an ESTIMATE computed from this table at run
 * completion (native) or trace ingestion (OpenCode/external), Langfuse-style —
 * stored on the run row, never recomputed at read time. The table is a
 * code-shipped default for the models this module actually routes to, with a
 * deploy-time override:
 *
 * - `OM_AGENT_MODEL_PRICING` — JSON `{ "<model>": { "inputPer1M": n, "outputPer1M": n } }`
 *   merged over the defaults (bad JSON logs an internal warning and falls back).
 * - `OM_AGENT_COST_CURRENCY` — ISO 4217 code for every computed estimate
 *   (default `USD`). One currency per deployment; no cross-currency conversion.
 *
 * Unknown model → `null` → `cost_minor` stays null → the UI renders `—`.
 * A tenant-scoped CRUD price table is deliberately future work (Q8: minimal).
 */

import { createLogger } from '@open-mercato/shared/lib/logger'

import { selectRule } from '../pricing/costCalculator'
import { builtinSchedules, pickSchedule } from '../pricing/priceResolver'
import type { PricingSource } from '../trace/genAiAttributes'

type TablePricingSource = Exclude<PricingSource, 'unknown' | 'reported'>

const logger = createLogger('agent_orchestrator').child({ component: 'model-pricing' })

export type ModelPrice = {
  /** Price per 1M input tokens, in major currency units (e.g. USD). */
  inputPer1M: number
  /** Price per 1M output tokens, in major currency units. */
  outputPer1M: number
  currency: string
}

type PriceEntry = { inputPer1M: number; outputPer1M: number }

const DEFAULT_CURRENCY = 'USD'

function isPriceEntry(value: unknown): value is PriceEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.inputPer1M === 'number' &&
    Number.isFinite(entry.inputPer1M) &&
    entry.inputPer1M >= 0 &&
    typeof entry.outputPer1M === 'number' &&
    Number.isFinite(entry.outputPer1M) &&
    entry.outputPer1M >= 0
  )
}

/**
 * Env overrides from `OM_AGENT_MODEL_PRICING`, parsed lazily per call so
 * deployments and tests can vary the env without a restart; malformed JSON or
 * malformed entries are skipped with an internal warning, never thrown.
 */
function resolveEnvOverrides(): Record<string, PriceEntry> {
  const raw = process.env.OM_AGENT_MODEL_PRICING
  if (!raw || raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn('OM_AGENT_MODEL_PRICING is not a JSON object; using default pricing')
      return {}
    }
    const overrides: Record<string, PriceEntry> = {}
    for (const [model, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (isPriceEntry(entry)) {
        overrides[model] = { inputPer1M: entry.inputPer1M, outputPer1M: entry.outputPer1M }
      } else logger.warn('OM_AGENT_MODEL_PRICING entry is malformed; ignored', { model })
    }
    return overrides
  } catch {
    logger.warn('OM_AGENT_MODEL_PRICING is not valid JSON; using default pricing')
    return {}
  }
}

function resolveBuiltinEntry(model: string): PriceEntry | null {
  const slashIndex = model.indexOf('/')
  const provider = slashIndex > 0 ? model.slice(0, slashIndex) : undefined
  const schedule = pickSchedule(builtinSchedules(), { model, provider })
  if (!schedule) return null
  const inputRule = selectRule(schedule.rules, 'input', 0, 'standard')
  const outputRule = selectRule(schedule.rules, 'output', 0, 'standard')
  if (!inputRule || !outputRule) return null
  const inputPer1M = Number(inputRule.usdPerMillion)
  const outputPer1M = Number(outputRule.usdPerMillion)
  if (!Number.isFinite(inputPer1M) || !Number.isFinite(outputPer1M)) return null
  return { inputPer1M, outputPer1M }
}

/**
 * The deployment's cost-estimate currency (`OM_AGENT_COST_CURRENCY`, default
 * USD). Exported for read surfaces that label aggregated estimates.
 */
export function resolveCostCurrency(): string {
  const raw = process.env.OM_AGENT_COST_CURRENCY?.trim()
  return raw && /^[A-Za-z]{3}$/.test(raw) ? raw.toUpperCase() : DEFAULT_CURRENCY
}
const resolveCurrency = resolveCostCurrency

/**
 * Resolve the price for a model id, tolerating the id shapes the stack
 * produces: exact (`gpt-5-mini`), slash-qualified (`openai/gpt-5-mini`,
 * `anthropic/claude-sonnet-5`), and date-suffixed upstream ids
 * (`claude-haiku-4-5-20251001`). Defaults are backed by the built-in pricing
 * snapshot so this legacy helper never drifts behind `builtinSnapshot.ts`.
 * Unknown model → null (never a guess).
 */
function resolveModelPriceWithSource(model: string): { price: ModelPrice; source: PricingSource } | null {
  const overrides = resolveEnvOverrides()
  const currency = resolveCurrency()
  const candidates = new Set<string>()
  const trimmed = model.trim()
  if (!trimmed) return null
  candidates.add(trimmed)
  const afterSlash = trimmed.includes('/') ? trimmed.slice(trimmed.indexOf('/') + 1) : null
  if (afterSlash) candidates.add(afterSlash)
  for (const candidate of [trimmed, afterSlash]) {
    if (!candidate) continue
    const dateStripped = candidate.replace(/-\d{8}$/, '')
    if (dateStripped !== candidate) candidates.add(dateStripped)
  }
  for (const candidate of candidates) {
    const entry = overrides[candidate]
    if (entry) {
      return {
        price: { ...entry, currency },
        source: 'env_override',
      }
    }
  }
  const builtin = resolveBuiltinEntry(trimmed)
  if (builtin) {
    return {
      price: { ...builtin, currency },
      source: 'default',
    }
  }
  return null
}

export function resolveModelPrice(model: string): ModelPrice | null {
  return resolveModelPriceWithSource(model)?.price ?? null
}

/**
 * Estimated run cost in minor currency units (cents), or null when the model
 * is unknown/absent or no token counts exist. Formula per the data-honesty
 * spec: `round((inTok × inputPer1M + outTok × outputPer1M) / 1M × 100)`.
 */
export function computeCostMinor(
  model: string | null | undefined,
  inputTokens: number | null | undefined,
  outputTokens: number | null | undefined,
): { costMinor: number; currency: string } | null {
  if (!model) return null
  if (inputTokens == null && outputTokens == null) return null
  const price = resolveModelPrice(model)
  if (!price) return null
  const inTok = inputTokens ?? 0
  const outTok = outputTokens ?? 0
  const costMinor = Math.round(((inTok * price.inputPer1M + outTok * price.outputPer1M) / 1_000_000) * 100)
  return { costMinor, currency: price.currency }
}

/**
 * Estimated cost of one model call in integer micros of the deployment
 * currency (1 unit = 1e-6 major units). With prices expressed per 1M tokens,
 * `tokens x pricePer1M` is already micros. `null` when the model has no price;
 * callers then record `om.cost.pricing_source = 'unknown'`.
 */
export function computeCostMicros(
  model: string | null | undefined,
  usage: { inputTokens?: number | null; outputTokens?: number | null },
): { micros: number; currency: string; pricingSource: TablePricingSource } | null {
  if (!model) return null
  const resolved = resolveModelPriceWithSource(model)
  if (!resolved) return null
  const inTok = usage.inputTokens ?? 0
  const outTok = usage.outputTokens ?? 0
  const micros = Math.round(inTok * resolved.price.inputPer1M + outTok * resolved.price.outputPer1M)
  return { micros, currency: resolved.price.currency, pricingSource: resolved.source as TablePricingSource }
}
