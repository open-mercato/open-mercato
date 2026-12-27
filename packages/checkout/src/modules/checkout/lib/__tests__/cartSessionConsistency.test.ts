import {
  assertCartMatchesCheckoutScope,
  assertCartReadyForCheckout,
  resolveCheckoutSalesChannelId,
  resolveCheckoutStoreContext,
} from '../cartSessionConsistency'

const base = { tenantId: 'tenant-1', organizationId: 'org-1', channel: 'storefront', currencyCode: 'EUR' }
const request = new Request('https://shop-a.example.com/api/checkout/sessions')

function containerWith(registrations: Record<string, unknown>) {
  return { resolve: jest.fn((name: string) => registrations[name]) }
}

function storeContextService(result: { storeId: string; salesChannelId: string | null } | Error) {
  return {
    resolve: jest.fn(async () => {
      if (result instanceof Error) throw result
      return {
        store: { id: result.storeId },
        channel: result.salesChannelId ? { salesChannelId: result.salesChannelId } : null,
      }
    }),
  }
}

function mismatch(reason: string) {
  return expect.objectContaining({
    status: 409,
    body: expect.objectContaining({ code: 'cart_store_mismatch', reason }),
  })
}

describe('assertCartMatchesCheckoutScope (C9)', () => {
  it('passes when every field matches', () => {
    expect(() => assertCartMatchesCheckoutScope({
      cart: { ...base, storeId: 'store-a' },
      session: base,
      resolvedStoreId: 'store-a',
    })).not.toThrow()
  })

  it.each([
    ['tenant_organization', { tenantId: 'tenant-2' }],
    ['tenant_organization', { organizationId: 'org-2' }],
    ['channel', { channel: 'api' }],
    ['currency', { currencyCode: 'USD' }],
  ])('refuses a %s difference', (reason, sessionOverride) => {
    expect(() => assertCartMatchesCheckoutScope({
      cart: { ...base, storeId: null },
      session: { ...base, ...sessionOverride },
      resolvedStoreId: null,
    })).toThrow(mismatch(reason))
  })

  it('refuses a cart presented on another store and never compares a store-less cart on store (X13)', () => {
    expect(() => assertCartMatchesCheckoutScope({
      cart: { ...base, storeId: 'store-a' },
      session: base,
      resolvedStoreId: 'store-b',
    })).toThrow(mismatch('store'))
    expect(() => assertCartMatchesCheckoutScope({
      cart: { ...base, storeId: 'store-a' },
      session: base,
      resolvedStoreId: null,
    })).toThrow(mismatch('store'))
    expect(() => assertCartMatchesCheckoutScope({
      cart: { ...base, channel: 'api', storeId: null },
      session: { ...base, channel: 'api' },
      resolvedStoreId: 'store-b',
    })).not.toThrow()
  })
})

describe('resolveCheckoutStoreContext', () => {
  it('does not resolve anything for a store-less cart that carries its sales channel', async () => {
    const container = containerWith({})
    await expect(resolveCheckoutStoreContext(container, { storeId: null, channel: 'api', salesChannelId: 'ch-1' }, request))
      .resolves.toBeNull()
    expect(container.resolve).not.toHaveBeenCalled()
  })

  it('resolves the store context fresh, once', async () => {
    const service = storeContextService({ storeId: 'store-a', salesChannelId: 'ch-default' })
    await expect(resolveCheckoutStoreContext(
      containerWith({ storeContextService: service }),
      { storeId: 'store-a', channel: 'storefront', salesChannelId: null },
      request,
    )).resolves.toEqual({ store: { id: 'store-a' }, channel: { salesChannelId: 'ch-default' } })
    expect(service.resolve).toHaveBeenCalledTimes(1)
    expect(service.resolve).toHaveBeenCalledWith(request, { fresh: true })
  })

  it.each([
    ['without storeContextService', {}, request],
    ['without a request', { storeContextService: storeContextService({ storeId: 'store-a', salesChannelId: null }) }, null],
  ])('answers 503 for a storefront cart %s', async (_label, registrations, presented) => {
    await expect(resolveCheckoutStoreContext(
      containerWith(registrations),
      { storeId: 'store-a', channel: 'storefront', salesChannelId: null },
      presented,
    )).rejects.toEqual(expect.objectContaining({
      status: 503,
      body: expect.objectContaining({ code: 'checkout_sessions_unavailable' }),
    }))
  })

  it('answers 503 when the store context fails server-side', async () => {
    const misconfigured = Object.assign(new Error('store_misconfigured'), { status: 503 })
    await expect(resolveCheckoutStoreContext(
      containerWith({ storeContextService: storeContextService(misconfigured) }),
      { storeId: 'store-a', channel: 'storefront', salesChannelId: 'ch-a' },
      request,
    )).rejects.toEqual(expect.objectContaining({
      status: 503,
      body: expect.objectContaining({ code: 'checkout_sessions_unavailable' }),
    }))
  })

  it('treats a refused host as no store and rethrows any other failure', async () => {
    const refused = Object.assign(new Error('store_out_of_scope'), { status: 403 })
    const cart = { storeId: 'store-a', channel: 'storefront', salesChannelId: null }
    await expect(resolveCheckoutStoreContext(containerWith({ storeContextService: storeContextService(refused) }), cart, request))
      .resolves.toBeNull()
    const broken = new Error('connection reset')
    await expect(resolveCheckoutStoreContext(containerWith({ storeContextService: storeContextService(broken) }), cart, request))
      .rejects.toBe(broken)
  })
})

describe('resolveCheckoutSalesChannelId (§7.1 check 5)', () => {
  const storeContext = { store: { id: 'store-a' }, channel: { salesChannelId: 'ch-default' } }

  it('prefers the cart channel, then the storefront default binding', () => {
    expect(resolveCheckoutSalesChannelId({ channel: 'storefront', salesChannelId: 'ch-cart' }, storeContext)).toBe('ch-cart')
    expect(resolveCheckoutSalesChannelId({ channel: 'storefront', salesChannelId: null }, storeContext)).toBe('ch-default')
    expect(resolveCheckoutSalesChannelId({ channel: 'storefront', salesChannelId: null }, null)).toBeNull()
    expect(resolveCheckoutSalesChannelId({ channel: 'api', salesChannelId: null }, storeContext)).toBeNull()
  })
})

describe('assertCartReadyForCheckout', () => {
  it('returns the resolved channel after the store check, from one store-context resolution', async () => {
    const service = storeContextService({ storeId: 'store-a', salesChannelId: 'ch-default' })
    await expect(assertCartReadyForCheckout({
      container: containerWith({ storeContextService: service }),
      cart: { ...base, storeId: 'store-a', salesChannelId: null },
      session: base,
      request,
    })).resolves.toEqual({ salesChannelId: 'ch-default' })
    expect(service.resolve).toHaveBeenCalledTimes(1)
  })

  it('refuses a storefront cart on the wrong store with cart_store_mismatch', async () => {
    await expect(assertCartReadyForCheckout({
      container: containerWith({ storeContextService: storeContextService({ storeId: 'store-b', salesChannelId: 'ch-b' }) }),
      cart: { ...base, storeId: 'store-a', salesChannelId: 'ch-a' },
      session: base,
      request,
    })).rejects.toEqual(mismatch('store'))
  })

  it.each([
    ['another tenant', { tenantId: 'tenant-2', organizationId: 'org-1' }],
    ['another organization', { tenantId: 'tenant-1', organizationId: 'org-2' }],
  ])('answers the unknown-cart 404 when the store belongs to %s', async (_label, scope) => {
    const service = { resolve: jest.fn(async () => ({ store: { id: 'store-a' }, channel: { salesChannelId: 'ch-a' }, ...scope })) }
    await expect(assertCartReadyForCheckout({
      container: containerWith({ storeContextService: service }),
      cart: { ...base, storeId: 'store-a', salesChannelId: null },
      session: base,
      request,
    })).rejects.toEqual(expect.objectContaining({ status: 404 }))
  })

  it('accepts a store of the cart scope', async () => {
    const service = { resolve: jest.fn(async () => ({ store: { id: 'store-a' }, channel: { salesChannelId: 'ch-a' }, tenantId: 'tenant-1', organizationId: 'org-1' })) }
    await expect(assertCartReadyForCheckout({
      container: containerWith({ storeContextService: service }),
      cart: { ...base, storeId: 'store-a', salesChannelId: null },
      session: base,
      request,
    })).resolves.toEqual({ salesChannelId: 'ch-a' })
  })

  it('refuses a cart without a sales channel with 422 sales_channel_unresolved', async () => {
    await expect(assertCartReadyForCheckout({
      container: containerWith({}),
      cart: { ...base, channel: 'api', storeId: null, salesChannelId: null },
      session: { ...base, channel: 'api' },
      request,
    })).rejects.toEqual(expect.objectContaining({
      status: 422,
      body: expect.objectContaining({ code: 'sales_channel_unresolved' }),
    }))
    await expect(assertCartReadyForCheckout({
      container: containerWith({ storeContextService: storeContextService({ storeId: 'store-a', salesChannelId: null }) }),
      cart: { ...base, storeId: 'store-a', salesChannelId: null },
      session: base,
      request,
    })).rejects.toEqual(expect.objectContaining({ status: 422 }))
  })
})
