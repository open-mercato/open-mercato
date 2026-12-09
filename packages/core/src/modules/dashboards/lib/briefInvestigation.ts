import { z } from 'zod'
import type { InsightMetric } from './insights'
import { getKpiAutoGranularity, type KpiKey, type KpiRangeInput } from './kpiRequests'
import type { GenerativeSpec } from './generative/catalog'

const metricKeys = ['revenue', 'orders', 'aov', 'new_customers'] as const
const factSchema = z.object({
  key: z.enum(metricKeys),
  value: z.number().finite(),
  previousValue: z.number().finite().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
})
export const investigationSchema = z.object({
  focus: z.enum(metricKeys),
  from: z.string().date(),
  to: z.string().date(),
  compare: z.enum(['previous_period', 'previous_year', 'none']),
  facts: z.array(factSchema).min(1).max(4),
}).refine((value) => value.from <= value.to && value.facts.some((fact) => fact.key === value.focus)
  && new Set(value.facts.map((fact) => fact.key)).size === value.facts.length)

export type BriefInvestigation = z.infer<typeof investigationSchema>

export function captureInvestigation(focus: KpiKey, range: KpiRangeInput, metrics: InsightMetric[]): BriefInvestigation {
  const relevant = metrics.filter(({ key }) => focus === 'revenue' ? key !== 'new_customers' : key === focus)
  return { focus, ...range, facts: relevant.map(({ key, value, previousValue, currency }) => ({ key, value, previousValue, currency: key === 'revenue' || key === 'aov' ? currency ?? null : null })) }
}

export function classifyRevenue(context: BriefInvestigation): 'orders' | 'aov' | 'both' | 'insufficient' | 'noDrop' {
  const revenue = context.facts.find((fact) => fact.key === 'revenue')
  const orders = context.facts.find((fact) => fact.key === 'orders')
  const aov = context.facts.find((fact) => fact.key === 'aov')
  if (context.compare === 'none' || revenue?.previousValue == null || !revenue.currency || revenue.previousValue <= 0) return 'insufficient'
  if (revenue.value >= revenue.previousValue) return 'noDrop'
  if (orders?.previousValue == null || orders.previousValue <= 0) return 'insufficient'
  if (orders.value === 0 && revenue.value === 0) return 'orders'
  if (aov?.previousValue == null || aov.currency !== revenue.currency || aov.previousValue <= 0) return 'insufficient'
  const fewer = orders.value < orders.previousValue
  const smaller = aov.value < aov.previousValue
  if (fewer && smaller) return 'both'
  if (fewer) return 'orders'
  if (smaller) return 'aov'
  return 'insufficient'
}

export function investigationOrder(context: BriefInvestigation): KpiKey[] {
  if (context.focus !== 'revenue') return [context.focus]
  switch (classifyRevenue(context)) {
    case 'orders': return ['orders', 'revenue', 'aov']
    case 'aov': return ['aov', 'revenue', 'orders']
    case 'both': return ['orders', 'aov', 'revenue']
    default: return ['revenue']
  }
}

const queries = {
  revenue: { entityType: 'sales:orders', metricField: 'grandTotalGrossAmount', aggregate: 'sum', groupByField: 'placedAt' },
  aov: { entityType: 'sales:orders', metricField: 'grandTotalGrossAmount', aggregate: 'avg', groupByField: 'placedAt' },
  orders: { entityType: 'sales:orders', metricField: 'id', aggregate: 'count', groupByField: 'placedAt' },
  new_customers: { entityType: 'customers:entities', metricField: 'id', aggregate: 'count', groupByField: 'createdAt' },
} as const

export function investigationEntity(key: KpiKey) {
  return queries[key].entityType
}

/** The query behind a fact, so a tile can share its icon with the chart of the same metric. */
export function investigationQuery(key: KpiKey) {
  return queries[key]
}

export function buildInvestigationSpec(context: BriefInvestigation, label: (key: KpiKey) => string): GenerativeSpec {
  const keys = investigationOrder(context).filter((key) => context.facts.some((fact) => fact.key === key))
  const sideBySide = keys.length > 1
  const elements: GenerativeSpec['elements'] = { root: { type: 'Section', props: { title: label(context.focus) }, children: sideBySide ? ['grid'] : keys } }
  if (sideBySide) elements.grid = { type: 'Grid', props: { columns: keys.length }, children: keys }
  for (const key of keys) {
    elements[key] = { type: 'Chart', props: { title: label(key), kind: 'line', query: { ...queries[key], granularity: getKpiAutoGranularity(context) } }, children: [] }
  }
  return { root: 'root', elements }
}

export function asksAboutDrop(goal: string): boolean {
  return /spad(?:ek|ku|ł|a)|spadki|zmala|declin|drop|decreas|fell|caída|baj[oó]|rückgang|gesunken|하락|감소/iu.test(goal)
}

export function asksForOrders(goal: string): boolean {
  return /(?:któr|pokaz|pokaż|wymień).*zamówie|(?:which|show|list).*orders|(?:welche|zeige).*bestellungen|(?:qué|cuáles|muestra).*pedidos|(?:어떤|무슨).*주문/iu.test(goal)
}

export function placedOrdersHref(range: Pick<KpiRangeInput, 'from' | 'to'>): string {
  return '/backend/sales/orders?' + new URLSearchParams({ placedAtFrom: range.from, placedAtTo: range.to }).toString()
}
