import type { EntityManager } from '@mikro-orm/postgresql'
import { computeCostStats, mapCostRow } from '../lib/costs/costStats'
import { caseCostPosition, caseValueAtStake } from '../components/processKpis/CaseCostValueCard'
import { relativeChange } from '../components/costs/costStatsView'
import { costStatsQuerySchema } from '../data/validators'

describe('cost statistics', () => {
  it('maps a SQL row into exact per-run, per-case and per-proposal costs', () => {
    const row = mapCostRow(
      { runs: 10, priced_runs: 8, total_micros: '80000', avg_micros: 10000, p50_micros: 9000, p95_micros: 19000, p99_micros: 19800, input_tokens: '5000', output_tokens: 700, proposals: 4, cases: 2 },
      'agent.a',
    )
    expect(row).toMatchObject({ runs: 10, unpricedRuns: 2, totalMicros: 80_000, costPerProposalMicros: 20_000, costPerCaseMicros: 40_000, inputTokens: 5000 })
  })

  it('never divides cost by proposals or cases when nothing was priced or proposed', () => {
    const row = mapCostRow({ runs: 3, priced_runs: 0, total_micros: 0, proposals: 0, cases: 1 }, 'agent.b')
    expect(row.costPerProposalMicros).toBeNull()
    expect(row.costPerCaseMicros).toBeNull()
    expect(mapCostRow({}, 'empty').runs).toBe(0)
  })

  it('validates the query with safe defaults and a fixed group-by vocabulary', () => {
    expect(costStatsQuerySchema.parse({})).toEqual({ window: '30d', groupBy: 'agent' })
    expect(costStatsQuerySchema.safeParse({ groupBy: 'ar.agent_id; drop table agent_runs' }).success).toBe(false)
    expect(costStatsQuerySchema.safeParse({ processDefinitionId: 'not-a-uuid' }).success).toBe(false)
  })

  it('joins proposals and process instances on the run organization, not only its tenant', async () => {
    const statements: string[] = []
    const em = {
      getConnection: () => ({
        execute: async (sql: string) => {
          statements.push(sql)
          return []
        },
      }),
    } as unknown as EntityManager
    await computeCostStats(
      em,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      { window: '30d', groupBy: 'agent' },
      new Date('2026-12-16T00:00:00Z'),
    )
    const costQueries = statements.filter((sql) => sql.includes('from agent_runs ar'))
    expect(costQueries).toHaveLength(3)
    for (const sql of costQueries) {
      const compact = sql.replace(/\s+/g, ' ')
      expect(compact).toContain('pi.tenant_id = ar.tenant_id and pi.organization_id = ar.organization_id')
      expect(compact).toContain('ap.tenant_id = ar.tenant_id and ap.organization_id = ar.organization_id')
    }
  })

  it('compares against the previous period only when there is one', () => {
    expect(relativeChange(120, 100)).toBeCloseTo(0.2)
    expect(relativeChange(120, 0)).toBeNull()
    expect(relativeChange(null, 100)).toBeNull()
  })
})

describe('case cost and value', () => {
  it('places a case against the process p50 and p95', () => {
    expect(caseCostPosition(30_000, 38_000, 45_000)).toBe('below_median')
    expect(caseCostPosition(40_000, 38_000, 45_000)).toBe('above_median')
    expect(caseCostPosition(60_000, 38_000, 45_000)).toBe('outlier')
    expect(caseCostPosition(null, 38_000, 45_000)).toBeNull()
  })

  it('values a case with the process value model', () => {
    expect(caseValueAtStake({ kind: 'subject_value' }, 23_520)).toBe(23_520)
    expect(caseValueAtStake({ kind: 'percent_of_subject', percent: 10 }, 23_520)).toBe(2_352)
    expect(caseValueAtStake({ kind: 'fixed_per_case', amountMinor: 5_000 }, null)).toBe(5_000)
    expect(caseValueAtStake({ kind: 'none' }, 23_520)).toBeNull()
    expect(caseValueAtStake(null, 23_520)).toBeNull()
  })
})
