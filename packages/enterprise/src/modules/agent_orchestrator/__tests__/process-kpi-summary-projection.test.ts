/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'

const computeProcessKpiSummary = jest.fn()
jest.mock('../lib/processes/kpis/snapshotService', () => ({
  computeProcessKpiSummary: (...args: unknown[]) => computeProcessKpiSummary(...args),
}))

import { attachKpiSummaryProjection } from '../api/processes/route'

const scope = { tenantId: 't-1', organizationId: 'o-1' }
const em = {} as EntityManager

describe('process definitions list KPI summary', () => {
  beforeEach(() => computeProcessKpiSummary.mockReset())

  it('computes a 30-day summary only for definitions that set KPIs', async () => {
    const summary = { window: '30d', goal: 'Fast fair answers', kpis: [] }
    computeProcessKpiSummary.mockResolvedValue(summary)
    const items: Array<Record<string, unknown>> = [
      { id: 'with', goal: 'Fast fair answers', kpis: [{ id: 'k1' }], value_model: { kind: 'none' } },
      { id: 'without', kpis: [] },
    ]
    await attachKpiSummaryProjection(em, scope, items)
    expect(computeProcessKpiSummary).toHaveBeenCalledTimes(1)
    expect(computeProcessKpiSummary.mock.calls[0][2]).toMatchObject({ id: 'with', goal: 'Fast fair answers', valueModel: { kind: 'none' } })
    expect(computeProcessKpiSummary.mock.calls[0][3]).toBe('30d')
    expect(items[0].kpi_summary).toBe(summary)
    expect(items[1].kpi_summary).toBeNull()
  })

  it('leaves the summary empty instead of failing the list when one definition fails', async () => {
    computeProcessKpiSummary.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ window: '30d', goal: null, kpis: [] })
    const items: Array<Record<string, unknown>> = [
      { id: 'broken', kpis: [{ id: 'k1' }] },
      { id: 'fine', kpis: [{ id: 'k1' }] },
    ]
    await expect(attachKpiSummaryProjection(em, scope, items)).resolves.toBeUndefined()
    expect(items[0].kpi_summary).toBeNull()
    expect(items[1].kpi_summary).toEqual({ window: '30d', goal: null, kpis: [] })
  })
})
