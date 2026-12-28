import { priceReductions, percentBelow } from '@/lib/product'
import { MAX_HIGHLIGHTS, readAttributes, readHighlights, readRating, readReviews, readSafety, starFills } from '@/lib/product-extras'
import { buildPrice } from '@/test-support/fixtures'

describe('price reductions', () => {
  it('measures a price against a higher reference only', () => {
    expect(percentBelow(309.99, 569.99)).toBe(46)
    expect(percentBelow(100, 100)).toBeNull()
    expect(percentBelow(100, null)).toBeNull()
  })

  it('reports nothing outside a promotion', () => {
    expect(priceReductions(buildPrice({ amount: 99, originalAmount: 129, isPromotion: false }))).toEqual({ regular: null, lowestPrior: null })
    expect(priceReductions(buildPrice({ amount: 99, isPromotion: true, originalAmount: 129, lowestPriorAmount: 99 }))).toEqual({ regular: 23, lowestPrior: null })
    expect(priceReductions(null)).toEqual({ regular: null, lowestPrior: null })
  })
})

describe('product extras', () => {
  it('accepts a rating only with reviews behind it and a score on the scale', () => {
    expect(readRating({ rating: { average: 4.7, count: 3 } })).toEqual({ average: 4.7, count: 3 })
    expect(readRating({ rating: { average: 4.7, count: 0 } })).toBeNull()
    expect(readRating({ rating: { average: 7, count: 3 } })).toBeNull()
    expect(readRating({})).toBeNull()
  })

  it('rounds stars to the nearest half', () => {
    expect(starFills(4.7)).toEqual(['full', 'full', 'full', 'full', 'half'])
    expect(starFills(4.8)).toEqual(['full', 'full', 'full', 'full', 'full'])
    expect(starFills(3)).toEqual(['full', 'full', 'full', 'empty', 'empty'])
    expect(starFills(0.2)).toEqual(['empty', 'empty', 'empty', 'empty', 'empty'])
  })

  it('drops empty reviews, blank attributes and repeated highlights', () => {
    expect(readReviews({ reviews: [{ id: 'a', author: 'M', rating: 5, createdAt: '2026-11-18', body: ' ' }, { id: 'b', author: 'T', rating: 4, createdAt: '2026-11-02', body: 'Good' }] })).toHaveLength(1)
    expect(readAttributes({ attributes: [{ code: 'x', label: 'Origin', value: ' Kenya ' }, { code: 'y', label: 'Roast', value: '' }] })).toEqual([{ label: 'Origin', value: 'Kenya' }])
    expect(readHighlights({ highlights: ['Leather', 'Leather', ' ', 'Vegan', 'Recycled'] })).toEqual(['Leather', 'Vegan'])
    expect(readHighlights({ highlights: ['a', 'b', 'c'] })).toHaveLength(MAX_HIGHLIGHTS)
    expect(readHighlights({})).toEqual([])
  })

  it('shows the safety section only when there is something to show', () => {
    expect(readSafety({})).toBeNull()
    expect(readSafety({ safety: { manufacturer: { name: ' ', address: '', contact: '' }, warnings: ' ' } })).toBeNull()
    expect(readSafety({ safety: { warnings: 'Keep dry' } })).toEqual({ manufacturer: null, responsiblePerson: null, warnings: 'Keep dry' })
  })
})
