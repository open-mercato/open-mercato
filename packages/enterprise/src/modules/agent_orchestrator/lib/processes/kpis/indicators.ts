/**
 * Built-in process KPI indicators. Client-safe (no server imports): the
 * definition editor reads this catalog to offer indicators with sensible
 * defaults, and the snapshot service computes them from case facts.
 */

export const KPI_INDICATORS = [
  'sla_attainment',
  'ai_resolution_rate',
  'self_service_rate',
  'e2e_resolution_time',
  'cost_per_case',
  'ai_usage',
  'correctness',
  'max_user_edits',
  'value_to_cost',
] as const
export type KpiIndicator = (typeof KPI_INDICATORS)[number]

export const KPI_STATISTICS = ['avg', 'p50', 'p95'] as const
export type KpiStatistic = (typeof KPI_STATISTICS)[number]

export type KpiUnit = 'percent' | 'duration_ms' | 'micros' | 'count' | 'ratio'
export type KpiDirection = 'max' | 'min'

export type KpiIndicatorMeta = {
  id: KpiIndicator
  unit: KpiUnit
  direction: KpiDirection
  defaultTarget: number
  defaultWarnAt: number
  statistics: readonly KpiStatistic[]
  defaultStatistic: KpiStatistic | null
  usesSlaHours?: boolean
  needsValueModel?: boolean
}

const HOUR = 60 * 60 * 1000

export const KPI_INDICATOR_META: Record<KpiIndicator, KpiIndicatorMeta> = {
  sla_attainment: { id: 'sla_attainment', unit: 'percent', direction: 'max', defaultTarget: 0.95, defaultWarnAt: 0.85, statistics: [], defaultStatistic: null, usesSlaHours: true },
  ai_resolution_rate: { id: 'ai_resolution_rate', unit: 'percent', direction: 'max', defaultTarget: 0.6, defaultWarnAt: 0.45, statistics: [], defaultStatistic: null },
  self_service_rate: { id: 'self_service_rate', unit: 'percent', direction: 'max', defaultTarget: 0.3, defaultWarnAt: 0.2, statistics: [], defaultStatistic: null },
  e2e_resolution_time: { id: 'e2e_resolution_time', unit: 'duration_ms', direction: 'min', defaultTarget: 24 * HOUR, defaultWarnAt: 48 * HOUR, statistics: ['avg', 'p50', 'p95'], defaultStatistic: 'p95' },
  cost_per_case: { id: 'cost_per_case', unit: 'micros', direction: 'min', defaultTarget: 100_000, defaultWarnAt: 200_000, statistics: ['avg', 'p50', 'p95'], defaultStatistic: 'avg' },
  ai_usage: { id: 'ai_usage', unit: 'count', direction: 'min', defaultTarget: 6, defaultWarnAt: 10, statistics: ['avg', 'p50', 'p95'], defaultStatistic: 'avg' },
  correctness: { id: 'correctness', unit: 'percent', direction: 'max', defaultTarget: 0.85, defaultWarnAt: 0.7, statistics: [], defaultStatistic: null },
  max_user_edits: { id: 'max_user_edits', unit: 'count', direction: 'min', defaultTarget: 1, defaultWarnAt: 2, statistics: ['avg', 'p50', 'p95'], defaultStatistic: 'p95' },
  value_to_cost: { id: 'value_to_cost', unit: 'ratio', direction: 'max', defaultTarget: 50, defaultWarnAt: 20, statistics: [], defaultStatistic: null, needsValueModel: true },
}

export const KPI_WINDOWS = ['7d', '30d', '90d'] as const
export type KpiWindow = (typeof KPI_WINDOWS)[number]

export const KPI_WINDOW_DAYS: Record<KpiWindow, number> = { '7d': 7, '30d': 30, '90d': 90 }

export type ProcessKpiDefinition = {
  id: string
  indicator: KpiIndicator
  target: number
  warnAt?: number | null
  direction?: KpiDirection | null
  statistic?: KpiStatistic | null
  slaHours?: number | null
  label?: string | null
}

export const VALUE_MODEL_KINDS = ['none', 'subject_value', 'fixed_per_case', 'percent_of_subject'] as const
export type ValueModelKind = (typeof VALUE_MODEL_KINDS)[number]

export type ProcessValueModel = {
  kind: ValueModelKind
  amountMinor?: number | null
  percent?: number | null
  currency?: string | null
  label?: string | null
}

export function defaultKpi(indicator: KpiIndicator, id: string): ProcessKpiDefinition {
  const meta = KPI_INDICATOR_META[indicator]
  return {
    id,
    indicator,
    target: meta.defaultTarget,
    warnAt: meta.defaultWarnAt,
    statistic: meta.defaultStatistic,
    slaHours: meta.usesSlaHours ? 48 : null,
  }
}
