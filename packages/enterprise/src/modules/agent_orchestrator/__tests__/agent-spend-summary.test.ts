/** @jest-environment node */
import type { AgentWindowMetricsView } from '../components/types'
import { agentSpendFromMetrics, sumSpendByCurrency } from '../backend/agents/agentSpend'

function metrics(overrides: Partial<AgentWindowMetricsView>): AgentWindowMetricsView {
  return {
    agentId: 'agent',
    runsTotal: 1,
    errorRate: 0,
    overrideRate: 0,
    evalPassRate: null,
    avgLatencyMs: null,
    avgCostMinor: null,
    costMinorTotal: 0,
    costMinorByCurrency: {},
    disposedProposals: 0,
    currency: null,
    source: 'live',
    ...overrides,
  }
}

const usd = (costMinor: number) => metrics({ costMinorTotal: costMinor, costMinorByCurrency: { USD: costMinor }, currency: 'USD' })
const eur = (costMinor: number) => metrics({ costMinorTotal: costMinor, costMinorByCurrency: { EUR: costMinor }, currency: 'EUR' })
const mixed = metrics({ costMinorTotal: null, costMinorByCurrency: { USD: 100, EUR: 200 }, currency: null })

describe('agents registry spend card', () => {
  it('sums spend when every agent bills in one currency', () => {
    expect(sumSpendByCurrency([usd(100), usd(230)].map(agentSpendFromMetrics))).toEqual([{ currency: 'USD', costMinor: 330 }])
  })

  it('keeps one total per currency, largest first, never adding across currencies', () => {
    expect(sumSpendByCurrency([usd(100), eur(200)].map(agentSpendFromMetrics))).toEqual([
      { currency: 'EUR', costMinor: 200 },
      { currency: 'USD', costMinor: 100 },
    ])
  })

  it('counts each currency of an agent with mixed-currency runs instead of dropping it', () => {
    expect(sumSpendByCurrency([mixed, usd(150)].map(agentSpendFromMetrics))).toEqual([
      { currency: 'USD', costMinor: 250 },
      { currency: 'EUR', costMinor: 200 },
    ])
  })

  it('falls back to the single-currency total when the per-currency map is absent', () => {
    const legacy = metrics({ costMinorTotal: 150, costMinorByCurrency: undefined, currency: 'USD' })
    expect(sumSpendByCurrency([legacy].map(agentSpendFromMetrics))).toEqual([{ currency: 'USD', costMinor: 150 }])
  })

  it('reports no totals when nothing was spent', () => {
    expect(sumSpendByCurrency([agentSpendFromMetrics(usd(0)), agentSpendFromMetrics(null)])).toEqual([])
  })
})
