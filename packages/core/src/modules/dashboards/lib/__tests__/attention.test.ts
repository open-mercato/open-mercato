import type { AnalyticsAttentionRule } from '@open-mercato/shared/modules/analytics'
import { buildAttentionRequest, evaluateAttention, isSuppressed } from '../attention'
import type { WidgetDataRequest, WidgetDataResponse } from '../../services/widgetDataService'

const NOW = new Date('2026-10-25T12:00:00.000Z')

const unpaid: AnalyticsAttentionRule = {
  id: 'sales.orders.unpaid',
  entityId: 'sales:orders',
  labelKey: 'sales.attention.ordersUnpaid',
  labelFallback: 'Orders unpaid: {count}',
  severity: 'high',
  filters: [{ field: 'paymentStatus', operator: 'in', value: ['unpaid', 'partial'] }],
  olderThan: { field: 'placedAt', hours: 72 },
  href: '/backend/sales/orders',
}

const pastClose: AnalyticsAttentionRule = {
  id: 'customers.deals.pastCloseDate',
  entityId: 'customers:deals',
  labelKey: 'customers.attention.dealsPastCloseDate',
  labelFallback: 'Deals past close date: {count}',
  severity: 'medium',
  filters: [{ field: 'closureOutcome', operator: 'is_null' }],
  olderThan: { field: 'expectedCloseAt', hours: 0 },
  href: '/backend/customers/deals',
}

function counts(values: Record<string, number>) {
  return jest.fn(async (request: WidgetDataRequest): Promise<WidgetDataResponse> => ({
    value: values[request.entityType] ?? 0,
    data: [],
    metadata: { fetchedAt: NOW.toISOString(), recordCount: 0 },
  }) as unknown as WidgetDataResponse)
}

describe('buildAttentionRequest', () => {
  it('counts ids with the rule filters plus an age threshold', () => {
    const request = buildAttentionRequest(unpaid, NOW)
    expect(request).toEqual({
      entityType: 'sales:orders',
      metric: { field: 'id', aggregate: 'count' },
      filters: [
        { field: 'paymentStatus', operator: 'in', value: ['unpaid', 'partial'] },
        { field: 'placedAt', operator: 'lt', value: '2026-10-22T12:00:00.000Z' },
      ],
    })
  })

  it('keeps value-less operators without a value key', () => {
    const request = buildAttentionRequest(pastClose, NOW)
    expect(request.filters?.[0]).toEqual({ field: 'closureOutcome', operator: 'is_null' })
    expect(request.filters?.[1]).toEqual({ field: 'expectedCloseAt', operator: 'lt', value: NOW.toISOString() })
  })
})

describe('isSuppressed', () => {
  it('hides snoozed items until the snooze expires', () => {
    const state = { ruleId: 'x', state: 'snoozed' as const, snoozedUntil: new Date('2026-10-26T00:00:00.000Z'), countAtState: 3 }
    expect(isSuppressed(state, 10, NOW)).toBe(true)
    expect(isSuppressed(state, 10, new Date('2026-10-27T00:00:00.000Z'))).toBe(false)
  })

  it('brings dismissed items back only when the count grows', () => {
    const state = { ruleId: 'x', state: 'dismissed' as const, snoozedUntil: null, countAtState: 3 }
    expect(isSuppressed(state, 3, NOW)).toBe(true)
    expect(isSuppressed(state, 2, NOW)).toBe(true)
    expect(isSuppressed(state, 4, NOW)).toBe(false)
  })
})

describe('evaluateAttention', () => {
  it('returns non-empty items ranked by severity then count', async () => {
    const result = await evaluateAttention({
      rules: [pastClose, unpaid],
      fetchCount: counts({ 'sales:orders': 2, 'customers:deals': 5 }),
      canRead: async () => true,
      states: [],
      now: NOW,
    })
    expect(result.items.map((item) => [item.id, item.count])).toEqual([
      ['sales.orders.unpaid', 2],
      ['customers.deals.pastCloseDate', 5],
    ])
    expect(result.hiddenCount).toBe(0)
  })

  it('skips rules the caller cannot read without querying them', async () => {
    const fetchCount = counts({ 'sales:orders': 2, 'customers:deals': 5 })
    const result = await evaluateAttention({
      rules: [pastClose, unpaid],
      fetchCount,
      canRead: async (rule) => rule.entityId !== 'sales:orders',
      states: [],
      now: NOW,
    })
    expect(result.items.map((item) => item.id)).toEqual(['customers.deals.pastCloseDate'])
    expect(fetchCount).toHaveBeenCalledTimes(1)
  })

  it('drops empty rules and counts suppressed ones as hidden', async () => {
    const result = await evaluateAttention({
      rules: [pastClose, unpaid],
      fetchCount: counts({ 'sales:orders': 0, 'customers:deals': 5 }),
      canRead: async () => true,
      states: [{ ruleId: 'customers.deals.pastCloseDate', state: 'dismissed', snoozedUntil: null, countAtState: 5 }],
      now: NOW,
    })
    expect(result.items).toEqual([])
    expect(result.hiddenCount).toBe(1)
  })
})

describe('evaluateAttention authorization', () => {
  it('counts the authorized request and hides rules the authorization refuses', async () => {
    const fetchCount = counts({ 'sales:orders': 3, 'customers:deals': 2 })
    const narrowed = { field: 'id', operator: 'in' as const, value: ['a'] }
    const result = await evaluateAttention({
      rules: [unpaid, pastClose],
      fetchCount,
      canRead: async () => true,
      authorize: async (request) => request.entityType === 'customers:deals'
        ? null
        : { ...request, filters: [...(request.filters ?? []), narrowed] },
      states: [],
      now: NOW,
    })
    expect(result.items.map((item) => item.id)).toEqual(['sales.orders.unpaid'])
    expect(fetchCount).toHaveBeenCalledTimes(1)
    expect(fetchCount.mock.calls[0][0].filters).toContainEqual(narrowed)
  })
})

test('attention items expose the stored version, including an expired snooze', async () => {
  const result = await evaluateAttention({
    rules: [unpaid], canRead: async () => true, fetchCount: counts({ 'sales:orders': 4 }), now: NOW,
    states: [{ ruleId: unpaid.id, state: 'snoozed', countAtState: 0,
      snoozedUntil: new Date(NOW.getTime() - 1), updatedAt: NOW }],
  })
  expect(result.items[0].updatedAt).toBe(NOW.toISOString())
})
