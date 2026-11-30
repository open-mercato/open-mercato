import type { CatalogCommercialLookupsWidget } from '@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups'

const widget: CatalogCommercialLookupsWidget = {
  metadata: {
    id: 'customers.injection.catalog-customer-lookups',
    title: 'Catalog customer lookups',
    requiredModules: ['catalog'],
  },
  Widget: () => null,
  commercialLookups: { customersPath: '/api/customers/people' },
}

export default widget
