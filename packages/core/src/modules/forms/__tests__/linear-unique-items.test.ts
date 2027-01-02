import {
  canonicalizeJsonValue,
  findDuplicateArrayItemIndices,
} from '../schema/linear-unique-items'

describe('linear-unique-items (#14958)', () => {
  it('distinguishes JSON types accurately while honoring numeric and object-key equality', () => {
    expect(findDuplicateArrayItemIndices([1, '1', true, false, null, '', 0])).toBeNull()
    expect(findDuplicateArrayItemIndices([1, 1.0])).toEqual({ firstIndex: 0, duplicateIndex: 1 })
    expect(findDuplicateArrayItemIndices([0, -0])).toEqual({ firstIndex: 0, duplicateIndex: 1 })
    expect(findDuplicateArrayItemIndices([{ a: 1, b: 2 }, { b: 2, a: 1 }])).toEqual({ firstIndex: 0, duplicateIndex: 1 })
    expect(findDuplicateArrayItemIndices([[1, 2], [2, 1]])).toBeNull()
    expect(findDuplicateArrayItemIndices([[1, 2], [1, 2]])).toEqual({ firstIndex: 0, duplicateIndex: 1 })
    expect(
      findDuplicateArrayItemIndices([
        { a: '1,b:2', c: 3 },
        { a: '1', b: 2, c: 3 },
      ]),
    ).toBeNull()
    expect(
      findDuplicateArrayItemIndices([
        { nested: [{ x: 1, y: true }, { y: false, x: 2 }] },
        { nested: [{ y: true, x: 1 }, { x: 2, y: false }] },
      ]),
    ).toEqual({ firstIndex: 0, duplicateIndex: 1 })
  })

  it('handles deeply nested values iteratively without stack overflow and guards cycles', () => {
    let deepA: unknown = { leaf: 'a' }
    let deepB: unknown = { leaf: 'a' }
    for (let depth = 0; depth < 3_000; depth += 1) {
      deepA = [deepA]
      deepB = [deepB]
    }
    expect(findDuplicateArrayItemIndices([deepA, deepB])).toEqual({ firstIndex: 0, duplicateIndex: 1 })

    const shared = { k: 'same' }
    expect(findDuplicateArrayItemIndices([shared, shared])).toEqual({ firstIndex: 0, duplicateIndex: 1 })

    const cyclicA: Record<string, unknown> = { k: 1 }
    cyclicA.self = cyclicA
    const cyclicB: Record<string, unknown> = { k: 1 }
    cyclicB.self = cyclicB
    expect(canonicalizeJsonValue(cyclicA)).toContain('[Circular]')
    expect(findDuplicateArrayItemIndices([cyclicA, cyclicB])).toEqual({ firstIndex: 0, duplicateIndex: 1 })
  })

  it('validates 18,000 distinct small objects in linear time without quadratic slowdown', () => {
    const distinct = Array.from({ length: 18_000 }, (_, index) => ({ k: index }))
    const startedAt = Date.now()
    expect(findDuplicateArrayItemIndices(distinct)).toBeNull()
    expect(Date.now() - startedAt).toBeLessThan(1_000)

    const withLateDuplicate = [...distinct, { k: 0 }]
    const dupStart = Date.now()
    expect(findDuplicateArrayItemIndices(withLateDuplicate)).toEqual({ firstIndex: 0, duplicateIndex: 18_000 })
    expect(Date.now() - dupStart).toBeLessThan(1_000)
  })
})
