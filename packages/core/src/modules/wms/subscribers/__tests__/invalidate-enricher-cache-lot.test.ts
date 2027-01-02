import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { WMS_INVENTORY_CACHE_TAG } from '../../lib/enricherCacheTags'
import lotSubscriber, { metadata } from '../invalidate-enricher-cache-lot'

describe('wms inventory enricher cache invalidation on lot changes', () => {
  it.each(['wms.inventory_lot.created', 'wms.inventory_lot.updated', 'wms.inventory_lot.deleted'])(
    'drops the tenant inventory tag on %s',
    async (eventId) => {
      expect(matchEventPattern(eventId, metadata.event)).toBe(true)
      const deleteByTags = jest.fn().mockResolvedValue(1)
      const ctx = {
        resolve: <T,>(name: string): T => {
          if (name === 'cache') return { deleteByTags } as unknown as T
          throw new Error(`not registered: ${name}`)
        },
      }

      await lotSubscriber({ id: 'lot-1', tenantId: 'tenant-1', organizationId: 'org-1' }, ctx)

      expect(deleteByTags).toHaveBeenCalledWith([WMS_INVENTORY_CACHE_TAG])
    },
  )
})
