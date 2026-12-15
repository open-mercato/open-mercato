import type { EntityManager } from '@mikro-orm/postgresql'
import { breakdownToMinor, computeCost, sumCostBreakdowns } from './costCalculator'
import { resolvePriceSchedule, resolveStaticPriceSchedule } from './priceResolver'
import { addUsage, type CostBreakdown, type NormalizedUsage, type PriceSchedule } from './types'

/**
 * Cost of a whole run: each model request (step) is priced on its own — the
 * context tier is a per-request property — then the breakdowns are summed.
 * The stamp is what `agent_runs` stores: total usage, per-meter breakdown,
 * micros, the legacy rounded minor value, and the pricing version.
 */

export type RunCostStamp = {
  usageDetail: NormalizedUsage | null
  costBreakdown: CostBreakdown | null
  costMicros: number | null
  costMinor: number | null
  currency: string | null
  pricingVersionId: string | null
}

export const EMPTY_RUN_COST: RunCostStamp = {
  usageDetail: null,
  costBreakdown: null,
  costMicros: null,
  costMinor: null,
  currency: null,
  pricingVersionId: null,
}

export function totalUsage(requests: readonly NormalizedUsage[]): NormalizedUsage | null {
  if (requests.length === 0) return null
  return requests.slice(1).reduce((acc, usage) => addUsage(acc, usage), requests[0])
}

export function priceRequests(requests: readonly NormalizedUsage[], schedule: PriceSchedule | null): RunCostStamp {
  const usage = totalUsage(requests)
  if (!usage) return EMPTY_RUN_COST
  if (!schedule) return { ...EMPTY_RUN_COST, usageDetail: usage }
  const parts: CostBreakdown[] = []
  for (const request of requests) {
    const part = computeCost(request, schedule)
    if (!part) return { ...EMPTY_RUN_COST, usageDetail: usage }
    parts.push(part)
  }
  const breakdown = sumCostBreakdowns(parts)
  if (!breakdown) return { ...EMPTY_RUN_COST, usageDetail: usage }
  return {
    usageDetail: usage,
    costBreakdown: breakdown,
    costMicros: breakdown.totalMicros,
    costMinor: breakdownToMinor(breakdown),
    currency: breakdown.currency,
    pricingVersionId: breakdown.pricingVersionId,
  }
}

export async function computeRunCost(
  em: EntityManager | null,
  input: {
    model: string | null | undefined
    provider?: string | null
    tenantId?: string | null
    organizationId?: string | null
    at?: Date
    requests: readonly NormalizedUsage[]
  },
): Promise<RunCostStamp & { schedule: PriceSchedule | null }> {
  if (input.requests.length === 0) return { ...EMPTY_RUN_COST, schedule: null }
  const lookup = {
    model: input.model,
    provider: input.provider,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    at: input.at,
  }
  const schedule = em ? await resolvePriceSchedule(em, lookup) : resolveStaticPriceSchedule(lookup)
  return { ...priceRequests(input.requests, schedule), schedule }
}
