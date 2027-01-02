/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/core'
import { CacheService, runWithCacheTenant } from '@open-mercato/cache'
import { FeatureToggle } from '../../data/entities'
import { FeatureTogglesService } from '../feature-flag-check'

it('refreshes all tenants on global edits without losing tenant-specific overrides', async () => {
  const cache = new CacheService({ strategy: 'memory' })
  const toggle = { id: 'flag', identifier: 'checkout.enabled', type: 'boolean', defaultValue: false }
  const findOne = jest.fn(async (entity, query) => {
    if (entity === FeatureToggle) return toggle
    return query.tenantId === 'C' ? { value: false } : null
  })
  const service = new FeatureTogglesService(cache, { findOne } as unknown as EntityManager)
  const read = async (tenant: string) => {
    const result = await service.getBoolConfig(toggle.identifier, tenant)
    return result.ok && result.value
  }
  try {
    for (const tenant of ['A', 'B', 'C']) expect(await read(tenant)).toBe(false)
    expect(await read('B')).toBe(false)
    expect(findOne).toHaveBeenCalledTimes(6)
    toggle.defaultValue = true
    await runWithCacheTenant('A', () => service.invalidateIsEnabledCacheByIdentifierTag(toggle.identifier))
    expect(await read('A')).toBe(true)
    expect(await read('B')).toBe(true)
    expect(await read('C')).toBe(false)
    findOne.mockClear()
    await service.invalidateIsEnabledCacheByKey(toggle.identifier, 'A')
    expect(await read('B')).toBe(true)
    expect(findOne).not.toHaveBeenCalled()
    expect(await read('A')).toBe(true)
    expect(findOne).toHaveBeenCalledTimes(2)
  } finally {
    await cache.close?.()
  }
})
