import type { EntityExtension } from '@open-mercato/shared/modules/entities'

const entityExtensions: EntityExtension[] = [
  {
    base: 'catalog:catalog_product',
    extension: 'access_scope_fixtures:access_scope_fixture_product_supplier',
    join: { baseKey: 'id', extensionKey: 'product_id' },
    cardinality: 'one-to-many',
    description: 'Test-only supplier of a catalog product, used by the access scopes supplier restriction',
  },
]

export const extensions = entityExtensions
export default entityExtensions
