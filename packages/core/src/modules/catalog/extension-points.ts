import {
  crudFormExtensionHost,
  dataTableExtensionHost,
  defineModuleExtensionPoints,
  injectionExtensionHost,
} from '@open-mercato/shared/modules/widgets/extension-points'
import { defineReportEmbedHosts } from '@open-mercato/shared/modules/reports/embed-hosts'

export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'catalog',
  hosts: {
    commercialLookups: injectionExtensionHost({
      family: 'generic',
      spotId: 'catalog:commercial-lookups',
      supported: ['headless-widget'],
      dataContract: 'catalog.commercial-lookups.v1',
      source: 'components/useCatalogCommercialLookups.ts',
    }),
    productForm: crudFormExtensionHost({
      entityId: 'catalog.product',
      spotId: 'crud-form:catalog.product',
      source: 'backend/catalog/products/[id]/page.tsx',
    }),
    productsTable: dataTableExtensionHost({
      baseSpotId: 'data-table:catalog.products',
      tableId: 'catalog.products.list',
      source: 'components/products/ProductsDataTable.tsx',
    }),
    categoriesTable: dataTableExtensionHost({ tableId: 'catalog.categories.list', source: 'components/categories/CategoriesDataTable.tsx' }),
    pricesTable: dataTableExtensionHost({ tableId: 'catalog.prices.list', source: 'components/prices/PricesDataTable.tsx' }),
    priceKindsTable: dataTableExtensionHost({ tableId: 'catalog.price-kinds.list', source: 'components/PriceKindSettings.tsx' }),
    categorySuggestionsTable: dataTableExtensionHost({
      tableId: 'catalog.category-suggestions.list',
      source: 'components/categorySuggestions/CategorySuggestionsDataTable.tsx',
    }),
    variantsTable: dataTableExtensionHost({ tableId: 'catalog.variants.list', source: 'components/products/ProductVariantsDataTable.tsx' }),
  },
})

/**
 * The product page is a `CrudForm`, so report embeds use the form's stacked
 * injection spot (unchanged by the move to bottom placements). Reports spec
 * `2026-12-02-reports-record-page-embeds.md`.
 */
export const reportEmbedHosts = defineReportEmbedHosts([
  {
    spotId: 'crud-form:catalog.product',
    hostEntityId: 'catalog.product',
    entityId: 'catalog:catalog_product',
    labelKey: 'reports.embedSpots.catalogProduct',
    label: 'Catalog — product',
    placements: { bottom: extensionPoints.hosts.productForm.spotId },
    sampleListPath: '/api/catalog/products?pageSize=10',
    sampleDetailPath: '/api/catalog/products?id={id}&page=1&pageSize=1',
    sampleDetailShape: 'list-item',
    displayNamePath: 'title',
    bindableFields: [
      { path: 'id', labelKey: 'reports.embedSpots.fields.productId', label: 'Product ID', kind: 'id', target: 'catalog.products' },
      { path: 'title', labelKey: 'reports.embedSpots.fields.title', label: 'Title', kind: 'text' },
      { path: 'sku', labelKey: 'reports.embedSpots.fields.sku', label: 'SKU', kind: 'text' },
      { path: 'handle', labelKey: 'reports.embedSpots.fields.handle', label: 'Handle', kind: 'text' },
      { path: 'customFields.*', labelKey: 'reports.embedSpots.fields.customField', label: 'Custom field', kind: 'custom_field' },
    ],
  },
])

export default extensionPoints
