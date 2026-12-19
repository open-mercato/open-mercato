export const metadata = {
  id: 'sync_shopify',
  title: 'Shopify',
  description: 'Import Shopify products, customers, orders, and inventory into the catalog, CRM, sales, and WMS modules.',
  optionalRequires: ['wms'],
  requires: ['integrations', 'data_sync', 'catalog', 'customers', 'sales'],
}

export { features } from './acl'
