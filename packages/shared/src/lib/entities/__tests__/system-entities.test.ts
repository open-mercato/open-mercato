import {
  filterSelectableSystemEntityIds,
  flattenSystemEntityIds,
  getReservedSystemEntityTypes,
  isReservedSystemEntityType,
  isSystemEntitySelectable,
} from '../system-entities'

describe('system-entities reserved entity helpers', () => {
  it('returns every reserved system entity type and matches isReservedSystemEntityType', () => {
    const reserved = getReservedSystemEntityTypes()
    expect(reserved.length).toBeGreaterThan(0)
    expect(reserved).toContain('query_index:entity_index_job')
    expect(reserved).toContain('query_index:indexer_status_log')
    expect(reserved).toContain('query_index:search_token')
    expect(reserved).toContain('entities:custom_field_def')

    for (const entityType of reserved) {
      expect(isReservedSystemEntityType(entityType)).toBe(true)
      expect(isSystemEntitySelectable(entityType)).toBe(false)
    }

    expect(isReservedSystemEntityType('customers:customer_entity')).toBe(false)
    expect(isSystemEntitySelectable('customers:customer_entity')).toBe(true)
    expect(isSystemEntitySelectable('')).toBe(false)
  })

  it('returns a fresh copy from getReservedSystemEntityTypes so callers cannot mutate the backing set', () => {
    const first = [...getReservedSystemEntityTypes()]
    first.push('custom:mutated')
    expect(getReservedSystemEntityTypes()).not.toContain('custom:mutated')
    expect(isReservedSystemEntityType('custom:mutated')).toBe(false)
  })

  it('filters reserved system entities out of flattenSystemEntityIds and filterSelectableSystemEntityIds', () => {
    const flattened = flattenSystemEntityIds({
      query_index: {
        job: 'query_index:entity_index_job',
        log: 'query_index:indexer_status_log',
      },
      customers: {
        entity: 'customers:customer_entity',
      },
    })
    expect(flattened).toEqual(['customers:customer_entity'])

    expect(
      filterSelectableSystemEntityIds([
        'query_index:entity_index_job',
        'customers:customer_entity',
        'entities:custom_entity',
      ]),
    ).toEqual(['customers:customer_entity'])
  })
})
