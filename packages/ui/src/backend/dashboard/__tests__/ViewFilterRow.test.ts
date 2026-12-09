import type { AnalyticsCatalogEntity } from '../analyticsCatalog'
import { listViewDimensions } from '../v2/ViewFilterRow'

const catalog: AnalyticsCatalogEntity[] = [
  {
    entityType: 'customers:deals',
    label: 'Deals',
    dateFields: [],
    filterFields: [
      { id: 'status', kind: 'option', label: 'Deal status', dimension: 'customers:deals.status', shared: false, via: false },
      { id: 'owner', kind: 'user', label: 'Owner', dimension: 'owner', shared: true, via: false },
    ],
  },
  {
    entityType: 'customers:entities',
    label: 'Customers',
    dateFields: [],
    filterFields: [{ id: 'owner', kind: 'user', label: 'Owner', dimension: 'owner', shared: true, via: false }],
  },
  {
    entityType: 'sales:orders',
    label: 'Orders',
    dateFields: [],
    filterFields: [
      { id: 'customerOwner', kind: 'user', label: 'Customer owner', dimension: 'owner', shared: true, via: true },
      { id: 'channel', kind: 'reference', label: 'Sales channel', dimension: 'salesChannel', shared: true, via: false },
    ],
  },
]

describe('listViewDimensions', () => {
  it('offers the dimensions of the entities on the view, shared ones first, each once', () => {
    expect(listViewDimensions(catalog, ['customers:deals', 'customers:entities', 'sales:orders'])).toEqual([
      { id: 'owner', label: 'Owner', kind: 'user', shared: true, entityTypes: ['customers:deals', 'customers:entities'] },
      { id: 'salesChannel', label: 'Sales channel', kind: 'reference', shared: true, entityTypes: ['sales:orders'] },
      { id: 'customers:deals.status', label: 'Deal status', kind: 'option', shared: false, entityTypes: ['customers:deals'] },
    ])
  })

  it('does not offer a dimension that the view reaches only through another entity', () => {
    expect(listViewDimensions(catalog, ['sales:orders']).map((dimension) => dimension.id)).toEqual(['salesChannel'])
  })

  it('offers nothing for entities the catalog does not list', () => {
    expect(listViewDimensions(catalog, ['unknown:entity'])).toEqual([])
    expect(listViewDimensions([], ['customers:deals'])).toEqual([])
  })
})
