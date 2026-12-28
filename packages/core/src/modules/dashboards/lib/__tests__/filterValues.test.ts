/**
 * @jest-environment node
 */
import { createAnalyticsRegistry } from '../../services/analyticsRegistry'
import type { WidgetDataRequest, WidgetDataResponse } from '../../services/widgetDataService'
import { analyticsConfig as salesAnalyticsConfig } from '../../../sales/analytics'
import { analyticsConfig as customersAnalyticsConfig } from '../../../customers/analytics'
import { collectFilterValues } from '../filterValues'

const registry = createAnalyticsRegistry([salesAnalyticsConfig, customersAnalyticsConfig])

function groups(data: WidgetDataResponse['data']): WidgetDataResponse {
  return { value: null, data, metadata: { fetchedAt: '2026-01-01T00:00:00.000Z', recordCount: data.length } }
}

describe('collectFilterValues', () => {
  it('merges the values of a shared dimension across entities and orders them by label', async () => {
    const fetchGroups = jest.fn(async (request: WidgetDataRequest) => {
      if (request.entityType === 'customers:deals') {
        return groups([
          { groupKey: 'user-2', groupLabel: 'Zofia', value: 4 },
          { groupKey: 'user-1', value: 2 },
          { groupKey: null, value: 9 },
        ])
      }
      return groups([{ groupKey: 'user-1', groupLabel: 'Adam', value: 7 }])
    })

    const result = await collectFilterValues({
      registry,
      entityTypes: ['customers:deals', 'customers:entities', 'customers:deals'],
      dimension: 'owner',
      fetchGroups,
    })

    expect(result).toEqual({
      items: [
        { value: 'user-1', label: 'Adam' },
        { value: 'user-2', label: 'Zofia' },
      ],
      truncated: false,
    })
    expect(fetchGroups).toHaveBeenCalledTimes(2)
    expect(fetchGroups).toHaveBeenCalledWith({
      entityType: 'customers:deals',
      metric: { field: 'ownerUserId', aggregate: 'count' },
      groupBy: { field: 'ownerUserId', limit: 100, resolveLabels: true },
    })
  })

  it('reads one filter field of an entity by id and falls back to the raw value as label', async () => {
    const fetchGroups = jest.fn(async () => groups([{ groupKey: 'paid', value: 3 }, { groupKey: 'unpaid', value: 1 }]))

    const result = await collectFilterValues({
      registry,
      entityTypes: ['sales:orders'],
      filterId: 'paymentStatus',
      search: 'UNP',
      fetchGroups,
    })

    expect(result.items).toEqual([{ value: 'unpaid', label: 'unpaid' }])
  })

  it('skips entities that do not declare the dimension', async () => {
    const fetchGroups = jest.fn(async () => groups([]))

    const result = await collectFilterValues({
      registry,
      entityTypes: ['sales:orders', 'missing:entity'],
      dimension: 'owner',
      fetchGroups,
    })

    expect(result).toEqual({ items: [], truncated: false })
    expect(fetchGroups).not.toHaveBeenCalled()
  })

  it('reports truncation when an entity fills the group limit', async () => {
    const data = Array.from({ length: 100 }, (_unused, index) => ({ groupKey: `status-${index}`, value: 1 }))
    const result = await collectFilterValues({
      registry,
      entityTypes: ['customers:deals'],
      dimension: 'customers:deals.status',
      fetchGroups: async () => groups(data),
    })

    expect(result.items).toHaveLength(100)
    expect(result.truncated).toBe(true)
  })
})
