import { createInventoryEnricherCacheHandler } from '../lib/inventoryEnricherCacheSubscriber'

export const metadata = {
  event: 'wms.location.updated',
  persistent: false,
  id: 'wms:invalidate-enricher-cache-location',
}

export default createInventoryEnricherCacheHandler('inventory')
