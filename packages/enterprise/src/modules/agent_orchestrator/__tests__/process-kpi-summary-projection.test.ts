/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/customFieldValues'),
  resolveTenantEncryptionService: () => null,
}))

import { attachKpiSummaryProjection } from '../api/processes/route'
import { KPI_CASE_ROW_CAP, loadCaseFactsByDefinition } from '../lib/processes/kpis/snapshotService'
import { defaultKpi } from '../lib/processes/kpis/indicators'

const scope = { tenantId: 't-1', organizationId: 'o-1' }
const now = new Date('2026-12-10T12:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

type Row = Record<string, unknown>

function caseRow(definitionId: string, bucket: 'current' | 'previous', rank: number, partial: Row = {}): Row {
  const createdAt = new Date(now.getTime() - (bucket === 'current' ? 1 : 31) * DAY - rank * 60_000)
  return {
    process_definition_id: definitionId,
    bucket,
    rn: String(rank),
    id: `${definitionId}-${bucket}-${rank}`,
    workflow_instance_id: `${definitionId}-${bucket}-${rank}-wf`,
    status: 'completed',
    subject_label: null,
    subject_title: null,
    outcome_type: null,
    current_stage: null,
    created_at: createdAt,
    opened_at: createdAt,
    completed_at: new Date(createdAt.getTime() + 60_000),
    cost_micros: '20000',
    cost_minor: null,
    run_count: 1,
    tokens: '100',
    subject_value_minor: null,
    currency: 'USD',
    subject_facets: null,
    agent_ids: [],
    proposals: 1,
    approved_human: 1,
    auto_approved: 0,
    edited: 0,
    rejected: 0,
    pending: 0,
    corrections: 0,
    milestones: null,
    ...partial,
  }
}

function fakeEm(rows: Row[] | (() => never)) {
  const execute = jest.fn(async (_sql: string, _params: unknown[]) => (typeof rows === 'function' ? rows() : rows))
  const em = { getConnection: () => ({ execute }) } as unknown as EntityManager
  return { em, execute }
}

const kpis = [{ ...defaultKpi('ai_resolution_rate', 'k1') }]

describe('process definitions list KPI summary', () => {
  it('runs one grouped case-facts query for the whole page, whatever its size', async () => {
    const definitionIds = Array.from({ length: 40 }, (_, index) => `def-${index}`)
    const rows = definitionIds.flatMap((id) => [caseRow(id, 'current', 1), caseRow(id, 'current', 2, { edited: 1 }), caseRow(id, 'previous', 1)])
    const { em, execute } = fakeEm(rows)
    const items: Array<Record<string, unknown>> = [
      ...definitionIds.map((id) => ({ id, goal: 'Fast fair answers', kpis, value_model: { kind: 'none' } })),
      { id: 'without', kpis: [] },
    ]

    await attachKpiSummaryProjection(em, scope, items, now)

    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain('partition by pi.process_definition_id')
    expect(params).toEqual(expect.arrayContaining(definitionIds))
    expect(params).toContain(KPI_CASE_ROW_CAP + 1)
    const summary = items[0].kpi_summary as { window: string; goal: string; kpis: Array<{ id: string; value: number }>; truncated: boolean }
    expect(summary.window).toBe('30d')
    expect(summary.goal).toBe('Fast fair answers')
    expect(summary.truncated).toBe(false)
    expect(summary.kpis[0]).toMatchObject({ id: 'k1', value: 0.5 })
    expect(items[39].kpi_summary).toMatchObject({ kpis: [{ id: 'k1', value: 0.5 }] })
    expect(items[40].kpi_summary).toBeNull()
  })

  it('skips the query entirely when no definition on the page declares KPIs', async () => {
    const { em, execute } = fakeEm([])
    const items: Array<Record<string, unknown>> = [{ id: 'a', kpis: [] }, { id: 'b' }]
    await attachKpiSummaryProjection(em, scope, items, now)
    expect(execute).not.toHaveBeenCalled()
    expect(items.map((item) => item.kpi_summary)).toEqual([null, null])
  })

  it('leaves every summary empty instead of failing the list when the query fails', async () => {
    const { em } = fakeEm(() => {
      throw new Error('boom')
    })
    const items: Array<Record<string, unknown>> = [
      { id: 'one', kpis },
      { id: 'two', kpis },
    ]
    await expect(attachKpiSummaryProjection(em, scope, items, now)).resolves.toBeUndefined()
    expect(items.map((item) => item.kpi_summary)).toEqual([null, null])
  })
})

describe('KPI case-facts window cap', () => {
  const bounds = { previousFrom: new Date(now.getTime() - 60 * DAY), from: new Date(now.getTime() - 30 * DAY), to: now }

  it('reads newest first, keeps the newest rows and flags truncation past the cap', async () => {
    const cap = 3
    const rows = [1, 2, 3, 4].map((rank) => caseRow('def', 'current', rank))
    const { em, execute } = fakeEm(rows)

    const facts = (await loadCaseFactsByDefinition(em, scope, ['def'], bounds, cap)).get('def')

    const [sql, params] = execute.mock.calls[0]
    expect(sql).toMatch(/order by pi\.created_at desc/)
    expect(params[params.length - 1]).toBe(cap + 1)
    expect(facts?.current.truncated).toBe(true)
    expect(facts?.current.facts.map((fact) => fact.id)).toEqual(['def-current-3', 'def-current-2', 'def-current-1'])
    expect(facts?.previous).toEqual({ facts: [], truncated: false })
  })

  it('does not flag a window that fits the cap', async () => {
    const { em } = fakeEm([caseRow('def', 'current', 1), caseRow('def', 'current', 2)])
    const facts = (await loadCaseFactsByDefinition(em, scope, ['def'], bounds, 2)).get('def')
    expect(facts?.current.truncated).toBe(false)
    expect(facts?.current.facts).toHaveLength(2)
  })

  it('scopes the case and every related subquery to the tenant and organization', async () => {
    const { em, execute } = fakeEm([])
    await loadCaseFactsByDefinition(em, scope, ['def'], bounds)
    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain('ap.organization_id = pi.organization_id')
    expect(sql).toContain('ac.organization_id = pi.organization_id')
    expect(sql).toContain('ar.organization_id = pi.organization_id')
    expect(sql).toContain('round(pi.cost_amount * 1000000)::bigint as cost_micros')
    expect(params).toEqual(expect.arrayContaining([scope.tenantId, scope.organizationId]))
  })
})
