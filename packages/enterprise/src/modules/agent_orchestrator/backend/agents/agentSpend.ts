import type { AgentWindowMetricsView } from '../../components/types'

export type AgentSpendRow = {
  costByCurrency: Record<string, number>
  costMixed: boolean
}

export type CurrencyTotal = { currency: string; costMinor: number }

export function agentSpendFromMetrics(metrics: AgentWindowMetricsView | null): AgentSpendRow {
  if (!metrics) return { costByCurrency: {}, costMixed: false }
  const byCurrency = metrics.costMinorByCurrency ?? {}
  if (Object.keys(byCurrency).length > 0) {
    return { costByCurrency: byCurrency, costMixed: metrics.costMinorTotal === null }
  }
  if (metrics.costMinorTotal != null && metrics.currency) {
    return { costByCurrency: { [metrics.currency]: metrics.costMinorTotal }, costMixed: false }
  }
  return { costByCurrency: {}, costMixed: false }
}

export function sumSpendByCurrency(rows: ReadonlyArray<AgentSpendRow>): CurrencyTotal[] {
  const totals = new Map<string, number>()
  for (const row of rows) {
    for (const [currency, costMinor] of Object.entries(row.costByCurrency)) {
      if (!Number.isFinite(costMinor) || costMinor <= 0) continue
      totals.set(currency, (totals.get(currency) ?? 0) + costMinor)
    }
  }
  return Array.from(totals, ([currency, costMinor]) => ({ currency, costMinor })).sort(
    (left, right) => right.costMinor - left.costMinor || left.currency.localeCompare(right.currency),
  )
}
