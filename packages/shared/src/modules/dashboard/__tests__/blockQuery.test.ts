import {
  MAX_BLOCK_FILTERS,
  MAX_PERSONAL_VIEW_FILTER_SETS,
  MAX_STORED_FILTER_VALUES,
  MAX_VIEW_FILTERS,
  normalizeBlockQuery,
  normalizeDeclaredFilter,
  normalizePersonalViewFilters,
  normalizeViewFilters,
} from '../blockQuery'

describe('normalizeDeclaredFilter', () => {
  it('keeps the operator, unique values and the empty flag', () => {
    expect(normalizeDeclaredFilter({ operator: 'in', values: ['a', 'b', 'a', 2, true], includeEmpty: true })).toEqual({
      operator: 'in',
      values: ['a', 'b', 2, true],
      includeEmpty: true,
    })
  })

  it('drops values of unsupported types and leaves the empty flag out when it is not set', () => {
    expect(normalizeDeclaredFilter({ operator: 'not_in', values: ['a', null, {}, Number.NaN] })).toEqual({
      operator: 'not_in',
      values: ['a'],
    })
  })

  it('caps the stored values', () => {
    const values = Array.from({ length: MAX_STORED_FILTER_VALUES + 10 }, (_unused, index) => `value-${index}`)
    expect(normalizeDeclaredFilter({ operator: 'in', values })?.values).toHaveLength(MAX_STORED_FILTER_VALUES)
  })

  it('reads a filter that selects nothing as absent, unless the empty value is selected', () => {
    expect(normalizeDeclaredFilter({ operator: 'in', values: [] })).toBeNull()
    expect(normalizeDeclaredFilter({ operator: 'in', values: [], includeEmpty: true })).toEqual({
      operator: 'in',
      values: [],
      includeEmpty: true,
    })
  })

  it('rejects unknown operators and malformed shapes', () => {
    expect(normalizeDeclaredFilter({ operator: 'eq', values: ['a'] })).toBeNull()
    expect(normalizeDeclaredFilter({ operator: 'in', values: 'a' })).toBeNull()
    expect(normalizeDeclaredFilter(null)).toBeNull()
  })
})

describe('normalizeBlockQuery', () => {
  it('keeps filters, date field and sort of a well formed query', () => {
    const query = {
      entityType: 'customers:deals',
      filters: [{ filterId: 'status', operator: 'in', values: ['open'] }],
      dateField: 'expectedCloseAt',
      sort: { by: 'label', direction: 'asc' },
    }
    expect(normalizeBlockQuery(query)).toEqual(query)
  })

  it('reads a query that narrows, orders and dates nothing as absent', () => {
    expect(normalizeBlockQuery({ entityType: 'customers:deals' })).toBeUndefined()
    expect(normalizeBlockQuery({ entityType: 'customers:deals', filters: [], sort: { by: 'size', direction: 'asc' } })).toBeUndefined()
  })

  it('needs an entity', () => {
    expect(normalizeBlockQuery({ filters: [{ filterId: 'status', operator: 'in', values: ['open'] }] })).toBeUndefined()
    expect(normalizeBlockQuery('customers:deals')).toBeUndefined()
  })

  it('drops malformed filters and caps their number', () => {
    const filters = [
      { operator: 'in', values: ['missing id'] },
      { filterId: 'bad', operator: 'like', values: ['x'] },
      ...Array.from({ length: MAX_BLOCK_FILTERS + 2 }, (_unused, index) => ({ filterId: `field-${index}`, operator: 'in', values: ['x'] })),
    ]
    const normalized = normalizeBlockQuery({ entityType: 'sales:orders', filters })
    expect(normalized?.filters).toHaveLength(MAX_BLOCK_FILTERS)
    expect(normalized?.filters?.[0].filterId).toBe('field-0')
  })
})

describe('normalizeViewFilters', () => {
  it('keeps one filter per dimension and drops malformed entries', () => {
    expect(
      normalizeViewFilters([
        { dimension: 'owner', operator: 'in', values: ['user-1'] },
        { dimension: 'owner', operator: 'in', values: ['user-2'] },
        { operator: 'in', values: ['no dimension'] },
        { dimension: 'customers:deals.status', operator: 'not_in', values: ['lost'], includeEmpty: true },
        { dimension: 'empty', operator: 'in', values: [] },
      ]),
    ).toEqual([
      { dimension: 'owner', operator: 'in', values: ['user-1'] },
      { dimension: 'customers:deals.status', operator: 'not_in', values: ['lost'], includeEmpty: true },
    ])
  })

  it('caps the number of filters and reads anything that is not a list as none', () => {
    const many = Array.from({ length: MAX_VIEW_FILTERS + 3 }, (_unused, index) => ({ dimension: `d-${index}`, operator: 'in', values: ['x'] }))
    expect(normalizeViewFilters(many)).toHaveLength(MAX_VIEW_FILTERS)
    expect(normalizeViewFilters(undefined)).toEqual([])
    expect(normalizeViewFilters({ dimension: 'owner' })).toEqual([])
  })
})

describe('normalizePersonalViewFilters', () => {
  it('keeps the sets per view, including an empty set that clears the filters of a view', () => {
    expect(
      normalizePersonalViewFilters({
        'owner-1:view-1': [{ dimension: 'owner', operator: 'in', values: ['user-1'] }],
        'owner-1:view-2': [],
        'owner-1:view-3': 'not a list',
      }),
    ).toEqual({
      'owner-1:view-1': [{ dimension: 'owner', operator: 'in', values: ['user-1'] }],
      'owner-1:view-2': [],
    })
  })

  it('reads a missing or empty map as absent and keeps the most recent sets beyond the cap', () => {
    expect(normalizePersonalViewFilters(undefined)).toBeUndefined()
    expect(normalizePersonalViewFilters({})).toBeUndefined()
    const many = Object.fromEntries(Array.from({ length: MAX_PERSONAL_VIEW_FILTER_SETS + 2 }, (_unused, index) => [`view-${index}`, []]))
    const kept = Object.keys(normalizePersonalViewFilters(many) ?? {})
    expect(kept).toHaveLength(MAX_PERSONAL_VIEW_FILTER_SETS)
    expect(kept[0]).toBe('view-2')
  })
})

