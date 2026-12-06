import type { SearchEntityConfig } from '@open-mercato/shared/modules/search'
import {
  canReadSearchEntity,
  filterSearchResultsByEntityAccess,
  resolveReadableEntityTypes,
  type SearchEntityDenyReason,
} from '../lib/entity-access'

const CONFIGS: Record<string, SearchEntityConfig> = {
  'customers:customer_person_profile': {
    entityId: 'customers:customer_person_profile',
    aclFeatures: ['customers.people.view'],
  },
  'catalog:catalog_product': {
    entityId: 'catalog:catalog_product',
    aclFeatures: ['catalog.products.view'],
  },
  // Deliberately declares no aclFeatures: models a module that forgot to opt in.
  'wms:warehouse': {
    entityId: 'wms:warehouse',
  },
}

const lookup = {
  getEntityConfig: (entityId: string) => CONFIGS[entityId],
  getAllEntityConfigs: () => Object.values(CONFIGS),
}

function result(entityId: string, recordId: string) {
  return { entityId, recordId }
}

describe('canReadSearchEntity', () => {
  it('allows a caller holding the entity view feature', () => {
    expect(
      canReadSearchEntity('customers:customer_person_profile', lookup, {
        grantedFeatures: ['search.global', 'customers.people.view'],
      }),
    ).toBe(true)
  })

  it('denies a caller holding only search.global', () => {
    expect(
      canReadSearchEntity('customers:customer_person_profile', lookup, {
        grantedFeatures: ['search.global'],
      }),
    ).toBe(false)
  })

  it('honours wildcard grants', () => {
    expect(
      canReadSearchEntity('catalog:catalog_product', lookup, {
        grantedFeatures: ['catalog.*'],
      }),
    ).toBe(true)
  })

  it('fails closed for an entity that is not configured for search', () => {
    const reasons: SearchEntityDenyReason[] = []
    expect(
      canReadSearchEntity('unknown:entity', lookup, { grantedFeatures: ['*'] }, {
        onDeny: (_entityId, reason) => reasons.push(reason),
      }),
    ).toBe(false)
    expect(reasons).toEqual(['unconfigured'])
  })

  it('fails closed for a configured entity that declares no aclFeatures', () => {
    const reasons: SearchEntityDenyReason[] = []
    expect(
      canReadSearchEntity('wms:warehouse', lookup, { grantedFeatures: ['wms.view'] }, {
        onDeny: (_entityId, reason) => reasons.push(reason),
      }),
    ).toBe(false)
    expect(reasons).toEqual(['no-acl-features'])
  })

  it('lets a superadmin through regardless of declared features', () => {
    expect(
      canReadSearchEntity('wms:warehouse', lookup, { grantedFeatures: [], isSuperAdmin: true }),
    ).toBe(true)
  })

  it('allows any declared feature when aclFeaturesMode is "any" and filterResults is declared', () => {
    const polyLookup = {
      getEntityConfig: (entityId: string): SearchEntityConfig | undefined =>
        entityId === 'sales:sales_note'
          ? {
              entityId: 'sales:sales_note',
              aclFeatures: ['sales.orders.view', 'sales.quotes.view', 'sales.invoices.manage'],
              aclFeaturesMode: 'any',
              filterResults: ({ results }) => results,
            }
          : undefined,
      getAllEntityConfigs: () => [],
    }

    expect(
      canReadSearchEntity('sales:sales_note', polyLookup, { grantedFeatures: ['sales.quotes.view'] }),
    ).toBe(true)
    expect(
      canReadSearchEntity('sales:sales_note', polyLookup, { grantedFeatures: ['sales.*'] }),
    ).toBe(true)

    const reasons: SearchEntityDenyReason[] = []
    expect(
      canReadSearchEntity('sales:sales_note', polyLookup, { grantedFeatures: ['customers.people.view'] }, {
        onDeny: (_entityId, reason) => reasons.push(reason),
      }),
    ).toBe(false)
    expect(reasons).toEqual(['insufficient-features'])
  })

  it('fails closed when aclFeaturesMode is "any" without a filterResults hook', () => {
    const unsafeLookup = {
      getEntityConfig: (): SearchEntityConfig => ({
        entityId: 'sales:sales_note',
        aclFeatures: ['sales.orders.view', 'sales.quotes.view'],
        aclFeaturesMode: 'any',
      }),
      getAllEntityConfigs: () => [],
    }
    const reasons: SearchEntityDenyReason[] = []

    expect(
      canReadSearchEntity('sales:sales_note', unsafeLookup, { grantedFeatures: ['sales.orders.view'] }, {
        onDeny: (_entityId, reason) => reasons.push(reason),
      }),
    ).toBe(false)
    expect(reasons).toEqual(['missing-result-filter'])
  })

  it('fails closed for empty aclFeatures or unknown aclFeaturesMode', () => {
    const emptyLookup = {
      getEntityConfig: (): SearchEntityConfig => ({
        entityId: 'sales:sales_note',
        aclFeatures: [],
        aclFeaturesMode: 'any',
        filterResults: ({ results }) => results,
      }),
      getAllEntityConfigs: () => [],
    }
    const emptyReasons: SearchEntityDenyReason[] = []
    expect(
      canReadSearchEntity('sales:sales_note', emptyLookup, { grantedFeatures: ['*'] }, {
        onDeny: (_entityId, reason) => emptyReasons.push(reason),
      }),
    ).toBe(false)
    expect(emptyReasons).toEqual(['no-acl-features'])

    const badModeLookup = {
      getEntityConfig: (): SearchEntityConfig => ({
        entityId: 'sales:sales_note',
        aclFeatures: ['sales.orders.view'],
        aclFeaturesMode: 'bogus' as never,
        filterResults: ({ results }) => results,
      }),
      getAllEntityConfigs: () => [],
    }
    const badModeReasons: SearchEntityDenyReason[] = []
    expect(
      canReadSearchEntity('sales:sales_note', badModeLookup, { grantedFeatures: ['*'] }, {
        onDeny: (_entityId, reason) => badModeReasons.push(reason),
      }),
    ).toBe(false)
    expect(badModeReasons).toEqual(['insufficient-features'])
  })

  it('requires every declared feature when aclFeaturesMode is omitted or "all"', () => {
    const multiLookup = {
      getEntityConfig: (): SearchEntityConfig => ({
        entityId: 'sales:composite',
        aclFeatures: ['sales.orders.view', 'sales.quotes.view'],
      }),
      getAllEntityConfigs: () => [],
    }

    expect(
      canReadSearchEntity('sales:composite', multiLookup, { grantedFeatures: ['sales.orders.view'] }),
    ).toBe(false)
    expect(
      canReadSearchEntity('sales:composite', multiLookup, {
        grantedFeatures: ['sales.orders.view', 'sales.quotes.view'],
      }),
    ).toBe(true)
  })
})

describe('resolveReadableEntityTypes', () => {
  it('narrows the query to the entity types the caller can read', () => {
    expect(
      resolveReadableEntityTypes(lookup, { grantedFeatures: ['customers.people.view'] }),
    ).toEqual(['customers:customer_person_profile'])
  })

  it('returns an empty list when nothing is readable, so callers can short-circuit', () => {
    expect(resolveReadableEntityTypes(lookup, { grantedFeatures: ['search.global'] })).toEqual([])
  })

  it('intersects the readable types with the explicitly requested ones', () => {
    expect(
      resolveReadableEntityTypes(lookup, { grantedFeatures: ['*'] }, ['catalog:catalog_product', 'wms:warehouse']),
    ).toEqual(['catalog:catalog_product'])
  })

  it('applies no restriction for a superadmin and passes an explicit request through', () => {
    expect(
      resolveReadableEntityTypes(lookup, { grantedFeatures: [], isSuperAdmin: true }),
    ).toBeUndefined()
    expect(
      resolveReadableEntityTypes(lookup, { grantedFeatures: [], isSuperAdmin: true }, ['wms:warehouse']),
    ).toEqual(['wms:warehouse'])
  })

  it('skips entities explicitly disabled for search', () => {
    const disabledLookup = {
      getEntityConfig: (entityId: string) => CONFIGS[entityId],
      getAllEntityConfigs: () => [
        { entityId: 'catalog:catalog_product', aclFeatures: ['catalog.products.view'], enabled: false },
      ],
    }

    expect(resolveReadableEntityTypes(disabledLookup, { grantedFeatures: ['*'] })).toEqual([])
  })
})

describe('filterSearchResultsByEntityAccess', () => {
  const results = [
    result('customers:customer_person_profile', 'person-1'),
    result('catalog:catalog_product', 'product-1'),
    result('customers:customer_person_profile', 'person-2'),
    result('wms:warehouse', 'warehouse-1'),
  ]

  it('drops results for entity types the caller cannot view', () => {
    const filtered = filterSearchResultsByEntityAccess(results, lookup, {
      grantedFeatures: ['search.global', 'customers.people.view'],
    })

    expect(filtered.map((r) => r.recordId)).toEqual(['person-1', 'person-2'])
  })

  it('returns nothing when the caller holds only search.global', () => {
    expect(
      filterSearchResultsByEntityAccess(results, lookup, { grantedFeatures: ['search.global'] }),
    ).toEqual([])
  })

  it('returns everything for a superadmin', () => {
    expect(
      filterSearchResultsByEntityAccess(results, lookup, {
        grantedFeatures: [],
        isSuperAdmin: true,
      }),
    ).toHaveLength(results.length)
  })

  it('reports each denied entity type once, not once per result', () => {
    const denied: string[] = []
    filterSearchResultsByEntityAccess(
      results,
      lookup,
      { grantedFeatures: ['catalog.products.view'] },
      { onDeny: (entityId) => denied.push(entityId) },
    )

    expect(denied).toEqual(['customers:customer_person_profile', 'wms:warehouse'])
  })
})


describe('superadmin configuration validation', () => {
  it.each([
    { aclFeaturesMode: 'any', aclFeatures: ['sales.orders.view'] },
    { aclFeaturesMode: 'any', aclFeatures: ['sales.orders.view'], filterResults: true },
    { aclFeaturesMode: 'any', aclFeatures: [], filterResults: ({ results }: { results: unknown[] }) => results },
    { aclFeaturesMode: 'unknown', aclFeatures: ['sales.orders.view'] },
    { aclFeaturesMode: null, aclFeatures: ['sales.orders.view'] },
    { aclFeaturesMode: 'any', aclFeatures: 'sales.orders.view', filterResults: ({ results }: { results: unknown[] }) => results },
  ])('denies malformed explicit mode configuration through every wrapper: %j', (invalidConfig) => {
    const config = { entityId: 'sales:sales_note', ...invalidConfig } as unknown as SearchEntityConfig
    const invalidLookup = { getEntityConfig: () => config, getAllEntityConfigs: () => [config] }
    const subject = { grantedFeatures: ['*'], isSuperAdmin: true }
    expect(canReadSearchEntity(config.entityId, invalidLookup, subject)).toBe(false)
    expect(resolveReadableEntityTypes(invalidLookup, subject, [config.entityId])).toEqual([])
    expect(filterSearchResultsByEntityAccess([result(config.entityId, 'hidden')], invalidLookup, subject)).toEqual([])
  })
})
