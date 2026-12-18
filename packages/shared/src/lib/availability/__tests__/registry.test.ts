import {
  availabilityProviderRegistry,
  resolveAvailability,
  resolveSelectedAvailabilityProvider,
  AVAILABILITY_CATALOG_ONLY_PROVIDER_ID,
} from '../registry'
import type { AvailabilityModuleConfigReader } from '../registry'
import type { AvailabilityProvider, AvailabilityQuery, AvailabilityResult } from '../types'

function makeProvider(id: string, result: Partial<AvailabilityResult['byItem'][string]> = {}): AvailabilityProvider {
  return {
    id,
    async getAvailability(query: AvailabilityQuery): Promise<AvailabilityResult> {
      const byItem: AvailabilityResult['byItem'] = {}
      for (const item of query.items) {
        const key = `${item.catalogProductId}:${item.catalogVariantId ?? ''}`
        byItem[key] = {
          state: 'in_stock',
          availableQuantity: 100,
          canFulfil: true,
          leadTimeDays: null,
          releaseAt: null,
          isAuthoritative: true,
          policySourceId: null,
          ...result,
        }
      }
      return { byItem }
    },
  }
}

function makeQuery(overrides: Partial<AvailabilityQuery> = {}): AvailabilityQuery {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    items: [{ catalogProductId: 'product-1', catalogVariantId: 'variant-1', quantity: 1 }],
    ...overrides,
  }
}

describe('availabilityProviderRegistry', () => {
  beforeEach(() => {
    availabilityProviderRegistry.reset()
  })

  it('registers and retrieves providers by id', () => {
    const provider = makeProvider('alpha')
    availabilityProviderRegistry.register(provider)
    expect(availabilityProviderRegistry.get('alpha')).toBe(provider)
    expect(availabilityProviderRegistry.get('missing')).toBeNull()
  })

  it('is idempotent — replaces by id rather than duplicating', () => {
    const first = makeProvider('alpha')
    const second = makeProvider('alpha')
    availabilityProviderRegistry.register(first)
    availabilityProviderRegistry.register(second)
    expect(availabilityProviderRegistry.list()).toHaveLength(1)
    expect(availabilityProviderRegistry.get('alpha')).toBe(second)
  })

  it('lists providers in registration order', () => {
    availabilityProviderRegistry.register(makeProvider('first'))
    availabilityProviderRegistry.register(makeProvider('second'))
    expect(availabilityProviderRegistry.list().map((p) => p.id)).toEqual(['first', 'second'])
  })

  it('rejects a provider with an empty id', () => {
    expect(() => availabilityProviderRegistry.register({ id: '', getAvailability: async () => ({ byItem: {} }) })).toThrow()
  })
})

describe('resolveAvailability', () => {
  beforeEach(() => {
    availabilityProviderRegistry.reset()
  })

  it('falls back to catalog-only when nothing else is registered and selection is auto', async () => {
    availabilityProviderRegistry.register(makeProvider(AVAILABILITY_CATALOG_ONLY_PROVIDER_ID, { state: 'not_tracked', availableQuantity: null }))
    const result = await resolveAvailability(makeQuery())
    expect(result.byItem['product-1:variant-1'].state).toBe('not_tracked')
  })

  it("'auto' picks the highest-precedence non-catalog-only registrant", async () => {
    availabilityProviderRegistry.register(makeProvider(AVAILABILITY_CATALOG_ONLY_PROVIDER_ID, { state: 'not_tracked' }))
    availabilityProviderRegistry.register(makeProvider('wms', { state: 'in_stock' }))
    const result = await resolveAvailability(makeQuery())
    expect(result.byItem['product-1:variant-1'].state).toBe('in_stock')
  })

  it('honors an explicit selection via the injected module-config reader', async () => {
    availabilityProviderRegistry.register(makeProvider(AVAILABILITY_CATALOG_ONLY_PROVIDER_ID, { state: 'not_tracked' }))
    availabilityProviderRegistry.register(makeProvider('wms', { state: 'in_stock' }))
    const moduleConfig: AvailabilityModuleConfigReader = {
      getValue: async <T,>() => 'catalog-only' as T,
    }
    const result = await resolveAvailability(makeQuery(), { moduleConfig })
    expect(result.byItem['product-1:variant-1'].state).toBe('not_tracked')
  })

  it('falls back to catalog-only when the selected id is not currently registered', async () => {
    availabilityProviderRegistry.register(makeProvider(AVAILABILITY_CATALOG_ONLY_PROVIDER_ID, { state: 'not_tracked' }))
    const moduleConfig: AvailabilityModuleConfigReader = {
      getValue: async <T,>() => 'some-unregistered-provider' as T,
    }
    const result = await resolveAvailability(makeQuery(), { moduleConfig })
    expect(result.byItem['product-1:variant-1'].state).toBe('not_tracked')
  })

  it('defaults to auto when the module-config reader is omitted', async () => {
    availabilityProviderRegistry.register(makeProvider('wms', { state: 'in_stock' }))
    const result = await resolveAvailability(makeQuery())
    expect(result.byItem['product-1:variant-1'].state).toBe('in_stock')
  })

  it('forwards the calling request container to the selected provider', async () => {
    const getAvailability = jest.fn(async () => ({ byItem: {} }))
    availabilityProviderRegistry.register({ id: 'wms', getAvailability })
    const container = { resolve: <T,>(): T => undefined as T }
    await resolveAvailability(makeQuery(), { container })
    expect(getAvailability).toHaveBeenCalledWith(makeQuery(), { container })
  })

  it('passes a null container when the caller supplies none', async () => {
    const getAvailability = jest.fn(async () => ({ byItem: {} }))
    availabilityProviderRegistry.register({ id: 'wms', getAvailability })
    await resolveAvailability(makeQuery())
    expect(getAvailability).toHaveBeenCalledWith(makeQuery(), { container: null })
  })

  it('throws when no provider is registered at all', async () => {
    await expect(resolveAvailability(makeQuery())).rejects.toThrow()
  })
})

describe('resolveSelectedAvailabilityProvider', () => {
  function readerFor(selection: string): AvailabilityModuleConfigReader & { getValue: jest.Mock } {
    return { getValue: jest.fn(async () => selection) } as unknown as AvailabilityModuleConfigReader & { getValue: jest.Mock }
  }

  beforeEach(() => {
    availabilityProviderRegistry.reset()
    availabilityProviderRegistry.register(makeProvider(AVAILABILITY_CATALOG_ONLY_PROVIDER_ID))
  })

  it('picks the first registered non-fallback provider for auto and reads the tenant-scoped setting', async () => {
    availabilityProviderRegistry.register(makeProvider('wms'))
    const moduleConfig = readerFor('auto')
    const provider = await resolveSelectedAvailabilityProvider({ tenantId: 'tenant-1', moduleConfig })
    expect(provider?.id).toBe('wms')
    expect(moduleConfig.getValue).toHaveBeenCalledWith('availability', 'selectedProvider', {
      defaultValue: 'auto',
      scope: { tenantId: 'tenant-1' },
    })
  })

  it('returns catalog-only when the tenant selected it although wms is registered', async () => {
    availabilityProviderRegistry.register(makeProvider('wms'))
    const provider = await resolveSelectedAvailabilityProvider({ tenantId: 'tenant-1', moduleConfig: readerFor('catalog-only') })
    expect(provider?.id).toBe(AVAILABILITY_CATALOG_ONLY_PROVIDER_ID)
  })

  it('falls back to catalog-only for auto or wms when wms is not registered', async () => {
    expect((await resolveSelectedAvailabilityProvider({ tenantId: 'tenant-1' }))?.id).toBe(AVAILABILITY_CATALOG_ONLY_PROVIDER_ID)
    expect((await resolveSelectedAvailabilityProvider({ tenantId: 'tenant-1', moduleConfig: readerFor('wms') }))?.id).toBe(
      AVAILABILITY_CATALOG_ONLY_PROVIDER_ID,
    )
  })
})
