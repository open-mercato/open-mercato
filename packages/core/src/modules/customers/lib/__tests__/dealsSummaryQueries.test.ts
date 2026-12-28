import type { EntityManager as CoreEntityManager } from '@mikro-orm/core'

import { buildOpenDealPredicate, loadDealsSummaryQueryRows } from '../dealsSummaryQueries'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const otherOrganizationId = '33333333-3333-4333-8333-333333333333'

const currentQuarter = {
  start: new Date('2026-01-01T00:00:00.000Z'),
  end: new Date('2026-04-01T00:00:00.000Z'),
}
const previousQuarter = {
  start: new Date('2025-10-01T00:00:00.000Z'),
  end: new Date('2026-01-01T00:00:00.000Z'),
}

function normalizedSql(call: unknown[]): string {
  return String(call[0]).replace(/\s+/g, ' ')
}

describe('buildOpenDealPredicate', () => {
  it('requires a null closure outcome for every allowed open status', () => {
    expect(buildOpenDealPredicate(['open', 'in_progress'])).toEqual({
      clause: 'status IN (?,?) AND closure_outcome IS NULL',
      values: ['open', 'in_progress'],
    })
    expect(buildOpenDealPredicate(['open'])).toEqual({
      clause: 'status IN (?) AND closure_outcome IS NULL',
      values: ['open'],
    })
  })

  it('rejects an empty status list', () => {
    expect(() => buildOpenDealPredicate([])).toThrow('[internal] Open-deal predicate requires at least one status')
  })
})

describe('loadDealsSummaryQueryRows', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('keeps summary queries tenant-scoped and excludes closed deals from open metrics', async () => {
    let pending = 0
    let peak = 0
    const executeMock = jest.fn(async (sql: string, _values: string[]) => {
      pending += 1
      peak = Math.max(peak, pending)
      await Promise.resolve()
      pending -= 1
      if (sql.includes('AS is_inflow')) return [
        { is_inflow: false, stage: null, owner_user_id: null, count: '2' },
        { is_inflow: true, stage: null, owner_user_id: null, current_count: '1' },
      ]
      if (sql.includes('MAX(transitioned_at)')) return [{ count: '4' }]
      return []
    })
    const em = {
      getConnection: () => ({ execute: executeMock }),
    } as unknown as CoreEntityManager

    const result = await loadDealsSummaryQueryRows({
      em,
      tenantId,
      organizationIds: [organizationId, otherOrganizationId],
      currentQuarter,
      previousQuarter,
      seriesStart: new Date('2025-09-01T00:00:00.000Z'),
    })

    expect(executeMock).toHaveBeenCalledTimes(5)
    expect(peak).toBe(2)
    const [pipeline, outcomes, monthly, inflow, attention] = executeMock.mock.calls
    expect(normalizedSql(pipeline)).toContain('status IN (?,?) AND closure_outcome IS NULL')
    expect(normalizedSql(pipeline)).toContain('GROUPING(pipeline_stage) = 1 AS is_inflow')
    expect(pipeline[1].slice(4)).toEqual([tenantId, organizationId, otherOrganizationId, 'open', 'in_progress'])
    expect(result.openRows).toMatchObject([{ stage: null, owner_user_id: null, count: '2' }])
    expect(result.inflowRows).toMatchObject([{ current_count: '1' }])
    expect(normalizedSql(inflow)).toContain("date_trunc('month', created_at")
    expect(normalizedSql(inflow)).not.toContain('closure_outcome')
    expect(normalizedSql(inflow)).not.toContain('status')
    expect(inflow[1]).toEqual([tenantId, organizationId, otherOrganizationId, '2025-09-01T00:00:00.000Z'])
    expect(normalizedSql(monthly)).toContain("date_trunc('month', closed_at")
    expect(normalizedSql(outcomes)).toContain('closed_at >= ? AND closed_at < ? AS in_current')
    expect(outcomes[1].slice(-2)).toEqual([previousQuarter.start.toISOString(), currentQuarter.end.toISOString()])
    for (const call of [outcomes, monthly]) {
      expect(normalizedSql(call)).not.toContain('updated_at')
      expect(normalizedSql(call)).toContain("closure_outcome = 'won' OR (closure_outcome IS NULL AND LOWER(BTRIM(status,")
      expect(normalizedSql(call)).toContain("closure_outcome = 'lost' OR (closure_outcome IS NULL AND LOWER(BTRIM(status,")
      expect(normalizedSql(call)).toContain('GROUPING SETS ((organization_id, currency), ())')
      expect(normalizedSql(call)).toContain('HAVING GROUPING(organization_id) = 1 OR BOOL_OR(is_won)')
    }
    for (const queryCall of executeMock.mock.calls) {
      expect(normalizedSql(queryCall)).toContain('customer_deals.tenant_id = ? AND customer_deals.organization_id IN (?,?) AND customer_deals.deleted_at IS NULL')
    }
    const attentionSql = normalizedSql(attention)
    expect(attentionSql).toContain('SELECT COUNT(*)')
    expect(attentionSql).toContain('customer_deals.closure_outcome IS NULL')
    expect(attentionSql).toContain("status IN ('open', 'in_progress')")
    expect(attentionSql).toContain('expected_close_at < CURRENT_DATE')
    expect(attentionSql).toContain('MAX(transitioned_at)')
    expect(attention[1]).toEqual([
      tenantId, organizationId, otherOrganizationId, expect.any(String),
    ])
    expect(result.attentionCount).toBe('4')
  })

  it('narrows every summary query with the record-access fragment and binds its parameters after the scope', async () => {
    const executeMock = jest.fn().mockResolvedValue([])
    const em = { getConnection: () => ({ execute: executeMock }) } as unknown as CoreEntityManager
    const ownerId = '44444444-4444-4444-8444-444444444444'

    await loadDealsSummaryQueryRows({
      em,
      tenantId,
      organizationIds: [organizationId],
      currentQuarter,
      previousQuarter,
      seriesStart: new Date('2025-09-01T00:00:00.000Z'),
      accessFragment: { sql: '"customer_deals"."owner_user_id" = ?', parameters: [ownerId] },
    })

    expect(executeMock).toHaveBeenCalledTimes(5)
    for (const queryCall of executeMock.mock.calls) {
      expect(normalizedSql(queryCall)).toContain('customer_deals.deleted_at IS NULL AND ("customer_deals"."owner_user_id" = ?)')
      const sql = String(queryCall[0])
      const values = queryCall[1] as unknown[]
      expect((sql.match(/\?/g) ?? []).length).toBe(values.length)
    }
    const [pipeline, , , inflow, attention] = executeMock.mock.calls
    expect(pipeline[1].slice(4)).toEqual([tenantId, organizationId, ownerId, 'open', 'in_progress'])
    expect(inflow[1]).toEqual([tenantId, organizationId, ownerId, '2025-09-01T00:00:00.000Z'])
    expect(attention[1]).toEqual([tenantId, organizationId, ownerId, expect.any(String)])
  })

  it('rejects an empty organization scope before querying', async () => {
    const executeMock = jest.fn()
    const em = {
      getConnection: () => ({ execute: executeMock }),
    } as unknown as CoreEntityManager

    await expect(
      loadDealsSummaryQueryRows({
        em,
        tenantId,
        organizationIds: [],
        currentQuarter,
        previousQuarter,
        seriesStart: new Date('2025-09-01T00:00:00.000Z'),
      }),
    ).rejects.toThrow('[internal] Deals summary query requires an organization scope')
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('binds configured outcomes in quarterly and monthly metrics without widening open metrics', async () => {
    const executeMock = jest.fn().mockResolvedValue([])
    const em = { getConnection: () => ({ execute: executeMock }) } as unknown as CoreEntityManager
    const configuredWon = "signed' OR 1=1 --"

    await loadDealsSummaryQueryRows({
      em,
      tenantId,
      organizationIds: [organizationId],
      currentQuarter,
      previousQuarter,
      seriesStart: new Date('2025-09-01T00:00:00.000Z'),
      vocabulary: { won: [configuredWon, 'Accepted'], lost: ['Declined'], closed: ['Archived'] },
    })

    const wonAliases = [configuredWon.toLowerCase(), 'accepted', 'win', 'won']
    const lostAliases = ['declined', 'lost', 'loose']
    const [pipeline, outcomes, monthly, inflow, attention] = executeMock.mock.calls
    expect(outcomes[1]).toEqual([
      currentQuarter.start.toISOString(), currentQuarter.end.toISOString(),
      previousQuarter.start.toISOString(), previousQuarter.end.toISOString(),
      ...wonAliases, ...lostAliases, tenantId, organizationId,
      previousQuarter.start.toISOString(), currentQuarter.end.toISOString(),
    ])
    expect(monthly[1]).toEqual([
      ...wonAliases, ...lostAliases, tenantId, organizationId, '2025-09-01T00:00:00.000Z',
    ])
    expect(normalizedSql(outcomes)).toContain('closed_at >= ? AND closed_at < ? AS in_current')
    expect(outcomes[1].slice(-2)).toEqual([previousQuarter.start.toISOString(), currentQuarter.end.toISOString()])
    for (const call of [outcomes, monthly]) {
      expect(normalizedSql(call)).not.toContain('updated_at')
      expect(normalizedSql(call)).toContain('LOWER(BTRIM(status,')
      expect(normalizedSql(call)).toContain("IN (?,?,?,?))")
      expect(normalizedSql(call)).toContain("IN (?,?,?))")
    }
    for (const queryCall of executeMock.mock.calls) {
      const sql = normalizedSql(queryCall)
      const values = queryCall[1] as string[]
      expect(sql).not.toContain(configuredWon)
      expect(sql).not.toContain('Declined')
      expect(sql).toContain('customer_deals.tenant_id = ? AND customer_deals.organization_id IN (?) AND customer_deals.deleted_at IS NULL')
      expect((sql.match(/\?/g) ?? []).length).toBe(values.length)
      expect(values).toEqual(expect.arrayContaining([tenantId, organizationId]))
    }
    expect(pipeline[1].slice(4)).toEqual([tenantId, organizationId, 'open', 'in_progress'])
    expect(inflow[1]).toEqual([tenantId, organizationId, '2025-09-01T00:00:00.000Z'])
    expect(attention[1]).toEqual([tenantId, organizationId, expect.any(String)])
    expect(normalizedSql(attention)).toContain('MAX(transitioned_at)')
  })
})
