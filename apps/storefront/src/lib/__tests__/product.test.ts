import { computeDiscountPercent, productHref, resolveProductBadge } from '@/lib/product'
import { buildPrice, buildProduct } from '@/test-support/fixtures'

const promotion = buildPrice({ amount: 99, formatted: '99,00 zł', isPromotion: true, originalAmount: 129, formattedOriginal: '129,00 zł' })

describe('product helpers', () => {
  it('links by handle and falls back to the id', () => {
    expect(productHref({ id: 'p 1', handle: 'guji-hambela' })).toBe('/products/guji-hambela')
    expect(productHref({ id: 'p 1', handle: null })).toBe('/products/p%201')
  })

  it('computes the discount only for a real promotion', () => {
    expect(computeDiscountPercent(buildProduct({ price: promotion }))).toBe(23)
    expect(computeDiscountPercent(buildProduct())).toBeNull()
    expect(computeDiscountPercent(buildProduct({ price: null }))).toBeNull()
  })

  it('puts sold out ahead of the discount, and the discount ahead of low stock', () => {
    const soldOut = { state: 'out_of_stock' as const, canFulfil: false, leadTimeDays: null, releaseAt: null }
    const lowStock = { state: 'low_stock' as const, canFulfil: true, leadTimeDays: null, releaseAt: null }
    expect(resolveProductBadge(buildProduct({ price: promotion, availability: soldOut }))).toMatchObject({ kind: 'availability', variant: 'sold-out' })
    expect(resolveProductBadge(buildProduct({ price: promotion, availability: lowStock }))).toMatchObject({ kind: 'discount' })
    expect(resolveProductBadge(buildProduct({ availability: lowStock }))).toMatchObject({ variant: 'low-stock' })
    expect(resolveProductBadge(buildProduct())).toBeNull()
  })
})
