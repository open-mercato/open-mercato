import { createInventoryEnricherCacheHandler } from '../lib/inventoryEnricherCacheSubscriber'

// Available skips held, quarantined, expired and deleted lots, and a lot edit
// writes no balance, so lot events have to drop the inventory tag themselves.
export const metadata = {
  event: 'wms.inventory_lot.*',
  persistent: false,
  id: 'wms:invalidate-enricher-cache-lot',
}

export default createInventoryEnricherCacheHandler('inventory')
