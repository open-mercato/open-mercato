import type { EntityManager } from '@mikro-orm/postgresql'
import type { AvailabilityQuery } from '@open-mercato/shared/lib/availability'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { WMS_AVAILABILITY_CACHE_TAG, computeAvailabilityCached } from '../../lib/availabilityCache'
import balanceSubscriber, { metadata as balanceMetadata } from '../invalidate-availability-cache'
import locationSubscriber, { metadata as locationMetadata } from '../invalidate-availability-cache-location'
import policySubscriber, { metadata as policyMetadata } from '../invalidate-availability-cache-policy'
import profileSubscriber, { metadata as profileMetadata } from '../invalidate-availability-cache-profile'

function makeContext() {
  const deleteByTags = jest.fn().mockResolvedValue(1)
  const cache = { get: jest.fn(), set: jest.fn(), deleteByTags }
  return {
    deleteByTags,
    ctx: {
      resolve: <T,>(name: string): T => {
        if (name === 'cache') return cache as unknown as T
        throw new Error(`not registered: ${name}`)
      },
    },
  }
}

describe('wms availability cache invalidation subscribers', () => {
  it.each([
    ['inventory balance', balanceSubscriber, balanceMetadata.event, 'wms.inventory_balance.updated'],
    ['availability policy', policySubscriber, policyMetadata.event, 'availability.policy.updated'],
    ['inventory profile', profileSubscriber, profileMetadata.event, 'wms.inventory_profile.updated'],
    ['warehouse location', locationSubscriber, locationMetadata.event, 'wms.location.updated'],
    ['inventory lot', balanceSubscriber, balanceMetadata.event, 'wms.inventory_lot.updated'],
  ])('drops the tenant availability cache when an %s changes', async (_label, subscriber, pattern, eventId) => {
    expect(matchEventPattern(eventId, pattern)).toBe(true)
    const { ctx, deleteByTags } = makeContext()
    await subscriber({ id: 'record-1', tenantId: 'tenant-1', organizationId: 'org-1' }, ctx)
    expect(deleteByTags).toHaveBeenCalledWith([WMS_AVAILABILITY_CACHE_TAG])
  })

  it('drops a cache warmed before a lot is put on hold, so the next check recomputes live', async () => {
    const em = { getConnection: () => ({ execute: jest.fn().mockResolvedValue([]) }) } as unknown as EntityManager
    const store = new Map<string, { value: unknown; tags: string[] }>()
    const cache = {
      get: jest.fn(async (key: string) => store.get(key)?.value ?? null),
      set: jest.fn(async (key: string, value: unknown, options?: { tags?: string[] }) => {
        store.set(key, { value, tags: options?.tags ?? [] })
      }),
      deleteByTags: jest.fn(async (tags: string[]) => {
        let count = 0
        for (const [key, entry] of store.entries()) {
          if (entry.tags.some((tag) => tags.includes(tag))) {
            store.delete(key)
            count += 1
          }
        }
        return count
      }),
    }
    const container = {
      resolve: <T,>(name: string): T => {
        if (name === 'cache') return cache as unknown as T
        throw new Error(`not registered: ${name}`)
      },
    }
    const query: AvailabilityQuery = {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      items: [{ catalogProductId: 'p1', catalogVariantId: 'v1', quantity: 1 }],
    }

    const first = await computeAvailabilityCached(em, container, query)
    expect(first.byItem['p1:v1'].isAuthoritative).toBe(true)

    const warmed = await computeAvailabilityCached(em, container, query)
    expect(warmed.byItem['p1:v1'].isAuthoritative).toBe(false)

    await balanceSubscriber({ id: 'lot-1', tenantId: 'tenant-1', organizationId: 'org-1' }, container)
    expect(cache.deleteByTags).toHaveBeenCalledWith([WMS_AVAILABILITY_CACHE_TAG])

    const afterHold = await computeAvailabilityCached(em, container, query)
    expect(afterHold.byItem['p1:v1'].isAuthoritative).toBe(true)
  })

  it('registers a distinct subscriber id per event pattern', () => {
    const ids = [balanceMetadata.id, locationMetadata.id, policyMetadata.id, profileMetadata.id]
    expect(new Set(ids).size).toBe(ids.length)
  })
})
