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
    const executeMock = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          current_won: '0',
          current_lost: '0',
          previous_won: '0',
          previous_lost: '0',
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ count: '4' }])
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

    expect(executeMock).toHaveBeenCalledTimes(8)
    for (const queryIndex of [0, 1]) {
      expect(normalizedSql(executeMock.mock.calls[queryIndex])).toContain('status IN (?,?) AND closure_outcome IS NULL')
    }
    // calls[5] / calls[6] are the monthly inflow and won series behind the metric tabs.
    expect(normalizedSql(executeMock.mock.calls[5])).toContain("date_trunc('month', created_at")
    // A deal closed later still belongs to the month it was created in.
    expect(normalizedSql(executeMock.mock.calls[5])).not.toContain('closure_outcome')
    expect(normalizedSql(executeMock.mock.calls[5])).not.toContain('status')
    expect(executeMock.mock.calls[5][1]).toEqual([tenantId, organizationId, otherOrganizationId, '2025-09-01T00:00:00.000Z'])
    expect(normalizedSql(executeMock.mock.calls[6])).toContain("status = 'win' OR closure_outcome = 'won'")
    expect(normalizedSql(executeMock.mock.calls[6])).toContain("date_trunc('month', updated_at")
    expect(normalizedSql(executeMock.mock.calls[2])).toContain("status = 'win' OR closure_outcome = 'won'")
    // calls[3] is winLossRows, the one statement carrying BOTH terminal predicates (calls[2]
    // above is wonRows, the currency-totals query, which carries only the won half).
    // The lost half must keep matching BOTH spellings: writers persist `lost` from 0.7.1, so
    // narrowing this back to a single literal would silently drop every newly lost deal out of
    // the quarter counters and the trend series - a zero, not an error.
    expect(normalizedSql(executeMock.mock.calls[3])).toContain("status = 'win' OR closure_outcome = 'won'")
    expect(normalizedSql(executeMock.mock.calls[3])).toContain("status IN ('lost', 'loose') OR closure_outcome = 'lost'")
    // seriesRows carries the same pair for the monthly trend.
    expect(normalizedSql(executeMock.mock.calls[4])).toContain("status IN ('lost', 'loose') OR closure_outcome = 'lost'")
    for (const queryCall of executeMock.mock.calls) {
      expect(normalizedSql(queryCall)).toContain('customer_deals.tenant_id = ? AND customer_deals.organization_id IN (?,?) AND customer_deals.deleted_at IS NULL')
    }
    expect(executeMock.mock.calls[0][1]).toEqual([tenantId, organizationId, otherOrganizationId, 'open', 'in_progress'])
    const attentionSql = normalizedSql(executeMock.mock.calls[7])
    expect(attentionSql).toContain('SELECT COUNT(*)')
    expect(attentionSql).toContain('customer_deals.closure_outcome IS NULL')
    expect(attentionSql).toContain("status IN ('open', 'in_progress')")
    expect(attentionSql).toContain('expected_close_at < CURRENT_DATE')
    expect(attentionSql).toContain('MAX(transitioned_at)')
    expect(executeMock.mock.calls[7][1]).toEqual([
      tenantId, organizationId, otherOrganizationId, expect.any(String),
    ])
    expect(result.attentionCount).toBe('4')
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
})
