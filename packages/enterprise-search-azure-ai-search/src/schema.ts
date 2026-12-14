import type { SearchIndex } from '@azure/search-documents'

export function azureSearchIndex(name: string): SearchIndex {
  return {
    name,
    fields: [
      { name: 'id', type: 'Edm.String', key: true, filterable: true, sortable: true, searchable: false },
      { name: 'tenantId', type: 'Edm.String', filterable: true, searchable: false },
      { name: 'recordId', type: 'Edm.String', filterable: true, searchable: false },
      { name: 'entityId', type: 'Edm.String', filterable: true, facetable: true, searchable: false },
      { name: 'organizationId', type: 'Edm.String', filterable: true, searchable: false },
      { name: 'searchText', type: 'Edm.String', searchable: true, hidden: true },
      { name: 'presenterJson', type: 'Edm.String', searchable: false },
      { name: 'url', type: 'Edm.String', searchable: false },
      { name: 'linksJson', type: 'Edm.String', searchable: false },
      { name: 'indexedAt', type: 'Edm.DateTimeOffset', sortable: true, filterable: true },
    ],
  }
}
