import { KPI_INDICATOR_META, type KpiUnit, type ProcessKpiDefinition, type ProcessValueModel } from './indicators'
import {
  caseDurationMs,
  caseEdits,
  caseMetSla,
  caseMetric,
  CLOSED_STATUSES,
  isWorse,
  percentile,
  ratioParts,
  slowestStage,
  type CaseFact,
  type KpiResult,
} from './engine'

/**
 * Automatic "why" analysis for a process's KPIs. Deterministic and explainable:
 * every insight names the evidence it was derived from (segment, agent, cases)
 * so a reviewer can verify it, and nothing is asked of an LLM.
 */

export type AgentFact = {
  agentId: string
  runs: number
  costMicros: number
  proposals: number
  approvedByHuman: number
  autoApproved: number
  edited: number
  rejected: number
  corrections: number
}

export type CorrectionReason = { reason: string; count: number }

export type InsightSeverity = 'critical' | 'warning' | 'info' | 'positive'

export type InsightMetric = { unit: KpiUnit; value: number; baseline: number | null }

export type KpiInsight = {
  id: string
  kpiId: string | null
  indicator: string | null
  severity: InsightSeverity
  kind:
    | 'segment_driver'
    | 'agent_intervention_driver'
    | 'agent_cost_driver'
    | 'correction_reasons'
    | 'cost_outliers'
    | 'duration_outliers'
    | 'sla_breach_stage'
    | 'trend_shift'
    | 'low_sample'
    | 'value_model_missing'
    | 'unpriced_cases'
  params: Record<string, string | number>
  metric?: InsightMetric
  caseIds?: string[]
}

const MIN_SEGMENT = 3

function caseRef(fact: CaseFact): string {
  return fact.workflowInstanceId ?? fact.id
}
const MAX_SEGMENT_VALUES = 8
const TREND_THRESHOLD = 0.15

function segmentKeysOf(facts: readonly CaseFact[]): Map<string, (fact: CaseFact) => string | null> {
  const keys = new Map<string, (fact: CaseFact) => string | null>()
  keys.set('outcome', (fact) => fact.outcomeType)
  const facetKeys = new Set<string>()
  for (const fact of facts) {
    for (const [key, value] of Object.entries(fact.facets ?? {})) {
      if (key === 'slaDueAt') continue
      if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isInteger(value))) facetKeys.add(key)
    }
  }
  for (const key of facetKeys) {
    keys.set(`facet:${key}`, (fact) => {
      const value = fact.facets?.[key]
      return value == null ? null : String(value)
    })
  }
  return keys
}

type Segment = { dimension: string; value: string; facts: CaseFact[] }

function segmentsOf(facts: readonly CaseFact[]): Segment[] {
  const segments: Segment[] = []
  for (const [dimension, read] of segmentKeysOf(facts)) {
    const groups = new Map<string, CaseFact[]>()
    for (const fact of facts) {
      const value = read(fact)
      if (value == null || value === '') continue
      const list = groups.get(value) ?? []
      list.push(fact)
      groups.set(value, list)
    }
    if (groups.size < 2 || groups.size > MAX_SEGMENT_VALUES) continue
    for (const [value, group] of groups) segments.push({ dimension, value, facts: group })
  }
  const byAgent = new Map<string, CaseFact[]>()
  for (const fact of facts) {
    for (const agentId of fact.agentIds) {
      const list = byAgent.get(agentId) ?? []
      list.push(fact)
      byAgent.set(agentId, list)
    }
  }
  if (byAgent.size >= 2) for (const [value, group] of byAgent) segments.push({ dimension: 'agent', value, facts: group })
  return segments
}

function metricValue(kpi: ProcessKpiDefinition, facts: readonly CaseFact[], valueModel: ProcessValueModel | null, now: Date): { value: number | null; n: number } {
  const metric = caseMetric(kpi, now)
  if (metric.aggregate === 'ratio_of_sums') {
    let numerator = 0
    let denominator = 0
    let n = 0
    for (const fact of facts) {
      const parts = ratioParts(kpi.indicator, fact, valueModel)
      if (!parts) continue
      numerator += parts[0]
      denominator += parts[1]
      n += 1
    }
    return { value: denominator > 0 ? numerator / denominator : null, n }
  }
  const values = facts.map(metric.observe).filter((value): value is number => value != null && Number.isFinite(value))
  if (values.length === 0) return { value: null, n: 0 }
  return { value: values.reduce((sum, value) => sum + value, 0) / values.length, n: values.length }
}

/** The segment whose gap to the rest of the cases explains most of the KPI shortfall. */
const MIN_RELATIVE_GAP = 0.2
const PROPORTION_Z = 1.96

export function isMeaningfulGap(unit: KpiUnit, inside: { value: number; n: number }, outside: { value: number; n: number }): boolean {
  if (unit === 'percent') {
    const pooled = (inside.value * inside.n + outside.value * outside.n) / (inside.n + outside.n)
    const spread = Math.sqrt(pooled * (1 - pooled) * (1 / inside.n + 1 / outside.n))
    if (spread === 0) return inside.value !== outside.value
    return Math.abs(inside.value - outside.value) / spread >= PROPORTION_Z
  }
  const scale = Math.max(Math.abs(outside.value), 1e-9)
  return Math.abs(inside.value - outside.value) / scale >= MIN_RELATIVE_GAP
}

export function findSegmentDriver(
  kpi: ProcessKpiDefinition,
  facts: readonly CaseFact[],
  valueModel: ProcessValueModel | null,
  now: Date,
): { segment: Segment; value: number; rest: number; n: number; impact: number } | null {
  let best: { segment: Segment; value: number; rest: number; n: number; impact: number } | null = null
  for (const segment of segmentsOf(facts)) {
    const inside = metricValue(kpi, segment.facts, valueModel, now)
    const ids = new Set(segment.facts.map((fact) => fact.id))
    const outside = metricValue(kpi, facts.filter((fact) => !ids.has(fact.id)), valueModel, now)
    if (inside.value == null || outside.value == null || inside.n < MIN_SEGMENT || outside.n < MIN_SEGMENT) continue
    if (!isWorse(kpi, inside.value, outside.value)) continue
    if (!isMeaningfulGap(KPI_INDICATOR_META[kpi.indicator].unit, { value: inside.value, n: inside.n }, { value: outside.value, n: outside.n })) continue
    const scale = Math.max(Math.abs(outside.value), 1e-9)
    const impact = (Math.abs(inside.value - outside.value) / scale) * inside.n
    if (!best || impact > best.impact) best = { segment, value: inside.value, rest: outside.value, n: inside.n, impact }
  }
  return best
}

const INTERVENTION_INDICATORS = new Set(['ai_resolution_rate', 'correctness', 'max_user_edits', 'self_service_rate'])

function severityOf(result: KpiResult): InsightSeverity {
  return result.status === 'off_track' ? 'critical' : 'warning'
}

export function buildInsights(input: {
  kpis: readonly ProcessKpiDefinition[]
  results: readonly KpiResult[]
  current: readonly CaseFact[]
  agents: readonly AgentFact[]
  correctionReasons: readonly CorrectionReason[]
  valueModel: ProcessValueModel | null
  now: Date
}): KpiInsight[] {
  const insights: KpiInsight[] = []
  const push = (insight: Omit<KpiInsight, 'id'>) => insights.push({ ...insight, id: `${insight.kind}:${insight.kpiId ?? 'process'}:${insights.length}` })

  for (const result of input.results) {
    const kpi = input.kpis.find((entry) => entry.id === result.id)
    if (!kpi) continue
    const meta = KPI_INDICATOR_META[kpi.indicator]

    if (meta.needsValueModel && (!input.valueModel || input.valueModel.kind === 'none')) {
      push({ kpiId: kpi.id, indicator: kpi.indicator, severity: 'info', kind: 'value_model_missing', params: {} })
      continue
    }
    if (result.sampleSize > 0 && result.sampleSize < 5) {
      push({ kpiId: kpi.id, indicator: kpi.indicator, severity: 'info', kind: 'low_sample', params: { count: result.sampleSize } })
    }
    if (result.value != null && result.previousValue != null && result.previousValue !== 0) {
      const change = (result.value - result.previousValue) / Math.abs(result.previousValue)
      if (Math.abs(change) >= TREND_THRESHOLD) {
        const worse = isWorse(kpi, result.value, result.previousValue)
        push({
          kpiId: kpi.id,
          indicator: kpi.indicator,
          severity: worse ? 'warning' : 'positive',
          kind: 'trend_shift',
          params: { changePct: Math.round(change * 100) },
          metric: { unit: result.unit, value: result.value, baseline: result.previousValue },
        })
      }
    }
    if (result.status !== 'at_risk' && result.status !== 'off_track') continue
    const severity = severityOf(result)

    const driver = findSegmentDriver(kpi, input.current, input.valueModel, input.now)
    if (driver) {
      push({
        kpiId: kpi.id,
        indicator: kpi.indicator,
        severity,
        kind: 'segment_driver',
        params: { dimension: driver.segment.dimension, value: driver.segment.value, count: driver.n },
        metric: { unit: meta.unit === 'ratio' ? 'ratio' : meta.unit, value: driver.value, baseline: driver.rest },
        caseIds: driver.segment.facts.slice(0, 20).map(caseRef),
      })
    }

    if (INTERVENTION_INDICATORS.has(kpi.indicator)) {
      const totalInterventions = input.agents.reduce((sum, agent) => sum + agent.edited + agent.rejected, 0)
      const worst = [...input.agents]
        .filter((agent) => agent.proposals >= MIN_SEGMENT)
        .sort((left, right) => (right.edited + right.rejected) / right.proposals - (left.edited + left.rejected) / left.proposals)[0]
      if (worst && totalInterventions > 0 && worst.edited + worst.rejected > 0) {
        push({
          kpiId: kpi.id,
          indicator: kpi.indicator,
          severity,
          kind: 'agent_intervention_driver',
          params: {
            agentId: worst.agentId,
            edited: worst.edited,
            rejected: worst.rejected,
            proposals: worst.proposals,
            sharePct: Math.round(((worst.edited + worst.rejected) / totalInterventions) * 100),
          },
          metric: { unit: 'percent', value: (worst.edited + worst.rejected) / worst.proposals, baseline: null },
        })
      }
      const reasons = input.correctionReasons.slice(0, 3)
      if (reasons.length > 0) {
        push({
          kpiId: kpi.id,
          indicator: kpi.indicator,
          severity: 'info',
          kind: 'correction_reasons',
          params: Object.fromEntries(reasons.flatMap((entry, index) => [[`reason${index + 1}`, entry.reason], [`count${index + 1}`, entry.count]])),
        })
      }
    }

    if (kpi.indicator === 'cost_per_case' || kpi.indicator === 'value_to_cost') {
      const totalCost = input.agents.reduce((sum, agent) => sum + agent.costMicros, 0)
      const top = [...input.agents].sort((left, right) => right.costMicros - left.costMicros)[0]
      if (top && totalCost > 0) {
        push({
          kpiId: kpi.id,
          indicator: kpi.indicator,
          severity,
          kind: 'agent_cost_driver',
          params: { agentId: top.agentId, sharePct: Math.round((top.costMicros / totalCost) * 100), runs: top.runs },
          metric: { unit: 'micros', value: top.runs > 0 ? top.costMicros / top.runs : 0, baseline: null },
        })
      }
      const costed = input.current.filter((fact) => fact.costMicros != null)
      const sorted = costed.map((fact) => fact.costMicros as number).sort((left, right) => left - right)
      const p90 = percentile(sorted, 0.9)
      if (p90 != null && costed.length >= 5) {
        const outliers = costed.filter((fact) => (fact.costMicros as number) > p90)
        const outlierCost = outliers.reduce((sum, fact) => sum + (fact.costMicros as number), 0)
        const total = sorted.reduce((sum, value) => sum + value, 0)
        if (outliers.length > 0 && total > 0) {
          push({
            kpiId: kpi.id,
            indicator: kpi.indicator,
            severity: 'info',
            kind: 'cost_outliers',
            params: { count: outliers.length, sharePct: Math.round((outlierCost / total) * 100), runs: Math.round(outliers.reduce((sum, fact) => sum + fact.runCount, 0) / outliers.length) },
            metric: { unit: 'micros', value: p90, baseline: null },
            caseIds: outliers.map(caseRef),
          })
        }
      }
    }

    if (kpi.indicator === 'e2e_resolution_time') {
      const durations = input.current.map((fact) => ({ fact, duration: caseDurationMs(fact) })).filter((entry): entry is { fact: CaseFact; duration: number } => entry.duration != null)
      const sorted = durations.map((entry) => entry.duration).sort((left, right) => left - right)
      const p90 = percentile(sorted, 0.9)
      if (p90 != null && durations.length >= 5) {
        const slow = durations.filter((entry) => entry.duration > p90)
        const editsSlow = slow.reduce((sum, entry) => sum + caseEdits(entry.fact), 0) / Math.max(1, slow.length)
        push({
          kpiId: kpi.id,
          indicator: kpi.indicator,
          severity: 'info',
          kind: 'duration_outliers',
          params: { count: slow.length, avgEdits: Math.round(editsSlow * 10) / 10 },
          metric: { unit: 'duration_ms', value: p90, baseline: percentile(sorted, 0.5) },
          caseIds: slow.map((entry) => caseRef(entry.fact)),
        })
      }
    }

    if (kpi.indicator === 'sla_attainment') {
      const breaches = input.current.filter((fact) => caseMetSla(fact, kpi.slaHours, input.now) === false)
      const byStage = new Map<string, number>()
      for (const fact of breaches) {
        const slowest = slowestStage(fact, input.now)
        const stage = slowest
          ? slowest.key
          : CLOSED_STATUSES.has(fact.status) ? `status:${fact.status}` : fact.currentStage ? `stage:${fact.currentStage}` : `status:${fact.status}`
        byStage.set(stage, (byStage.get(stage) ?? 0) + 1)
      }
      const [stage, count] = [...byStage].sort((left, right) => right[1] - left[1])[0] ?? []
      if (stage && count) {
        push({
          kpiId: kpi.id,
          indicator: kpi.indicator,
          severity,
          kind: 'sla_breach_stage',
          params: { stage, count, total: breaches.length },
          caseIds: breaches.map(caseRef).slice(0, 20),
        })
      }
    }
  }

  const unpriced = input.current.filter((fact) => fact.runCount > 0 && fact.costMicros == null).length
  if (unpriced > 0) push({ kpiId: null, indicator: null, severity: 'info', kind: 'unpriced_cases', params: { count: unpriced } })

  const rank: Record<InsightSeverity, number> = { critical: 0, warning: 1, positive: 2, info: 3 }
  const seen = new Set<string>()
  return insights
    .sort((left, right) => rank[left.severity] - rank[right.severity])
    .filter((insight) => {
      const signature = `${insight.kind}|${JSON.stringify(insight.params)}`
      if (seen.has(signature)) return false
      seen.add(signature)
      return true
    })
}
