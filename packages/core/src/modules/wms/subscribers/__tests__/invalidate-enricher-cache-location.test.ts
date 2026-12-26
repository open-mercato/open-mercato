import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import handler, { metadata } from '../invalidate-enricher-cache-location'
import { WMS_INVENTORY_CACHE_TAG, WMS_WAREHOUSE_CACHE_TAG } from '../../lib/enricherCacheTags'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'

describe('wms:invalidate-enricher-cache-location', () => {
  it('subscribes to location updates', () => {
    expect(metadata).toEqual({
      event: 'wms.location.updated',
      persistent: false,
      id: 'wms:invalidate-enricher-cache-location',
    })
  })

  it("drops the event tenant's inventory enrichment and keeps other tenants' entries", async () => {
    const cache = createCacheService({ strategy: 'memory' })
    const container = { resolve: <T,>(name: string) => (name === 'cache' ? cache : undefined) as T }

    await runWithCacheTenant(TENANT_A, () =>
      cache.set('stock-summary', 5, { tags: [WMS_INVENTORY_CACHE_TAG] }),
    )
    await runWithCacheTenant(TENANT_A, () =>
      cache.set('warehouse-names', 'Main', { tags: [WMS_WAREHOUSE_CACHE_TAG] }),
    )
    await runWithCacheTenant(TENANT_B, () =>
      cache.set('stock-summary', 7, { tags: [WMS_INVENTORY_CACHE_TAG] }),
    )

    await handler({ id: 'loc-1', locationId: 'loc-1', tenantId: TENANT_A }, { resolve: container.resolve })

    await expect(runWithCacheTenant(TENANT_A, () => cache.get('stock-summary'))).resolves.toBeNull()
    await expect(runWithCacheTenant(TENANT_A, () => cache.get('warehouse-names'))).resolves.toBe('Main')
    await expect(runWithCacheTenant(TENANT_B, () => cache.get('stock-summary'))).resolves.toBe(7)
  })
})
