import {
  KPI_INDICATOR_META,
  type KpiDirection,
  type KpiIndicator,
  type KpiStatistic,
  type KpiUnit,
  type ProcessKpiDefinition,
  type ProcessValueModel,
} from './indicators'

/**
 * Pure KPI computation over per-case facts. Every indicator is defined as a
 * per-case metric plus an aggregation, so the same definition drives the KPI
 * value, its trend, its sparkline and the "why" segmentation in insights.
 */

export const COMPLETED_STATUSES = new Set(['completed', 'auto_completed'])
export const CLOSED_STATUSES = new Set(['completed', 'auto_completed', 'failed', 'cancelled'])

export type CaseFact = {
  id: string
  workflowInstanceId: string | null
  status: string
  subjectLabel: string | null
  subjectTitle: string | null
  outcomeType: string | null
  currentStage: string | null
  createdAt: Date
  openedAt: Date | null
  completedAt: Date | null
  costMicros: number | null
  runCount: number
  tokens: number
  subjectValueMinor: number | null
  currency: string | null
  facets: Record<string, unknown> | null
  proposals: number
  approvedByHuman: number
  autoApproved: number
  edited: number
  rejected: number
  pending: number
  corrections: number
  agentIds: string[]
  milestones?: Array<{ key: string; at: Date }>
}

export type KpiStatus = 'on_track' | 'at_risk' | 'off_track' | 'no_data'

export type KpiResult = {
  id: string
  indicator: KpiIndicator
  label: string | null
  unit: KpiUnit
  direction: KpiDirection
  statistic: KpiStatistic | null
  target: number
  warnAt: number
  value: number | null
  previousValue: number | null
  sampleSize: number
  status: KpiStatus
  series: Array<{ at: string; value: number | null }>
}

const HOUR = 60 * 60 * 1000

export function isCompleted(fact: CaseFact): boolean {
  return COMPLETED_STATUSES.has(fact.status)
}

function startOf(fact: CaseFact): Date {
  return fact.openedAt ?? fact.createdAt
}

export function caseDurationMs(fact: CaseFact): number | null {
  if (!fact.completedAt || !isCompleted(fact)) return null
  return Math.max(0, fact.completedAt.getTime() - startOf(fact).getTime())
}

export const CASE_TAIL_STAGE = '__tail'

export function slowestStage(fact: CaseFact, now: Date): { key: string; durationMs: number } | null {
  const reached = [...(fact.milestones ?? [])].filter((entry) => !Number.isNaN(entry.at.getTime())).sort((left, right) => left.at.getTime() - right.at.getTime())
  const start = fact.openedAt ?? fact.createdAt
  const end = fact.completedAt ?? now
  let best: { key: string; durationMs: number } | null = null
  let cursor = start.getTime()
  for (const entry of reached) {
    const durationMs = entry.at.getTime() - cursor
    if (!best || durationMs > best.durationMs) best = { key: entry.key, durationMs }
    cursor = Math.max(cursor, entry.at.getTime())
  }
  const tail = end.getTime() - cursor
  const tailKey = fact.completedAt ? CASE_TAIL_STAGE : fact.currentStage ?? CASE_TAIL_STAGE
  if (!best || tail > best.durationMs) best = { key: tailKey, durationMs: tail }
  return best.durationMs > 0 ? best : null
}

export function caseEdits(fact: CaseFact): number {
  return Math.max(fact.corrections, fact.edited)
}

export function humanDispositions(fact: CaseFact): number {
  return fact.approvedByHuman + fact.edited + fact.rejected
}

export function caseResolvedByAi(fact: CaseFact): boolean {
  return fact.proposals > 0 && fact.edited === 0 && fact.rejected === 0 && fact.corrections === 0
}

function slaDueAt(fact: CaseFact, slaHours: number | null | undefined): Date | null {
  const raw = fact.facets?.slaDueAt
  if (typeof raw === 'string') {
    const parsed = new Date(raw)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  if (slaHours && slaHours > 0) return new Date(startOf(fact).getTime() + slaHours * HOUR)
  return null
}

/** Whether a case met its SLA; null when it cannot be judged yet. */
export function caseMetSla(fact: CaseFact, slaHours: number | null | undefined, now: Date): boolean | null {
  const due = slaDueAt(fact, slaHours)
  if (!due) return null
  if (fact.completedAt && CLOSED_STATUSES.has(fact.status)) return fact.completedAt.getTime() <= due.getTime()
  return now.getTime() > due.getTime() ? false : null
}

export function caseValueMinor(fact: CaseFact, model: ProcessValueModel | null | undefined): number | null {
  if (!model || model.kind === 'none' || !isCompleted(fact)) return null
  if (model.kind === 'fixed_per_case') return model.amountMinor ?? null
  if (fact.subjectValueMinor == null) return null
  if (model.kind === 'subject_value') return fact.subjectValueMinor
  if (model.kind === 'percent_of_subject') return Math.round((fact.subjectValueMinor * (model.percent ?? 0)) / 100)
  return null
}

export type CaseMetric = {
  /** Per-case observation, or null when the case does not count for the indicator. */
  observe: (fact: CaseFact) => number | null
  /** How observations aggregate into the KPI value. */
  aggregate: 'mean' | 'statistic' | 'ratio_of_sums'
}

/**
 * The per-case metric behind an indicator. `ratio_of_sums` indicators
 * (correctness, value ÷ cost) also expose numerator/denominator via
 * `ratioParts` so segments are weighted correctly.
 */
export function caseMetric(kpi: Pick<ProcessKpiDefinition, 'indicator' | 'slaHours'>, now: Date): CaseMetric {
  switch (kpi.indicator) {
    case 'sla_attainment':
      return { aggregate: 'mean', observe: (fact) => { const met = caseMetSla(fact, kpi.slaHours, now); return met == null ? null : met ? 1 : 0 } }
    case 'ai_resolution_rate':
      return { aggregate: 'mean', observe: (fact) => (isCompleted(fact) ? (caseResolvedByAi(fact) ? 1 : 0) : null) }
    case 'self_service_rate':
      return { aggregate: 'mean', observe: (fact) => (isCompleted(fact) ? (humanDispositions(fact) === 0 ? 1 : 0) : null) }
    case 'e2e_resolution_time':
      return { aggregate: 'statistic', observe: caseDurationMs }
    case 'cost_per_case':
      return { aggregate: 'statistic', observe: (fact) => (CLOSED_STATUSES.has(fact.status) || fact.costMicros != null ? fact.costMicros : null) }
    case 'ai_usage':
      return { aggregate: 'statistic', observe: (fact) => (CLOSED_STATUSES.has(fact.status) ? fact.runCount : null) }
    case 'max_user_edits':
      return { aggregate: 'statistic', observe: (fact) => (CLOSED_STATUSES.has(fact.status) ? caseEdits(fact) : null) }
    case 'correctness':
      return { aggregate: 'ratio_of_sums', observe: (fact) => { const parts = ratioParts('correctness', fact, null); return parts && parts[1] > 0 ? parts[0] / parts[1] : null } }
    case 'value_to_cost':
      return { aggregate: 'ratio_of_sums', observe: () => null }
  }
}

export function ratioParts(indicator: KpiIndicator, fact: CaseFact, valueModel: ProcessValueModel | null): [number, number] | null {
  if (indicator === 'correctness') {
    const disposed = fact.approvedByHuman + fact.autoApproved + fact.edited + fact.rejected
    if (disposed === 0) return null
    return [fact.approvedByHuman + fact.autoApproved, disposed]
  }
  if (indicator === 'value_to_cost') {
    const value = caseValueMinor(fact, valueModel)
    if (value == null || fact.costMicros == null || fact.costMicros <= 0) return null
    return [value * 10_000, fact.costMicros]
  }
  return null
}

export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]
  const rank = (sorted.length - 1) * p
  const low = Math.floor(rank)
  const high = Math.ceil(rank)
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low)
}

export function summarize(values: readonly number[], statistic: KpiStatistic): number | null {
  if (values.length === 0) return null
  if (statistic === 'avg') return values.reduce((sum, value) => sum + value, 0) / values.length
  const sorted = [...values].sort((left, right) => left - right)
  return percentile(sorted, statistic === 'p50' ? 0.5 : 0.95)
}

export function computeIndicator(
  kpi: ProcessKpiDefinition,
  facts: readonly CaseFact[],
  valueModel: ProcessValueModel | null,
  now: Date,
): { value: number | null; sampleSize: number } {
  const meta = KPI_INDICATOR_META[kpi.indicator]
  const metric = caseMetric(kpi, now)
  if (metric.aggregate === 'ratio_of_sums') {
    let numerator = 0
    let denominator = 0
    let sampleSize = 0
    for (const fact of facts) {
      const parts = ratioParts(kpi.indicator, fact, valueModel)
      if (!parts) continue
      numerator += parts[0]
      denominator += parts[1]
      sampleSize += 1
    }
    return { value: denominator > 0 ? numerator / denominator : null, sampleSize }
  }
  const values = facts.map(metric.observe).filter((value): value is number => value != null && Number.isFinite(value))
  if (metric.aggregate === 'mean') return { value: summarize(values, 'avg'), sampleSize: values.length }
  return { value: summarize(values, kpi.statistic ?? meta.defaultStatistic ?? 'avg'), sampleSize: values.length }
}

export function resolveWarnAt(kpi: ProcessKpiDefinition): number {
  if (kpi.warnAt != null && Number.isFinite(kpi.warnAt)) return kpi.warnAt
  const direction = kpi.direction ?? KPI_INDICATOR_META[kpi.indicator].direction
  return direction === 'max' ? kpi.target * 0.85 : kpi.target * 1.25
}

export function kpiStatus(kpi: ProcessKpiDefinition, value: number | null): KpiStatus {
  if (value == null) return 'no_data'
  const direction = kpi.direction ?? KPI_INDICATOR_META[kpi.indicator].direction
  const warnAt = resolveWarnAt(kpi)
  if (direction === 'max') {
    if (value >= kpi.target) return 'on_track'
    return value >= warnAt ? 'at_risk' : 'off_track'
  }
  if (value <= kpi.target) return 'on_track'
  return value <= warnAt ? 'at_risk' : 'off_track'
}

/** Is `value` worse than `baseline` for this KPI's direction? */
export function isWorse(kpi: ProcessKpiDefinition, value: number, baseline: number): boolean {
  const direction = kpi.direction ?? KPI_INDICATOR_META[kpi.indicator].direction
  return direction === 'max' ? value < baseline : value > baseline
}

export type SeriesBucket = { start: Date; end: Date }

export function seriesBuckets(from: Date, to: Date, count = 12): SeriesBucket[] {
  const span = to.getTime() - from.getTime()
  const size = span / count
  return Array.from({ length: count }, (_, index) => ({
    start: new Date(from.getTime() + size * index),
    end: new Date(from.getTime() + size * (index + 1)),
  }))
}

export function computeKpis(input: {
  kpis: readonly ProcessKpiDefinition[]
  current: readonly CaseFact[]
  previous: readonly CaseFact[]
  valueModel: ProcessValueModel | null
  from: Date
  to: Date
  now: Date
}): KpiResult[] {
  const buckets = seriesBuckets(input.from, input.to)
  return input.kpis.map((kpi) => {
    const meta = KPI_INDICATOR_META[kpi.indicator]
    const { value, sampleSize } = computeIndicator(kpi, input.current, input.valueModel, input.now)
    const previous = computeIndicator(kpi, input.previous, input.valueModel, input.now)
    const series = buckets.map((bucket) => {
      const inBucket = input.current.filter((fact) => fact.createdAt >= bucket.start && fact.createdAt < bucket.end)
      return { at: bucket.start.toISOString(), value: computeIndicator(kpi, inBucket, input.valueModel, input.now).value }
    })
    return {
      id: kpi.id,
      indicator: kpi.indicator,
      label: kpi.label ?? null,
      unit: meta.unit,
      direction: kpi.direction ?? meta.direction,
      statistic: meta.statistics.length ? kpi.statistic ?? meta.defaultStatistic : null,
      target: kpi.target,
      warnAt: resolveWarnAt(kpi),
      value,
      previousValue: previous.value,
      sampleSize,
      status: kpiStatus(kpi, value),
      series,
    }
  })
}

export type ValueVsCost = {
  cases: number
  completed: number
  open: number
  failed: number
  currency: string
  valueLabel: string | null
  totalValueMinor: number | null
  totalCostMicros: number
  avgCostMicros: number | null
  p50CostMicros: number | null
  p95CostMicros: number | null
  pricedCases: number
  roi: number | null
  unpricedCases: number
}

export function computeValueVsCost(facts: readonly CaseFact[], valueModel: ProcessValueModel | null): ValueVsCost {
  const costs = facts.map((fact) => fact.costMicros).filter((cost): cost is number => cost != null)
  const sortedCosts = [...costs].sort((left, right) => left - right)
  const totalCostMicros = costs.reduce((sum, cost) => sum + cost, 0)
  let totalValueMinor: number | null = null
  if (valueModel && valueModel.kind !== 'none') {
    totalValueMinor = 0
    for (const fact of facts) totalValueMinor += caseValueMinor(fact, valueModel) ?? 0
  }
  const currency = valueModel?.currency ?? facts.find((fact) => fact.currency)?.currency ?? 'USD'
  return {
    cases: facts.length,
    completed: facts.filter(isCompleted).length,
    open: facts.filter((fact) => !CLOSED_STATUSES.has(fact.status)).length,
    failed: facts.filter((fact) => fact.status === 'failed').length,
    currency,
    valueLabel: valueModel?.label ?? null,
    totalValueMinor,
    totalCostMicros,
    avgCostMicros: costs.length ? totalCostMicros / costs.length : null,
    p50CostMicros: percentile(sortedCosts, 0.5),
    p95CostMicros: percentile(sortedCosts, 0.95),
    pricedCases: costs.length,
    roi: totalValueMinor != null && totalCostMicros > 0 ? (totalValueMinor * 10_000) / totalCostMicros : null,
    unpricedCases: facts.filter((fact) => fact.runCount > 0 && fact.costMicros == null).length,
  }
}
