/** @jest-environment node */
import { createMemoryStrategy, type CacheStrategy } from '@open-mercato/cache'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { buildDeliveryRateCacheKey, getOrComputeDeliveryOptions } from '../deliveryRateCache'
import type { QuotedDeliveryOption } from '../deliveryRateQuote'

const mockReportTelemetryError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

const scope = { tenantId: 'tenant-1', organizationId: 'org-1', sessionId: 'session-1' }

const option: QuotedDeliveryOption = {
  deliveryMethodCode: 'flat_rate',
  providerKey: null,
  serviceCode: null,
  label: 'checkout.delivery.flatRateLabel',
  labelKey: 'checkout.delivery.flatRateLabel',
  cost: restoreMoney({ amount: '14.90', currencyCode: 'PLN', currencyDecimalPlaces: 2 }),
  estimatedDays: null,
  source: 'flat_rate',
  taxRate: '23',
}

function containerWith(cache: CacheStrategy | null) {
  return {
    resolve: jest.fn((name: string) => {
      if (name === 'cache' && cache) return cache
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    }),
  }
}

describe('getOrComputeDeliveryOptions (§5.3 cache)', () => {
  it('computes once and serves the cache on a repeated identical request', async () => {
    const container = containerWith(createMemoryStrategy())
    const compute = jest.fn(async () => [option])

    await expect(getOrComputeDeliveryOptions(container, scope, 'address-a', 'cart-a', compute)).resolves.toEqual([option])
    await expect(getOrComputeDeliveryOptions(container, scope, 'address-a', 'cart-a', compute)).resolves.toEqual([option])
    expect(compute).toHaveBeenCalledTimes(1)
  })

  it('recomputes when the address hash changes, including from no address to an address', async () => {
    const container = containerWith(createMemoryStrategy())
    const compute = jest.fn(async () => [option])

    await getOrComputeDeliveryOptions(container, scope, null, 'cart-a', compute)
    await getOrComputeDeliveryOptions(container, scope, 'address-a', 'cart-a', compute)
    await getOrComputeDeliveryOptions(container, scope, 'address-b', 'cart-a', compute)
    expect(compute).toHaveBeenCalledTimes(3)
  })

  it('recomputes when the cart hash changes', async () => {
    const container = containerWith(createMemoryStrategy())
    const compute = jest.fn(async () => [option])

    await getOrComputeDeliveryOptions(container, scope, 'address-a', 'cart-a', compute)
    await getOrComputeDeliveryOptions(container, scope, 'address-a', 'cart-b', compute)
    expect(compute).toHaveBeenCalledTimes(2)
  })

  it('recomputes and never throws when the cache is missing or failing', async () => {
    const compute = jest.fn(async () => [option])
    await expect(getOrComputeDeliveryOptions(containerWith(null), scope, 'address-a', 'cart-a', compute)).resolves.toEqual([option])

    const failing = {
      ...createMemoryStrategy(),
      get: jest.fn(async () => { throw new Error('redis down') }),
      set: jest.fn(async () => { throw new Error('redis down') }),
    } as unknown as CacheStrategy
    await expect(getOrComputeDeliveryOptions(containerWith(failing), scope, 'address-a', 'cart-a', compute)).resolves.toEqual([option])
    expect(compute).toHaveBeenCalledTimes(2)
    const reportedCodes = mockReportTelemetryError.mock.calls.map((call) => (call[1] as { code: string }).code)
    expect(reportedCodes).toEqual(expect.arrayContaining(['checkout.delivery_cache_read_failed', 'checkout.delivery_cache_write_failed']))
  })

  it('keys by tenant, organization and session, and writes with the five-minute TTL and the tenant tag', async () => {
    expect(buildDeliveryRateCacheKey(scope, 'address-a', 'cart-a')).toBe('checkout:delivery-rates:tenant-1:org-1:session-1:address-a:cart-a')
    expect(buildDeliveryRateCacheKey(scope, null, 'cart-a')).toBe('checkout:delivery-rates:tenant-1:org-1:session-1:none:cart-a')
    expect(buildDeliveryRateCacheKey({ ...scope, sessionId: 'session-2' }, 'address-a', 'cart-a')).not.toBe(
      buildDeliveryRateCacheKey(scope, 'address-a', 'cart-a'),
    )

    const memory = createMemoryStrategy()
    const setSpy = jest.spyOn(memory, 'set')
    await getOrComputeDeliveryOptions(containerWith(memory), scope, 'address-a', 'cart-a', async () => [option])
    expect(setSpy).toHaveBeenCalledWith(
      'checkout:delivery-rates:tenant-1:org-1:session-1:address-a:cart-a',
      [{ ...option, cost: { amount: '14.9', currencyCode: 'PLN', currencyDecimalPlaces: 2 } }],
      { ttl: 5 * 60 * 1000, tags: ['checkout:delivery-rates:tenant-1'] },
    )
  })

  it('restores a cached snapshot as Money at the precision it was quoted with', async () => {
    const container = containerWith(createMemoryStrategy())
    const kwd = { ...option, cost: restoreMoney({ amount: '2.001', currencyCode: 'KWD', currencyDecimalPlaces: 3 }) }

    await getOrComputeDeliveryOptions(container, scope, 'address-a', 'cart-a', async () => [kwd])
    const [cached] = await getOrComputeDeliveryOptions(container, scope, 'address-a', 'cart-a', jest.fn())

    expect(cached.cost.amount.toFixed()).toBe('2.001')
    expect(cached.cost.currency).toMatchObject({ code: 'KWD', decimalPlaces: 3 })
  })

  it.each([
    ['a bare decimal-string cost', [{ ...option, cost: '14.90' }]],
    ['a cost without the snapshot precision', [{ ...option, cost: { amount: '14.90', currencyCode: 'PLN' } }]],
    ['an empty list', []],
  ])('recomputes instead of serving a cache entry with %s', async (_label, entry) => {
    const memory = createMemoryStrategy()
    await memory.set(buildDeliveryRateCacheKey(scope, 'address-a', 'cart-a'), entry)
    const compute = jest.fn(async () => [option])

    await expect(getOrComputeDeliveryOptions(containerWith(memory), scope, 'address-a', 'cart-a', compute)).resolves.toEqual([option])
    expect(compute).toHaveBeenCalledTimes(1)
  })

  it('never caches a 422', async () => {
    const memory = createMemoryStrategy()
    const container = containerWith(memory)
    const refusal = new CrudHttpError(422, { error: '[internal] none', code: 'delivery_unavailable' })
    const compute = jest.fn()
      .mockRejectedValueOnce(refusal)
      .mockResolvedValueOnce([option])

    await expect(getOrComputeDeliveryOptions(container, scope, 'address-a', 'cart-a', compute)).rejects.toBe(refusal)
    await expect(getOrComputeDeliveryOptions(container, scope, 'address-a', 'cart-a', compute)).resolves.toEqual([option])
    expect(compute).toHaveBeenCalledTimes(2)
  })
})
