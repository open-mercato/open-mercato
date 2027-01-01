import {
  defineCommandBinding,
  defineDimension,
  defineFieldBinding,
  defineParentBinding,
  defineRelationshipBinding,
  defineRestrictionBinding,
  defineRoute,
  type AccessScopeDeclarations,
} from '@open-mercato/enterprise/modules/access_scopes/lib/declarations'

export const ACCESS_SCOPE_FIXTURE_SUPPLIER_DIMENSION = 'fixture_supplier'
export const ACCESS_SCOPE_FIXTURE_SUPPLIERS = ['north_supply', 'south_supply', 'east_supply'] as const

const PRODUCT = 'catalog:catalog_product'
const DEAL = 'customers:customer_deal'
const SUGGESTION = 'catalog:catalog_product_category_suggestion'
const PRODUCT_CHILDREN = [
  'catalog:catalog_product_variant',
  'catalog:catalog_offer',
  'catalog:catalog_product_unit_conversion',
  SUGGESTION,
] as const

export const accessScopes: AccessScopeDeclarations = {
  dimensions: [
    defineDimension({
      code: ACCESS_SCOPE_FIXTURE_SUPPLIER_DIMENSION,
      labelKey: 'access_scope_fixtures.dimensions.supplier',
      valueSource: {
        kind: 'static',
        values: ACCESS_SCOPE_FIXTURE_SUPPLIERS.map((value) => ({
          value,
          labelKey: `access_scope_fixtures.suppliers.${value}`,
        })),
      },
    }),
  ],
  bindings: [
    defineRestrictionBinding({
      entityId: PRODUCT,
      dimension: ACCESS_SCOPE_FIXTURE_SUPPLIER_DIMENSION,
      via: {
        extensionEntityId: 'access_scope_fixtures:access_scope_fixture_product_supplier',
        field: 'supplier_code',
        joinOn: 'product_id',
      },
    }),
    defineRelationshipBinding({
      entityId: PRODUCT,
      team: { kind: 'assignments' },
      hierarchy: true,
      recordFeatures: { read: 'catalog.products.view', write: 'catalog.products.manage' },
    }),
    ...PRODUCT_CHILDREN.map((entityId) => defineParentBinding({ entityId, parent: { entityId: PRODUCT, column: 'product_id' } })),
    defineFieldBinding({
      entityId: DEAL,
      readFeature: 'customers.deals.view',
      fields: ['value_amount', 'probability', 'description'],
      derived: { weighted_value: { derivedFrom: ['value_amount', 'probability'] } },
      sensitivity: { value_amount: 'confidential', weighted_value: 'confidential' },
    }),
  ],
  routes: [
    defineRoute({ entityId: PRODUCT, path: '/api/catalog/products/[id]/category-suggestion', idParam: 'id' }),
    defineRoute({ entityId: SUGGESTION, path: '/api/catalog/category-suggestions/[id]/accept', idParam: 'id' }),
    defineRoute({ entityId: SUGGESTION, path: '/api/catalog/category-suggestions/[id]/reject', idParam: 'id' }),
  ],
  commands: [
    defineCommandBinding({
      entityId: PRODUCT,
      commandIds: ['catalog.products.create', 'catalog.products.update', 'catalog.products.delete'],
    }),
    defineCommandBinding({
      entityId: 'catalog:catalog_product_variant',
      commandIds: ['catalog.variants.create', 'catalog.variants.update', 'catalog.variants.delete'],
    }),
    defineCommandBinding({
      entityId: 'catalog:catalog_offer',
      commandIds: ['catalog.offers.create', 'catalog.offers.update', 'catalog.offers.delete'],
    }),
    defineCommandBinding({
      entityId: 'catalog:catalog_product_unit_conversion',
      commandIds: [
        'catalog.product-unit-conversions.create',
        'catalog.product-unit-conversions.update',
        'catalog.product-unit-conversions.delete',
      ],
    }),
    defineCommandBinding({
      entityId: SUGGESTION,
      commandIds: ['catalog.category_suggestions.accept', 'catalog.category_suggestions.reject'],
      action: 'update',
    }),
  ],
}

export default accessScopes
