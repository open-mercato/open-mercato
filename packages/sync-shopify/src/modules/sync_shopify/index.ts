export const metadata = {
  id: 'sync_shopify',
  title: 'Shopify',
  description: 'Import Shopify products, customers, orders, and inventory into the catalog, CRM, sales, and WMS modules.',
  requires: ['integrations', 'data_sync', 'catalog', 'customers', 'sales', 'wms'],
}

export { features } from './acl'
