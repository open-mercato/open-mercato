import { buildInsightFindings, type InsightMetric } from '../insights'

function metric(overrides: Partial<InsightMetric> & Pick<InsightMetric, 'key'>): InsightMetric {
  return {
    label: `dashboards.widgets.aiInsights.metrics.${overrides.key}`,
    value: 100,
    previousValue: 100,
    deltaPct: 0,
    signal: null,
    ...overrides,
  }
}

describe('buildInsightFindings', () => {
  it('turns XmR signals into process-behaviour findings ranked above shifts', () => {
    const findings = buildInsightFindings([
      metric({ key: 'orders', signal: { status: 'shift', direction: 'down', rule: 'run', periods: 9 } }),
      metric({ key: 'revenue', signal: { status: 'signal', direction: 'up', rule: 'outside-limits', periods: 30 } }),
    ])
    expect(findings.map((finding) => finding.id)).toEqual(['revenue:process_behavior', 'orders:process_behavior'])
    expect(findings[1]).toMatchObject({ detector: 'process_behavior', direction: 'down', periods: 9 })
  })

  it('does not report routine variation', () => {
    expect(buildInsightFindings([
      metric({ key: 'orders', deltaPct: 0.6, signal: { status: 'routine', direction: null, rule: null, periods: 30 } }),
    ])).toEqual([])
  })

  it('falls back to large period-over-period changes when no signal could be computed', () => {
    const findings = buildInsightFindings([
      metric({ key: 'aov', deltaPct: -0.35, signal: null }),
      metric({ key: 'new_customers', deltaPct: 0.05, signal: null }),
    ])
    expect(findings).toEqual([
      expect.objectContaining({ id: 'aov:period_change', detector: 'period_change', direction: 'down', deltaPct: -0.35 }),
    ])
  })
})
