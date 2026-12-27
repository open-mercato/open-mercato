import { computeAssistedSellingRequestDigest } from '../requestDigest'

describe('computeAssistedSellingRequestDigest', () => {
  it('ignores key order and treats undefined like null', () => {
    const left = computeAssistedSellingRequestDigest({ lines: [{ productId: 'a', quantity: '1' }], note: undefined })
    const right = computeAssistedSellingRequestDigest({ note: null, lines: [{ quantity: '1', productId: 'a' }] })
    expect(left).toBe(right)
    expect(left).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes with any value, and with line order', () => {
    const base = computeAssistedSellingRequestDigest({ lines: [{ productId: 'a' }, { productId: 'b' }], note: 'x' })
    expect(computeAssistedSellingRequestDigest({ lines: [{ productId: 'a' }, { productId: 'b' }], note: 'y' })).not.toBe(base)
    expect(computeAssistedSellingRequestDigest({ lines: [{ productId: 'b' }, { productId: 'a' }], note: 'x' })).not.toBe(base)
  })

  it('separates author, re-author and merge digests', () => {
    const reauthor = computeAssistedSellingRequestDigest({ reauthorOf: 'p1', note: null })
    const merge = computeAssistedSellingRequestDigest({ reauthorOnMergeOf: 'p1', targetCartId: 'c1' })
    expect(reauthor).not.toBe(merge)
  })
})
