/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react'
import type { DashboardBlockQuery, DashboardViewFilter } from '@open-mercato/shared/modules/dashboard/widgets'
import {
  EMPTY_BLOCK_OBSERVATION,
  describeBlockExchange,
  forgetBlockObservations,
  mergeBlockRequest,
  recordBlockExchange,
  useBlockQueryController,
} from '../blockQuery'

const viewFilters: DashboardViewFilter[] = [{ dimension: 'owner', operator: 'in', values: ['user-1'] }]
const dealsQuery: DashboardBlockQuery = {
  entityType: 'customers:deals',
  filters: [{ filterId: 'status', operator: 'in', values: ['open'] }],
  dateField: 'expectedCloseAt',
  sort: { by: 'value', direction: 'asc' },
}

describe('mergeBlockRequest', () => {
  const request = {
    entityType: 'customers:deals',
    metric: { field: 'id', aggregate: 'count' },
    dateRange: { field: 'createdAt', preset: 'last_30_days' },
  }

  it('returns the same request when the block has no query and the view has no filters', () => {
    expect(mergeBlockRequest(request, { viewFilters: [], query: null })).toBe(request)
  })

  it('leaves a value that is not a data request untouched', () => {
    expect(mergeBlockRequest('nope', { viewFilters, query: dealsQuery })).toBe('nope')
    expect(mergeBlockRequest({ metric: {} }, { viewFilters, query: dealsQuery })).toEqual({ metric: {} })
  })

  it('adds view filters to every entity and keeps the ones a request sets itself', () => {
    const orders = { entityType: 'sales:orders', metric: { field: 'id', aggregate: 'count' } }
    expect(mergeBlockRequest(orders, { viewFilters, query: dealsQuery })).toEqual({ ...orders, viewFilters })
    const own = { ...orders, viewFilters: [] }
    expect(mergeBlockRequest(own, { viewFilters, query: null })).toBe(own)
  })

  it('applies the block query only to requests of its entity', () => {
    const orders = { entityType: 'sales:orders', metric: { field: 'id', aggregate: 'count' }, dateRange: { field: 'placedAt', preset: 'today' } }
    expect(mergeBlockRequest(orders, { viewFilters: [], query: dealsQuery })).toBe(orders)
  })

  it('appends block filters and counts by the chosen date', () => {
    const merged = mergeBlockRequest({ ...request, fieldFilters: [{ filterId: 'owner', operator: 'in', values: ['user-2'] }] }, { viewFilters: [], query: dealsQuery })
    expect(merged).toMatchObject({
      fieldFilters: [
        { filterId: 'owner', operator: 'in', values: ['user-2'] },
        { filterId: 'status', operator: 'in', values: ['open'] },
      ],
      dateRange: { field: 'expectedCloseAt', preset: 'last_30_days' },
    })
  })

  it('moves a time series to the chosen date and leaves its order alone', () => {
    const series = { ...request, groupBy: { field: 'createdAt', granularity: 'day' } }
    expect(mergeBlockRequest(series, { viewFilters: [], query: dealsQuery })).toMatchObject({
      dateRange: { field: 'expectedCloseAt' },
      groupBy: { field: 'expectedCloseAt', granularity: 'day' },
    })
    expect((mergeBlockRequest(series, { viewFilters: [], query: dealsQuery }) as { groupBy: object }).groupBy).not.toHaveProperty('sort')
  })

  it('orders category groups unless the request orders them itself', () => {
    const grouped = { ...request, groupBy: { field: 'pipelineStage', limit: 5 } }
    expect(mergeBlockRequest(grouped, { viewFilters: [], query: dealsQuery })).toMatchObject({
      groupBy: { field: 'pipelineStage', limit: 5, sort: { by: 'value', direction: 'asc' } },
    })
    const sorted = { ...request, groupBy: { field: 'pipelineStage', sort: { by: 'label', direction: 'desc' } } }
    expect(mergeBlockRequest(sorted, { viewFilters: [], query: dealsQuery })).toMatchObject({
      groupBy: { sort: { by: 'label', direction: 'desc' } },
    })
  })

  it('does not add a date to a request that has no date range', () => {
    const allTime = { entityType: 'customers:deals', metric: { field: 'id', aggregate: 'count' } }
    expect(mergeBlockRequest(allTime, { viewFilters: [], query: dealsQuery })).not.toHaveProperty('dateRange')
  })
})

describe('describeBlockExchange', () => {
  it('reads the entity, the date sent, skipped view filters and whether groups can be ordered', () => {
    expect(
      describeBlockExchange(
        { entityType: 'sales:orders', dateRange: { field: 'placedAt', preset: 'today' }, groupBy: { field: 'status' } },
        { value: 1, skippedViewFilters: ['owner', 7] },
      ),
    ).toEqual({ entityType: 'sales:orders', dateField: 'placedAt', skippedViewFilters: ['owner'], groupsByCategory: true })
  })

  it('reports no date and no order for an undated time series', () => {
    expect(describeBlockExchange({ entityType: 'sales:orders', groupBy: { field: 'placedAt', granularity: 'day' } }, {})).toEqual({
      entityType: 'sales:orders',
      dateField: null,
      skippedViewFilters: [],
      groupsByCategory: false,
    })
  })

  it('ignores values that are not data requests', () => {
    expect(describeBlockExchange(null, {})).toBeNull()
  })
})

describe('recordBlockExchange', () => {
  const exchange = { entityType: 'sales:orders', dateField: 'placedAt', skippedViewFilters: ['owner'], groupsByCategory: true }

  it('collects what the requests revealed', () => {
    const first = recordBlockExchange(EMPTY_BLOCK_OBSERVATION, exchange)
    expect(first).toEqual({
      usesSharedData: true,
      entityTypes: ['sales:orders'],
      dateFields: { 'sales:orders': 'placedAt' },
      skippedByEntity: { 'sales:orders': ['owner'] },
      sortableEntityTypes: ['sales:orders'],
    })
    const second = recordBlockExchange(first, { entityType: 'customers:deals', dateField: null, skippedViewFilters: [], groupsByCategory: false })
    expect(second.entityTypes).toEqual(['sales:orders', 'customers:deals'])
    expect(second.dateFields).toEqual({ 'sales:orders': 'placedAt' })
    expect(second.sortableEntityTypes).toEqual(['sales:orders'])
  })

  it('returns the same observation when an exchange reveals nothing new, so the card does not rerender', () => {
    const first = recordBlockExchange(EMPTY_BLOCK_OBSERVATION, exchange)
    expect(recordBlockExchange(first, exchange)).toBe(first)
    expect(recordBlockExchange(first, { ...exchange, dateField: null, groupsByCategory: false })).toBe(first)
  })

  it('replaces the skipped filters of an entity when they change', () => {
    const first = recordBlockExchange(EMPTY_BLOCK_OBSERVATION, exchange)
    const cleared = recordBlockExchange(first, { ...exchange, skippedViewFilters: [] })
    expect(cleared.skippedByEntity).toEqual({ 'sales:orders': [] })
  })
})

describe('useBlockQueryController', () => {
  const exchange = { entityType: 'customers:deals', dateField: 'createdAt', skippedViewFilters: [], groupsByCategory: true }

  beforeEach(() => forgetBlockObservations())

  it('keeps the scope while the query and the view filters are unchanged, so a block does not refetch', () => {
    const { result, rerender } = renderHook(({ query }) => useBlockQueryController(query, [], 'block-1'), {
      initialProps: { query: { ...dealsQuery } as DashboardBlockQuery | undefined },
    })
    const first = result.current.scope

    rerender({ query: { ...dealsQuery } })
    expect(result.current.scope).toBe(first)

    act(() => result.current.scope.observe(exchange))
    expect(result.current.scope).toBe(first)

    rerender({ query: { ...dealsQuery, dateField: 'createdAt' } })
    expect(result.current.scope).not.toBe(first)
    expect(result.current.scope.query?.dateField).toBe('createdAt')
  })

  it('restores what the requests revealed when the block is mounted again', () => {
    const first = renderHook(() => useBlockQueryController(undefined, [], 'block-2'))
    act(() => first.result.current.scope.observe(exchange))
    expect(first.result.current.observation.entityTypes).toEqual(['customers:deals'])
    first.unmount()

    const again = renderHook(() => useBlockQueryController(undefined, [], 'block-2'))
    expect(again.result.current.observation).toMatchObject({
      usesSharedData: true,
      entityTypes: ['customers:deals'],
      dateFields: { 'customers:deals': 'createdAt' },
    })

    const other = renderHook(() => useBlockQueryController(undefined, [], 'block-3'))
    expect(other.result.current.observation).toBe(EMPTY_BLOCK_OBSERVATION)
  })
})

