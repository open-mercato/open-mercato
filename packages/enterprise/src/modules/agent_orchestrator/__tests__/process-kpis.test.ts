import { CASE_TAIL_STAGE, computeIndicator, computeKpis, computeValueVsCost, kpiStatus, slowestStage, type CaseFact } from '../lib/processes/kpis/engine'
import { buildInsights, findSegmentDriver, isMeaningfulGap } from '../lib/processes/kpis/insights'
import { defaultKpi, type ProcessKpiDefinition } from '../lib/processes/kpis/indicators'
import { processKpisSchema, processValueModelSchema } from '../data/validators'

const now = new Date('2026-12-10T12:00:00.000Z')
const HOUR = 60 * 60 * 1000

function fact(partial: Partial<CaseFact> & { id: string }): CaseFact {
  return {
    workflowInstanceId: partial.id,
    status: 'completed',
    subjectLabel: null,
    subjectTitle: null,
    outcomeType: 'approved',
    currentStage: null,
    createdAt: new Date('2026-12-05T08:00:00.000Z'),
    openedAt: new Date('2026-12-05T08:00:00.000Z'),
    completedAt: new Date('2026-12-05T20:00:00.000Z'),
    costMicros: 20_000,
    runCount: 4,
    tokens: 10_000,
    subjectValueMinor: 100_000,
    currency: 'USD',
    facets: null,
    proposals: 1,
    approvedByHuman: 1,
    autoApproved: 0,
    edited: 0,
    rejected: 0,
    pending: 0,
    corrections: 0,
    agentIds: ['claims.claim_decider'],
    ...partial,
  }
}

const kpi = (indicator: ProcessKpiDefinition['indicator'], extra: Partial<ProcessKpiDefinition> = {}): ProcessKpiDefinition => ({ ...defaultKpi(indicator, indicator), ...extra })

describe('process KPI engine', () => {
  it('counts a case as AI-resolved only when its proposals were accepted unchanged', () => {
    const facts = [fact({ id: 'a' }), fact({ id: 'b', edited: 1, corrections: 1 }), fact({ id: 'c', status: 'running', completedAt: null })]
    expect(computeIndicator(kpi('ai_resolution_rate'), facts, null, now)).toEqual({ value: 0.5, sampleSize: 2 })
  })

  it('self-service means no human disposition at all', () => {
    const facts = [fact({ id: 'a', approvedByHuman: 0, autoApproved: 1 }), fact({ id: 'b' })]
    expect(computeIndicator(kpi('self_service_rate'), facts, null, now).value).toBe(0.5)
  })

  it('judges SLA from slaDueAt or slaHours and treats an overdue open case as a breach', () => {
    const facts = [
      fact({ id: 'fast' }),
      fact({ id: 'late', completedAt: new Date('2026-12-08T08:00:00.000Z') }),
      fact({ id: 'open-overdue', status: 'waiting_on_you', completedAt: null, openedAt: new Date('2026-12-01T00:00:00.000Z') }),
      fact({ id: 'open-young', status: 'running', completedAt: null, openedAt: new Date(now.getTime() - HOUR) }),
    ]
    expect(computeIndicator(kpi('sla_attainment', { slaHours: 24 }), facts, null, now)).toEqual({ value: 1 / 3, sampleSize: 3 })
  })

  it('takes the requested statistic for duration and cost', () => {
    const facts = [10, 20, 30, 40, 1000].map((cost, index) => fact({ id: String(index), costMicros: cost }))
    expect(computeIndicator(kpi('cost_per_case', { statistic: 'p50' }), facts, null, now).value).toBe(30)
    expect(computeIndicator(kpi('cost_per_case', { statistic: 'avg' }), facts, null, now).value).toBe(220)
  })

  it('computes value ÷ AI cost from the value model', () => {
    const facts = [fact({ id: 'a', costMicros: 50_000, subjectValueMinor: 10_000 })]
    const value = computeIndicator(kpi('value_to_cost'), facts, { kind: 'percent_of_subject', percent: 50 }, now).value
    expect(value).toBe((5_000 * 10_000) / 50_000)
  })

  it('maps value against target and warning threshold per direction', () => {
    expect(kpiStatus(kpi('ai_resolution_rate', { target: 0.6, warnAt: 0.45 }), 0.5)).toBe('at_risk')
    expect(kpiStatus(kpi('ai_resolution_rate', { target: 0.6, warnAt: 0.45 }), 0.3)).toBe('off_track')
    expect(kpiStatus(kpi('cost_per_case', { target: 100, warnAt: 200 }), 150)).toBe('at_risk')
    expect(kpiStatus(kpi('cost_per_case', { target: 100, warnAt: 200 }), null)).toBe('no_data')
  })

  it('reports the previous window and a sparkline series', () => {
    const [result] = computeKpis({
      kpis: [kpi('ai_resolution_rate')],
      current: [fact({ id: 'a' })],
      previous: [fact({ id: 'p', edited: 1 })],
      valueModel: null,
      from: new Date('2026-12-03T12:00:00.000Z'),
      to: now,
      now,
    })
    expect(result).toMatchObject({ value: 1, previousValue: 0, status: 'on_track' })
    expect(result.series).toHaveLength(12)
  })

  it('summarizes value against cost with cost percentiles', () => {
    const card = computeValueVsCost([fact({ id: 'a', costMicros: 10_000 }), fact({ id: 'b', costMicros: 30_000 })], { kind: 'subject_value' })
    expect(card).toMatchObject({ cases: 2, completed: 2, totalCostMicros: 40_000, totalValueMinor: 200_000, p50CostMicros: 20_000 })
    expect(card.roi).toBe((200_000 * 10_000) / 40_000)
  })
})

describe('process KPI insights', () => {
  const facts = [
    ...['1', '2', '3', '4'].map((id) => fact({ id: `boiler-${id}`, facets: { category: 'boiler' }, edited: 1, corrections: 1 })),
    ...['1', '2', '3', '4', '5'].map((id) => fact({ id: `pump-${id}`, facets: { category: 'pump' } })),
  ]

  it('finds the case segment that drags a KPI down', () => {
    const driver = findSegmentDriver(kpi('ai_resolution_rate'), facts, null, now)
    expect(driver).toMatchObject({ value: 0, rest: 1, n: 4 })
    expect(driver?.segment).toMatchObject({ dimension: 'facet:category', value: 'boiler' })
  })

  it('ignores a segment gap that is within noise', () => {
    expect(isMeaningfulGap('percent', { value: 0.64, n: 33 }, { value: 0.73, n: 30 })).toBe(false)
    expect(isMeaningfulGap('percent', { value: 0.3, n: 16 }, { value: 0.8, n: 47 })).toBe(true)
    expect(isMeaningfulGap('duration_ms', { value: 11, n: 5 }, { value: 10, n: 5 })).toBe(false)
  })

  it('explains an off-track KPI with the segment, the intervening agent and the correction reasons', () => {
    const kpis = [kpi('ai_resolution_rate', { target: 0.8, warnAt: 0.7 })]
    const results = computeKpis({ kpis, current: facts, previous: [], valueModel: null, from: new Date('2026-12-03T00:00:00.000Z'), to: now, now })
    const insights = buildInsights({
      kpis,
      results,
      current: facts,
      agents: [{ agentId: 'claims.claim_decider', runs: 9, costMicros: 90_000, proposals: 9, approvedByHuman: 5, autoApproved: 0, edited: 4, rejected: 0, corrections: 4 }],
      correctionReasons: [{ reason: 'Wrong part number', count: 3 }],
      valueModel: null,
      now,
    })
    expect(results[0].status).toBe('off_track')
    expect(insights.map((insight) => insight.kind)).toEqual(expect.arrayContaining(['segment_driver', 'agent_intervention_driver', 'correction_reasons']))
    expect(insights[0].severity).toBe('critical')
  })

  it('attributes an SLA breach to the stage where the case lost the most time', () => {
    const opened = new Date('2026-12-01T08:00:00.000Z')
    const at = (hours: number) => new Date(opened.getTime() + hours * HOUR)
    const slow = (id: string) => fact({
      id,
      openedAt: opened,
      createdAt: opened,
      completedAt: at(70),
      milestones: [{ key: 'analysis', at: at(1) }, { key: 'decision', at: at(60) }, { key: 'communication', at: at(68) }],
    })
    expect(slowestStage(slow('x'), now)).toEqual({ key: 'decision', durationMs: 59 * HOUR })
    expect(slowestStage(fact({ id: 'y', milestones: [{ key: 'analysis', at: new Date('2026-12-05T09:00:00.000Z') }] }), now)?.key).toBe(CASE_TAIL_STAGE)
    const kpis = [kpi('sla_attainment', { slaHours: 48 })]
    const current = [slow('s1'), slow('s2'), fact({ id: 'ok' })]
    const results = computeKpis({ kpis, current, previous: [], valueModel: null, from: new Date('2026-11-20T00:00:00.000Z'), to: now, now })
    const insights = buildInsights({ kpis, results, current, agents: [], correctionReasons: [], valueModel: null, now })
    expect(insights.find((insight) => insight.kind === 'sla_breach_stage')?.params).toMatchObject({ stage: 'decision', count: 2, total: 2 })
  })

  it('asks for a value model before computing value ÷ cost', () => {
    const kpis = [kpi('value_to_cost')]
    const results = computeKpis({ kpis, current: facts, previous: [], valueModel: null, from: new Date('2026-12-03T00:00:00.000Z'), to: now, now })
    const insights = buildInsights({ kpis, results, current: facts, agents: [], correctionReasons: [], valueModel: null, now })
    expect(insights.map((insight) => insight.kind)).toContain('value_model_missing')
  })
})

describe('process KPI validators', () => {
  it('rejects duplicate KPI ids and unknown indicators', () => {
    expect(processKpisSchema.safeParse([defaultKpi('cost_per_case', 'x'), defaultKpi('ai_usage', 'x')]).success).toBe(false)
    expect(processKpisSchema.safeParse([{ id: 'x', indicator: 'nope', target: 1 }]).success).toBe(false)
  })

  it('requires the amount or percent the value model kind needs', () => {
    expect(processValueModelSchema.safeParse({ kind: 'fixed_per_case' }).success).toBe(false)
    expect(processValueModelSchema.safeParse({ kind: 'percent_of_subject', percent: 20, currency: 'pln' }).data?.currency).toBe('PLN')
  })
})
