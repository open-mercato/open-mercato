import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import { buildCollectionTags } from '@open-mercato/shared/lib/crud/cache'
import handler, { metadata } from '../channel-visibility-changed'
import { buildPersonDetailCacheTags } from '../../lib/personDetailCacheTags'

/**
 * Flipping a whole mailbox's visibility changes which email rows the
 * person-detail read filter admits without writing any resource the cached
 * payload's tags observe, so this subscriber is the only thing that clears it.
 * The revoke direction is the one that matters: a teammate must not keep
 * reading now-private email out of a warm cache entry.
 */

function makeCtx(cache: unknown) {
  return { resolve: jest.fn().mockReturnValue(cache) as unknown as <T>(name: string) => T }
}

const payload = {
  channelId: 'c1',
  userId: 'u1',
  actorUserId: 'u1',
  previousVisibility: 'shared',
  nextVisibility: 'private',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

describe('customers subscriber: communication_channels.channel.visibility_changed', () => {
  it('subscribes to the hub event the set-visibility command emits', () => {
    expect(metadata.event).toBe('communication_channels.channel.visibility_changed')
    expect(metadata.id).toBe('customers:channel-visibility-changed')
  })

  it('is ephemeral, so the invalidation runs inline instead of waiting on the events worker', () => {
    // Under single-delivery a persistent subscriber runs ONLY in the worker,
    // which would leave the stale entry readable until the queue drains.
    expect(metadata.persistent).toBe(false)
  })

  it('invalidates the person-detail collection tags for the event scope', async () => {
    const deleteByTags = jest.fn().mockResolvedValue(0)
    await handler(payload, makeCtx({ deleteByTags }))

    expect(deleteByTags).toHaveBeenCalledTimes(1)
    expect(deleteByTags).toHaveBeenCalledWith(buildPersonDetailCacheTags('tenant-1', 'org-1'))
    // The interaction tags are the ones the widened/narrowed email rows live under.
    expect(deleteByTags.mock.calls[0][0].some((tag: string) => tag.includes('customers.interaction'))).toBe(true)
  })

  it('removes the warm person and company pages of that scope from a real cache, and nothing else', async () => {
    const cache = createCacheService({ strategy: 'memory' })
    const store = (tenantId: string, key: string, tags: string[]) =>
      runWithCacheTenant(tenantId, () => cache.set(key, { cached: key }, { ttl: 60_000, tags }))
    const read = (tenantId: string, key: string) => runWithCacheTenant(tenantId, () => cache.get(key))

    await store('tenant-1', 'person', buildPersonDetailCacheTags('tenant-1', 'org-1'))
    await store('tenant-1', 'company', buildCollectionTags('customers.interaction', 'tenant-1', ['org-1']))
    await store('tenant-1', 'other-organization', buildPersonDetailCacheTags('tenant-1', 'org-2'))
    await store('tenant-2', 'other-tenant', buildPersonDetailCacheTags('tenant-2', 'org-1'))

    await handler(payload, makeCtx(cache))

    await expect(read('tenant-1', 'person')).resolves.toBeNull()
    await expect(read('tenant-1', 'company')).resolves.toBeNull()
    await expect(read('tenant-1', 'other-organization')).resolves.toEqual({ cached: 'other-organization' })
    await expect(read('tenant-2', 'other-tenant')).resolves.toEqual({ cached: 'other-tenant' })
  })

  it('passes a null organization through rather than inventing a scope', async () => {
    const deleteByTags = jest.fn().mockResolvedValue(0)
    await handler({ ...payload, organizationId: null }, makeCtx({ deleteByTags }))
    expect(deleteByTags).toHaveBeenCalledWith(buildPersonDetailCacheTags('tenant-1', null))
  })

  it('fails closed on a payload with no tenant instead of clearing an unscoped tag set', async () => {
    const deleteByTags = jest.fn().mockResolvedValue(0)
    await handler({ ...payload, tenantId: undefined }, makeCtx({ deleteByTags }))
    expect(deleteByTags).not.toHaveBeenCalled()
  })

  it('does not throw when no cache is registered', async () => {
    await expect(handler(payload, makeCtx(undefined))).resolves.toBeUndefined()
  })

  it('swallows a cache failure — the channel write is already committed', async () => {
    const deleteByTags = jest.fn().mockRejectedValue(new Error('cache down'))
    await expect(handler(payload, makeCtx({ deleteByTags }))).resolves.toBeUndefined()
  })
})
