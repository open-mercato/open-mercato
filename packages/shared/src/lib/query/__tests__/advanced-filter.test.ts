/** @jest-environment node */

import {
  convertAdvancedFilterToWhere,
  deserializeAdvancedFilter,
  deserializeTree,
  serializeAdvancedFilter,
  type AdvancedFilterState,
} from '../advanced-filter'

describe('advanced filter', () => {
  it('serializes per-row join operators and compiles mixed joins into OR clauses', () => {
    const state: AdvancedFilterState = {
      logic: 'and',
      conditions: [
        { id: '1', field: 'display_name', operator: 'contains', value: 'solar', join: 'and' },
        { id: '2', field: 'primary_email', operator: 'contains', value: 'info', join: 'or' },
        { id: '3', field: 'company_profile.domain', operator: 'contains', value: 'com', join: 'and' },
      ],
    }

    expect(serializeAdvancedFilter(state)).toMatchObject({
      'filter[logic]': 'and',
      'filter[conditions][1][join]': 'or',
      'filter[conditions][2][join]': 'and',
    })

    expect(convertAdvancedFilterToWhere(state)).toEqual({
      $or: [
        {
          display_name: { $ilike: '%solar%' },
          'company_profile.domain': { $ilike: '%com%' },
        },
        {
          primary_email: { $ilike: '%info%' },
          'company_profile.domain': { $ilike: '%com%' },
        },
      ],
    })
  })

  it('keeps backward compatibility with legacy global logic query params', () => {
    expect(
      deserializeAdvancedFilter({
        'filter[logic]': 'or',
        'filter[conditions][0][field]': 'display_name',
        'filter[conditions][0][op]': 'contains',
        'filter[conditions][0][value]': 'solar',
        'filter[conditions][1][field]': 'primary_email',
        'filter[conditions][1][op]': 'contains',
        'filter[conditions][1][value]': 'info',
      }),
    ).toEqual({
      logic: 'or',
      conditions: [
        { id: '0', field: 'display_name', operator: 'contains', value: 'solar', join: 'and' },
        { id: '1', field: 'primary_email', operator: 'contains', value: 'info', join: 'or' },
      ],
    })
  })

  it('drops conditions whose field names a Where combinator instead of a column', () => {
    // `$and`/`$or`/`$not` live in the same key namespace as column names, so a condition naming one
    // would compile to a combinator key and collide with whatever the route put there — including a
    // scope predicate. Dropped like an unrecognized operator, leaving the remaining conditions.
    expect(
      deserializeAdvancedFilter({
        'filter[conditions][0][field]': '$and',
        'filter[conditions][0][op]': 'is_empty',
        'filter[conditions][1][field]': 'platform',
        'filter[conditions][1][op]': 'is',
        'filter[conditions][1][value]': 'ios',
      }),
    ).toEqual({
      logic: 'and',
      conditions: [{ id: '1', field: 'platform', operator: 'is', value: 'ios', join: 'and' }],
    })

    expect(
      deserializeAdvancedFilter({
        'filter[conditions][0][field]': '$or',
        'filter[conditions][0][op]': 'is_empty',
      }),
    ).toBeNull()

    expect(
      deserializeTree({
        'filter[v]': '2',
        'filter[root][combinator]': 'and',
        'filter[root][children][0][type]': 'rule',
        'filter[root][children][0][field]': '$and',
        'filter[root][children][0][op]': 'is_empty',
      })?.root.children,
    ).toEqual([])
  })

  it('skips incomplete conditions without dropping later conditions such as interceptor-appended scope filters', () => {
    expect(
      deserializeAdvancedFilter({
        'filter[conditions][0][field]': 'status',
        'filter[conditions][1][field]': 'owner_user_id',
        'filter[conditions][1][op]': 'is',
        'filter[conditions][1][value]': 'user-1',
        'filter[conditions][1][join]': 'or',
      }),
    ).toEqual({
      logic: 'and',
      conditions: [{ id: '1', field: 'owner_user_id', operator: 'is', value: 'user-1', join: 'and' }],
    })

    expect(
      deserializeTree({
        'filter[v]': '2',
        'filter[root][combinator]': 'and',
        'filter[root][children][0][field]': 'status',
        'filter[root][children][1][type]': 'rule',
        'filter[root][children][1][field]': 'owner_user_id',
        'filter[root][children][1][op]': 'is',
        'filter[root][children][1][value]': 'user-1',
      })?.root.children,
    ).toEqual([
      expect.objectContaining({ type: 'rule', field: 'owner_user_id', operator: 'is', value: 'user-1' }),
    ])
  })

  it('ignores empty values for operators that require a concrete value', () => {
    expect(
      convertAdvancedFilterToWhere({
        logic: 'and',
        conditions: [
          { id: '0', field: 'next_interaction_at', operator: 'is_after', value: '' },
          { id: '1', field: 'lifecycle_stage', operator: 'is', value: 'customer', join: 'or' },
          { id: '2', field: 'primary_email', operator: 'contains', value: '   ' },
        ],
      }),
    ).toEqual({
      lifecycle_stage: { $eq: 'customer' },
    })
  })
})
