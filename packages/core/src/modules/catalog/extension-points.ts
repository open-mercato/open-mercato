import {
  crudFormExtensionHost,
  dataTableExtensionHost,
  defineModuleExtensionPoints,
  injectionExtensionHost,
} from '@open-mercato/shared/modules/widgets/extension-points'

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

export default extensionPoints
