import type { CatalogCommercialLookupsWidget } from '@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups'

const widget: CatalogCommercialLookupsWidget = {
  metadata: {
    id: 'sales.injection.catalog-commercial-lookups',
    title: 'Catalog commercial lookups',
    requiredModules: ['catalog'],
  },
  Widget: () => null,
  commercialLookups: {
    channelsPath: '/api/sales/channels',
    taxRatesPath: '/api/sales/tax-rates',
    taxSettingsHref: '/backend/config/sales?section=tax-rates',
  },
}

export default widget
