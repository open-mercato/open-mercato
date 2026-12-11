import type { AssignmentLinkProvider, AssignmentLinkSpec } from '@open-mercato/core/modules/attachments/lib/assignment-link-spec'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'

export const catalogAttachmentAssignmentLinks: AssignmentLinkProvider = () => {
  const catalog = getEntityIds(false).catalog
  const specs: Record<string, AssignmentLinkSpec> = {}
  const product = catalog?.catalog_product
  if (!product) return specs

  specs[product] = {
    readPolicies: [{ route: 'catalog/products', feature: 'catalog.products.view' }],
    labelFields: ['title', 'sku', 'handle'],
    buildHref: ({ id }) => `/backend/catalog/products/${encodeURIComponent(id)}`,
  }
  if (catalog.catalog_product_variant) {
    specs[catalog.catalog_product_variant] = {
      readPolicies: [{ route: 'catalog/variants', feature: 'catalog.products.view' }],
      labelFields: ['name', 'sku'],
      extraFields: ['product_id'],
      parent: { entityId: product, table: 'catalog_products', foreignKey: 'product_id', route: 'catalog/products' },
      buildHref: ({ id, field }) => {
        const productId = field('product_id')
        return productId
          ? `/backend/catalog/products/${encodeURIComponent(productId)}/variants/${encodeURIComponent(id)}`
          : null
      },
    }
  }
  return specs
}
