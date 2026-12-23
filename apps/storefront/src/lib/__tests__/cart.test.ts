import { buildCartRequest, CART_TOKEN_HEADER, OPTIMISTIC_LOCK_HEADER } from '@/lib/api-core'
import { toCartLineModels, toCartSummary } from '@/lib/cart-view'
import type { CartLine, CartView } from '@/lib/types'
import { buildProductDetail } from '@/test-support/fixtures'

const environment = { apiUrl: 'http://api.test', devStoreSlug: null, organizationId: null }
const incoming = { host: 'shop.test', acceptLanguage: 'pl-PL,pl;q=0.9', sessionToken: null }

function buildLine(overrides: Partial<CartLine> = {}): CartLine {
  return {
    id: 'line-1',
    productId: '6f1b1f58-52a8-4b57-9d0e-000000000101',
    variantId: '6f1b1f58-52a8-4b57-9d0e-000000000a03',
    sku: 'GUJI-1000-WHO',
    name: 'Guji Hambela',
    optionValues: { size: '1000', grind: 'whole' },
    quantity: '2',
    unitPriceNet: '341.46',
    unitPriceGross: '420.00',
    lineTotals: { netAmount: 682.93, grossAmount: 840, taxAmount: 157.07, discountAmount: 0 },
    origin: 'customer',
    availabilityState: { state: 'in_stock', canFulfil: true, leadTimeDays: null, releaseAt: null },
    ...overrides,
  }
}

function buildCart(overrides: Partial<CartView> = {}): CartView {
  return {
    updatedAt: '2026-11-20T10:00:00.000Z',
    status: 'active',
    currencyCode: 'PLN',
    locale: 'en',
    taxMode: 'gross',
    lines: [buildLine()],
    totals: { subtotalNetAmount: 682.93, subtotalGrossAmount: 840, discountTotalAmount: 0, taxTotalAmount: 157.07, grandTotalNetAmount: 682.93, grandTotalGrossAmount: 840 },
    promotions: [],
    itemCount: 2,
    lineCount: 1,
    ...overrides,
  }
}

describe('cart request', () => {
  it('addresses the cart by header, never caches and forwards the store host', () => {
    const { url, init } = buildCartRequest('/lines', incoming, environment, {
      method: 'POST',
      cartToken: 'token-1',
      body: { productId: 'p', quantity: '1' },
      expectedUpdatedAt: '2026-11-20T10:00:00.000Z',
      idempotencyKey: 'key-1',
    })
    const headers = init.headers as Record<string, string>
    expect(url).toBe('http://api.test/api/cart/current/lines')
    expect(init.cache).toBe('no-store')
    expect(init.method).toBe('POST')
    expect(headers[CART_TOKEN_HEADER]).toBe('token-1')
    expect(headers[OPTIMISTIC_LOCK_HEADER]).toBe('2026-11-20T10:00:00.000Z')
    expect(headers['Idempotency-Key']).toBe('key-1')
    expect(headers.Host).toBe('shop.test')
    expect(headers['Accept-Language']).toBe('pl-PL')
    expect(init.body).toBe('{"productId":"p","quantity":"1"}')
  })

  it('sends no token, lock or body for a read without a cart, and uses the dev store slug when set', () => {
    const { url, init } = buildCartRequest('', incoming, { ...environment, devStoreSlug: 'ziarno' }, { method: 'GET', cartToken: null })
    const headers = init.headers as Record<string, string>
    expect(url).toBe('http://api.test/api/cart/current?storeSlug=ziarno')
    expect(headers[CART_TOKEN_HEADER]).toBeUndefined()
    expect(headers[OPTIMISTIC_LOCK_HEADER]).toBeUndefined()
    expect(init.body).toBeUndefined()
  })
})

describe('cart view models', () => {
  const product = buildProductDetail()
  const products = new Map([[product.id, product]])

  it('joins a line with its product for the link, the photo, option labels and limits', () => {
    const [line] = toCartLineModels(buildCart(), products, environment, 'en')
    expect(line).toMatchObject({
      name: 'Guji Hambela',
      href: '/products/guji-hambela',
      imageUrl: 'http://api.test/media/guji.jpg',
      variantText: '1 kg, Whole bean',
      quantity: 2,
      unavailable: false,
      limits: { min: 1, step: 1, max: null },
    })
    expect(line.total).toContain('840.00')
  })

  it('falls back to the line data when the product can no longer be read', () => {
    const cart = buildCart({ lines: [buildLine({ availabilityState: { state: 'out_of_stock', canFulfil: false, leadTimeDays: null, releaseAt: null } })] })
    const [line] = toCartLineModels(cart, new Map(), environment, 'en')
    expect(line).toMatchObject({ name: 'Guji Hambela', href: null, imageUrl: null, variantText: '1000, whole', unavailable: true })
  })

  it('shows gross totals with the VAT share for consumers and net totals for net buyers', () => {
    const gross = toCartSummary(buildCart(), 'en')
    expect(gross.net).toBe(false)
    expect(gross.total).toContain('840.00')
    expect(gross.vat).toContain('157.07')
    expect(gross.discount).toBeNull()

    const net = toCartSummary(buildCart({ taxMode: 'net', totals: { subtotalNetAmount: 682.93, subtotalGrossAmount: 840, discountTotalAmount: 68.29, taxTotalAmount: 141.37, grandTotalNetAmount: 614.64, grandTotalGrossAmount: 756.01 } }), 'en')
    expect(net.net).toBe(true)
    expect(net.subtotal).toContain('682.93')
    expect(net.total).toContain('614.64')
    expect(net.discount).toMatch(/^−.*68\.29/)
  })
})
