// Step 2.3a — `selectUnits` (SPEC-055 §Evaluation Engine Data Flow Pass 3, §Data Models
// "Benefit"/"Quantity caps", §Amendment — 2026-09-07 B.1-B.4). All fixtures are pure
// in-memory objects — no DB, no helpers needed.

import { parseDecimal } from '@open-mercato/shared/lib/decimal'
import { floorNonNegativeQuotient, selectUnits } from '../unit-selection'
import type { EnrichedEvaluateItem, EvaluationContext, NormalizedBenefit } from '../types'

function item(overrides: Partial<EnrichedEvaluateItem> = {}): EnrichedEvaluateItem {
  return {
    lineId: 'line-1',
    productId: 'product-1',
    variantId: null,
    quantity: '1',
    unitPriceNet: '10.00',
    unitPriceGross: '12.00',
    priceIsPromotional: false,
    categoryIds: [],
    attributes: {},
    ...overrides,
  }
}

function context(overrides: Partial<EvaluationContext> = {}): EvaluationContext {
  return {
    items: [],
    currency: 'USD',
    evaluatedAt: '2026-06-15T00:00:00.000Z',
    buyer: { customerId: null, customerIds: [], customerGroupIds: [] },
    customerOrderCount: null,
    cartWeight: null,
    codes: [],
    appliedTags: [],
    excludeFlags: {},
    ...overrides,
  }
}

function benefit(
  type: string,
  appliesTo: 'order' | 'line' | 'unit',
  config: Record<string, unknown>,
): NormalizedBenefit {
  return { type, appliesTo, config }
}

describe('applies_to: order always returns an empty selection', () => {
  it('cart_discount ignores cart contents', () => {
    const b = benefit('cart_discount', 'order', {})
    const ctx = context({ items: [item({ lineId: 'line-1', quantity: '3' })] })
    expect(selectUnits(b, ctx)).toEqual({ lines: [], totalQuantity: 0 })
  })

  it('free_product ignores cart contents', () => {
    const b = benefit('free_product', 'order', { productId: null, categoryId: null, quantity: 1 })
    const ctx = context({ items: [item({ lineId: 'line-1', quantity: '3' })] })
    expect(selectUnits(b, ctx)).toEqual({ lines: [], totalQuantity: 0 })
  })
})

describe('product_discount under applies_to: line', () => {
  it('selector cart_order with no cap selects every qualifying line in array order', () => {
    const b = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-a', productId: 'p1', quantity: '2', unitPriceNet: '10.00' }),
      item({ lineId: 'line-b', productId: 'p1', quantity: '3', unitPriceNet: '5.00' }),
    ]
    const result = selectUnits(b, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-a', 'line-b'])
    expect(result.lines[0].appliedQuantity).toBe(2)
    expect(result.lines[1].appliedQuantity).toBe(3)
    expect(result.totalQuantity).toBe(5)
  })

  it('max_quantity 5 under applies_to: unit discounts 4 on the first eligible line, 1 on the second, none on the third', () => {
    const b = benefit('product_discount', 'unit', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: 5,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-a', productId: 'p1', quantity: '4', unitPriceNet: '10.00' }),
      item({ lineId: 'line-b', productId: 'p1', quantity: '4', unitPriceNet: '10.00' }),
      item({ lineId: 'line-c', productId: 'p1', quantity: '4', unitPriceNet: '10.00' }),
    ]
    const result = selectUnits(b, context({ items }))
    expect(result.lines).toEqual([
      expect.objectContaining({ lineId: 'line-a', lineQuantity: 4, appliedQuantity: 4 }),
      expect.objectContaining({ lineId: 'line-b', lineQuantity: 4, appliedQuantity: 1 }),
    ])
    expect(result.totalQuantity).toBe(5)
  })

  it('the same max_quantity 5 under applies_to: line covers only the first whole line and leaves the rest uncovered', () => {
    const b = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: 5,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-a', productId: 'p1', quantity: '4', unitPriceNet: '10.00' }),
      item({ lineId: 'line-b', productId: 'p1', quantity: '4', unitPriceNet: '10.00' }),
      item({ lineId: 'line-c', productId: 'p1', quantity: '4', unitPriceNet: '10.00' }),
    ]
    const result = selectUnits(b, context({ items }))
    expect(result.lines).toEqual([
      expect.objectContaining({ lineId: 'line-a', lineQuantity: 4, appliedQuantity: 4 }),
    ])
    expect(result.totalQuantity).toBe(4)
  })
})

describe('cheapest / most_expensive ordering', () => {
  const items = [
    item({ lineId: 'line-cheap', productId: 'p1', quantity: '1', unitPriceNet: '5.00' }),
    item({ lineId: 'line-mid', productId: 'p1', quantity: '1', unitPriceNet: '10.00' }),
    item({ lineId: 'line-expensive', productId: 'p1', quantity: '1', unitPriceNet: '20.00' }),
  ]

  it('cheapest spends a max_lines: 1 budget on the lowest-priced line', () => {
    const b = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cheapest',
      maxQuantity: null,
      maxLines: 1,
      quantityStep: null,
      nthPosition: null,
    })
    const result = selectUnits(b, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-cheap'])
  })

  it('most_expensive spends the same max_lines: 1 budget on the highest-priced line', () => {
    const b = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'most_expensive',
      maxQuantity: null,
      maxLines: 1,
      quantityStep: null,
      nthPosition: null,
    })
    const result = selectUnits(b, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-expensive'])
  })
})

describe('quantityStep under applies_to: unit', () => {
  it('a max_quantity that is not a multiple of quantityStep leaves a partial remainder undiscounted', () => {
    const b = benefit('product_discount', 'unit', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: 5,
      maxLines: null,
      quantityStep: 2,
      nthPosition: null,
    })
    const items = [item({ lineId: 'line-a', productId: 'p1', quantity: '6', unitPriceNet: '10.00' })]
    const result = selectUnits(b, context({ items }))
    expect(result.totalQuantity).toBe(4)
    expect(result.lines[0].appliedQuantity).toBe(4)
  })
})

describe('max_lines independently truncating a line-mode selection', () => {
  it('stops at max_lines: 2 even though max_quantity alone would allow every line', () => {
    const b = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: 100,
      maxLines: 2,
      quantityStep: null,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-a', productId: 'p1', quantity: '2', unitPriceNet: '10.00' }),
      item({ lineId: 'line-b', productId: 'p1', quantity: '2', unitPriceNet: '10.00' }),
      item({ lineId: 'line-c', productId: 'p1', quantity: '2', unitPriceNet: '10.00' }),
      item({ lineId: 'line-d', productId: 'p1', quantity: '2', unitPriceNet: '10.00' }),
    ]
    const result = selectUnits(b, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-a', 'line-b'])
    expect(result.totalQuantity).toBe(4)
  })
})

describe('nth selector', () => {
  it('selects exactly the candidate at the configured ascending-price position', () => {
    const b = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'nth',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: 2,
    })
    const items = [
      item({ lineId: 'line-a', productId: 'p1', quantity: '1', unitPriceNet: '20.00' }),
      item({ lineId: 'line-b', productId: 'p1', quantity: '1', unitPriceNet: '5.00' }),
      item({ lineId: 'line-c', productId: 'p1', quantity: '1', unitPriceNet: '10.00' }),
    ]
    // Ascending price order: line-b (5), line-c (10), line-a (20) — position 2 is line-c.
    const result = selectUnits(b, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-c'])
    expect(result.totalQuantity).toBe(1)
  })

  it('an out-of-range nthPosition returns an empty selection', () => {
    const b = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'nth',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: 10,
    })
    const items = [item({ lineId: 'line-a', productId: 'p1', quantity: '1', unitPriceNet: '20.00' })]
    expect(selectUnits(b, context({ items }))).toEqual({ lines: [], totalQuantity: 0 })
  })
})

describe('qualifying-item filters narrow the candidate set', () => {
  it('product_discount productId excludes items for other products even when they are first/cheapest', () => {
    const b = benefit('product_discount', 'line', {
      productId: 'p1',
      limitToCategoryId: null,
      selector: 'cheapest',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-other-product', productId: 'p2', quantity: '1', unitPriceNet: '0.50' }),
      item({ lineId: 'line-matching', productId: 'p1', quantity: '1', unitPriceNet: '50.00' }),
    ]
    const result = selectUnits(b, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-matching'])
  })

  it('product_discount limitToCategoryId excludes items outside the category even when cheapest', () => {
    const b = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: 'cat-1',
      selector: 'cheapest',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-cheap-wrong-cat', productId: 'p1', quantity: '1', unitPriceNet: '1.00', categoryIds: ['cat-2'] }),
      item({ lineId: 'line-in-cat', productId: 'p1', quantity: '1', unitPriceNet: '50.00', categoryIds: ['cat-1'] }),
    ]
    const result = selectUnits(b, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-in-cat'])
  })

  it('tiered_discount limitToCategoryId narrows the candidate set the same way', () => {
    const b = benefit('tiered_discount', 'line', {
      limitToCategoryId: 'cat-1',
      tiers: [],
      selector: 'cart_order',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-out', productId: 'p1', quantity: '1', categoryIds: ['cat-2'] }),
      item({ lineId: 'line-in', productId: 'p2', quantity: '1', categoryIds: ['cat-1'] }),
    ]
    const result = selectUnits(b, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-in'])
  })
})

describe('buy_x_get_y qualifying set is the reward side, not the trigger side', () => {
  it('a trigger-matching item that is not the reward product is never selected; the reward-matching item is', () => {
    const b = benefit('buy_x_get_y', 'unit', {
      triggerProductId: 'trigger-product',
      triggerCategoryId: null,
      triggerQuantity: 2,
      rewardProductId: 'reward-product',
      rewardVariantId: null,
      rewardQuantity: 1,
      selector: 'cart_order',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-trigger', productId: 'trigger-product', quantity: '2' }),
      item({ lineId: 'line-reward', productId: 'reward-product', quantity: '1' }),
    ]
    const result = selectUnits(b, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-reward'])
  })
})

describe('tie-break determinism (TC-PROM-064)', () => {
  it('two lines tying on unit price are always ordered by lineId ascending, across repeated calls', () => {
    const b = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cheapest',
      maxQuantity: null,
      maxLines: 1,
      quantityStep: null,
      nthPosition: null,
    })
    // Declared out of lineId order on purpose — the array position must not decide the
    // tie-break.
    const items = [
      item({ lineId: 'line-z', productId: 'p1', quantity: '1', unitPriceNet: '10.00' }),
      item({ lineId: 'line-a', productId: 'p1', quantity: '1', unitPriceNet: '10.00' }),
    ]
    const ctx = context({ items })
    const first = selectUnits(b, ctx)
    const second = selectUnits(b, ctx)
    expect(first).toEqual(second)
    expect(first.lines.map((l) => l.lineId)).toEqual(['line-a'])
  })
})

describe('fractional quantities never discount more than line quantity (#13922)', () => {
  const unitBenefit = (type: string, extra: Record<string, unknown> = {}) =>
    benefit(type, 'unit', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
      ...extra,
    })

  it.each([
    ['0.5', 0],
    ['0.99999999999999999', 0],
    ['1', 1],
    ['1.0001', 1],
    ['2.5', 2],
    ['0', 0],
    ['-1.5', 0],
  ])('product_discount under applies_to: unit floors quantity %s to %i whole unit(s)', (qty, expectedUnits) => {
    const result = selectUnits(
      unitBenefit('product_discount', { maxQuantity: 2 }),
      context({ items: [item({ lineId: 'line-a', productId: 'p1', quantity: qty })] }),
    )
    if (expectedUnits === 0) {
      expect(result).toEqual({ lines: [], totalQuantity: 0 })
      return
    }
    expect(result.lines).toEqual([
      expect.objectContaining({
        lineId: 'line-a',
        lineQuantity: Number(qty),
        appliedQuantity: expectedUnits,
      }),
    ])
    expect(result.totalQuantity).toBe(expectedUnits)
  })

  it.each([
    ['buy_x_get_y', { rewardProductId: 'p1', rewardVariantId: null }],
    ['tiered_discount', { tiers: [] }],
  ])('%s under applies_to: unit floors fractional quantities 0.5, 1, 1.0001, 2.5', (type, extra) => {
    const cases: Array<[string, number]> = [
      ['0.5', 0],
      ['1', 1],
      ['1.0001', 1],
      ['2.5', 2],
    ]
    for (const [qty, expectedUnits] of cases) {
      const result = selectUnits(
        unitBenefit(type, extra),
        context({ items: [item({ lineId: 'line-a', productId: 'p1', quantity: qty })] }),
      )
      expect(result.totalQuantity).toBe(expectedUnits)
      if (expectedUnits === 0) {
        expect(result.lines).toEqual([])
      } else {
        expect(result.lines[0].appliedQuantity).toBe(expectedUnits)
        expect(result.lines[0].appliedQuantity).toBeLessThanOrEqual(result.lines[0].lineQuantity)
      }
    }
  })

  it('nth selector under applies_to: unit never selects a phantom fractional unit', () => {
    const nth = (pos: number) => unitBenefit('product_discount', { selector: 'nth', nthPosition: pos })

    expect(selectUnits(nth(1), context({ items: [item({ quantity: '0.5' })] }))).toEqual({
      lines: [],
      totalQuantity: 0,
    })
    expect(selectUnits(nth(1), context({ items: [item({ quantity: '1.0001' })] })).lines).toEqual([
      expect.objectContaining({ lineQuantity: 1.0001, appliedQuantity: 1 }),
    ])
    expect(selectUnits(nth(2), context({ items: [item({ quantity: '1.0001' })] }))).toEqual({
      lines: [],
      totalQuantity: 0,
    })
    expect(selectUnits(nth(2), context({ items: [item({ quantity: '2.5' })] })).lines).toEqual([
      expect.objectContaining({ lineQuantity: 2.5, appliedQuantity: 1 }),
    ])
    expect(selectUnits(nth(3), context({ items: [item({ quantity: '2.5' })] }))).toEqual({
      lines: [],
      totalQuantity: 0,
    })
    const mixed = [
      item({ lineId: 'line-sub-unit', productId: 'p1', quantity: '0.5', unitPriceNet: '1.00' }),
      item({ lineId: 'line-real', productId: 'p1', quantity: '2.5', unitPriceNet: '10.00' }),
    ]
    expect(selectUnits(nth(1), context({ items: mixed })).lines).toEqual([
      expect.objectContaining({ lineId: 'line-real', lineQuantity: 2.5, appliedQuantity: 1 }),
    ])
  })

  it('quantityStep respects floored whole-unit count', () => {
    const b = unitBenefit('product_discount', { quantityStep: 2 })
    expect(selectUnits(b, context({ items: [item({ quantity: '1.5' })] }))).toEqual({
      lines: [],
      totalQuantity: 0,
    })
    expect(selectUnits(b, context({ items: [item({ quantity: '2.5' })] })).totalQuantity).toBe(2)
  })

  it('applies_to: line keeps fractional weight/length quantities unchanged and omits non-positive lines', () => {
    const lineBenefit = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    })
    for (const qty of ['0.5', '1', '1.0001', '2.5']) {
      const result = selectUnits(lineBenefit, context({ items: [item({ quantity: qty })] }))
      expect(result.lines).toEqual([
        expect.objectContaining({ lineQuantity: Number(qty), appliedQuantity: Number(qty) }),
      ])
    }
    expect(selectUnits(lineBenefit, context({ items: [item({ quantity: '0' }), item({ lineId: 'neg', quantity: '-2' })] }))).toEqual({
      lines: [],
      totalQuantity: 0,
    })
    const lineNth = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'nth',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: 1,
    })
    expect(selectUnits(lineNth, context({ items: [item({ quantity: '0' })] }))).toEqual({
      lines: [],
      totalQuantity: 0,
    })
  })

  it('applies_to: line with nth skips zero/invalid lines before indexing (M1)', () => {
    const lineNth = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'nth',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: 1,
    })
    const items = [
      item({ lineId: 'line-zero', productId: 'p1', quantity: '0', unitPriceNet: '1.00' }),
      item({ lineId: 'line-real', productId: 'p1', quantity: '2', unitPriceNet: '10.00' }),
    ]
    expect(selectUnits(lineNth, context({ items })).lines).toEqual([
      expect.objectContaining({ lineId: 'line-real', lineQuantity: 2, appliedQuantity: 2 }),
    ])
  })

  it('applies_to: line uses exact decimal budget math so 0.3 + 0.6 + 0.1 fits maxQuantity 1 (M2)', () => {
    const lineBenefit = benefit('product_discount', 'line', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: 1,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-a', productId: 'p1', quantity: '0.3' }),
      item({ lineId: 'line-b', productId: 'p1', quantity: '0.6' }),
      item({ lineId: 'line-c', productId: 'p1', quantity: '0.1' }),
    ]
    const result = selectUnits(lineBenefit, context({ items }))
    expect(result.lines.map((l) => l.lineId)).toEqual(['line-a', 'line-b', 'line-c'])
    expect(result.totalQuantity).toBe(1)
  })

  it('handles huge quantities in O(lines) without hanging or OOM and guards non-positive quantityStep (H1, L4)', () => {
    const huge = item({ lineId: 'line-huge', productId: 'p1', quantity: '1000000000000000' })
    const capped = selectUnits(unitBenefit('product_discount', { maxQuantity: 2 }), context({ items: [huge] }))
    expect(capped.totalQuantity).toBe(2)
    expect(capped.lines[0].appliedQuantity).toBe(2)

    const nth = selectUnits(unitBenefit('product_discount', { selector: 'nth', nthPosition: 1 }), context({ items: [huge] }))
    expect(nth.totalQuantity).toBe(1)
    expect(nth.lines[0].appliedQuantity).toBe(1)

    const zeroStep = selectUnits(unitBenefit('product_discount', { quantityStep: 0 }), context({ items: [item({ quantity: '2' })] }))
    expect(zeroStep).toEqual({ lines: [], totalQuantity: 0 })
  })

  it('ignores non-finite/malformed quantities, sub-unit lines do not consume maxLines, and multi-line fractional caps work', () => {
    const malformed = [
      item({ lineId: 'nan', productId: 'p1', quantity: 'NaN' }),
      item({ lineId: 'inf', productId: 'p1', quantity: 'Infinity' }),
      item({ lineId: 'abc', productId: 'p1', quantity: 'abc' }),
    ]
    expect(selectUnits(unitBenefit('product_discount'), context({ items: malformed }))).toEqual({
      lines: [],
      totalQuantity: 0,
    })

    const cheapestMaxLines = unitBenefit('product_discount', { selector: 'cheapest', maxLines: 1 })
    const mixed = [
      item({ lineId: 'line-sub', productId: 'p1', quantity: '0.5', unitPriceNet: '1.00' }),
      item({ lineId: 'line-full', productId: 'p1', quantity: '1.5', unitPriceNet: '10.00' }),
    ]
    expect(selectUnits(cheapestMaxLines, context({ items: mixed })).lines).toEqual([
      expect.objectContaining({ lineId: 'line-full', lineQuantity: 1.5, appliedQuantity: 1 }),
    ])

    const multiFractional = [
      item({ lineId: 'line-a', productId: 'p1', quantity: '1.5' }),
      item({ lineId: 'line-b', productId: 'p1', quantity: '1.5' }),
    ]
    const result = selectUnits(unitBenefit('product_discount', { maxQuantity: 3 }), context({ items: multiFractional }))
    expect(result.lines.map((l) => [l.lineId, l.appliedQuantity])).toEqual([
      ['line-a', 1],
      ['line-b', 1],
    ])
    expect(result.totalQuantity).toBe(2)
  })

  it('does not merge duplicate lineId items into appliedQuantity > lineQuantity (L3)', () => {
    const duplicate = [
      item({ lineId: 'dup', productId: 'p1', quantity: '1.5', unitPriceNet: '10.00' }),
      item({ lineId: 'dup', productId: 'p1', quantity: '1.5', unitPriceNet: '10.00' }),
    ]
    const result = selectUnits(unitBenefit('product_discount'), context({ items: duplicate }))
    expect(result.lines).toHaveLength(2)
    for (const line of result.lines) {
      expect(line.appliedQuantity).toBeLessThanOrEqual(line.lineQuantity)
    }
  })

  it('fails closed without throwing on extreme/non-finite config values and fractional nthPosition (F3, F5)', () => {
    const baseItem = [item({ lineId: 'line-a', productId: 'p1', quantity: '2' })]
    const nines300 = `${'9'.repeat(300)}.5`

    for (const badMax of [Number.NaN, Infinity, -Infinity, 1e308, 0, -5]) {
      expect(() =>
        selectUnits(unitBenefit('product_discount', { maxQuantity: badMax }), context({ items: baseItem })),
      ).not.toThrow()
      expect(selectUnits(unitBenefit('product_discount', { maxQuantity: badMax }), context({ items: baseItem }))).toEqual({
        lines: [],
        totalQuantity: 0,
      })
    }

    for (const badStep of [Number.NaN, Infinity, -Infinity, -2, 0]) {
      expect(selectUnits(unitBenefit('product_discount', { quantityStep: badStep }), context({ items: baseItem }))).toEqual({
        lines: [],
        totalQuantity: 0,
      })
    }

    for (const badNth of [1.5, 1e308, Number.NaN, 0, -1]) {
      expect(selectUnits(unitBenefit('product_discount', { selector: 'nth', nthPosition: badNth }), context({ items: baseItem }))).toEqual({
        lines: [],
        totalQuantity: 0,
      })
    }

    expect(() =>
      selectUnits(unitBenefit('product_discount'), context({ items: [item({ quantity: nines300 })] })),
    ).not.toThrow()

    const maxLinesNan = selectUnits(unitBenefit('product_discount', { maxLines: Number.NaN }), context({ items: baseItem }))
    expect(maxLinesNan).toEqual({ lines: [], totalQuantity: 0 })

    const subnormalLine = selectUnits(
      benefit('product_discount', 'line', {
        productId: null,
        limitToCategoryId: null,
        selector: 'cart_order',
        maxQuantity: null,
        maxLines: null,
        quantityStep: null,
        nthPosition: null,
      }),
      context({ items: [item({ quantity: '1e-400' })] }),
    )
    expect(subnormalLine).toEqual({ lines: [], totalQuantity: 0 })

    const nines52 = `0.${'9'.repeat(52)}`
    const noOvershootStep = floorNonNegativeQuotient(parseDecimal(nines52)!, parseDecimal('0.5')!)
    expect(noOvershootStep?.toFixed()).toBe('1')
    const overshootStep = floorNonNegativeQuotient(parseDecimal('2')!, parseDecimal(`1.${'0'.repeat(51)}1`)!)
    expect(overshootStep?.toFixed()).toBe('1')

    const diff299Dividend = `${'9'.repeat(299)}.${'9'.repeat(52)}`
    expect(floorNonNegativeQuotient(parseDecimal(diff299Dividend)!, parseDecimal('0.1')!)?.toFixed()).toBe('9'.repeat(300))

    const duplicateTie = [
      item({ lineId: 'same', productId: 'p1', quantity: '1', unitPriceNet: '10.00' }),
      item({ lineId: 'same', productId: 'p2', quantity: '1', unitPriceNet: '10.00' }),
    ]
    const pickedDup = selectUnits(unitBenefit('product_discount', { maxLines: 1 }), context({ items: duplicateTie }))
    expect(pickedDup.lines).toHaveLength(1)
    expect(pickedDup.lines[0].productId).toBe('p1')
  })
})

describe('huge quantities evaluate in O(lines) without memory exhaustion (#13921)', () => {
  it('evaluates 999,999,999,999 units under applies_to: unit quickly across selectors and caps', () => {
    const items = [
      item({ lineId: 'line-expensive', productId: 'p1', quantity: '999999999999', unitPriceNet: '25.00', unitPriceGross: '30.00' }),
      item({ lineId: 'line-cheap', productId: 'p1', quantity: '999999999999', unitPriceNet: '10.00', unitPriceGross: '12.00' }),
    ]
    const ctx = context({ items })

    const startedAt = performance.now()

    const unbounded = selectUnits(
      benefit('product_discount', 'unit', {
        productId: null,
        limitToCategoryId: null,
        selector: 'cheapest',
        maxQuantity: null,
        maxLines: null,
        quantityStep: null,
        nthPosition: null,
      }),
      ctx,
    )
    expect(unbounded.lines).toEqual([
      expect.objectContaining({ lineId: 'line-cheap', lineQuantity: 999_999_999_999, appliedQuantity: 999_999_999_999 }),
      expect.objectContaining({ lineId: 'line-expensive', lineQuantity: 999_999_999_999, appliedQuantity: 999_999_999_999 }),
    ])
    expect(unbounded.totalQuantity).toBe(1_999_999_999_998)

    const stepped = selectUnits(
      benefit('product_discount', 'unit', {
        productId: null,
        limitToCategoryId: null,
        selector: 'cart_order',
        maxQuantity: null,
        maxLines: 1,
        quantityStep: 2,
        nthPosition: null,
      }),
      ctx,
    )
    expect(stepped.lines).toEqual([
      expect.objectContaining({ lineId: 'line-expensive', appliedQuantity: 999_999_999_998 }),
    ])
    expect(stepped.totalQuantity).toBe(999_999_999_998)

    const capped = selectUnits(
      benefit('product_discount', 'unit', {
        productId: null,
        limitToCategoryId: null,
        selector: 'most_expensive',
        maxQuantity: 5,
        maxLines: null,
        quantityStep: 2,
        nthPosition: null,
      }),
      ctx,
    )
    expect(capped.lines).toEqual([
      expect.objectContaining({ lineId: 'line-expensive', appliedQuantity: 4 }),
    ])
    expect(capped.totalQuantity).toBe(4)

    const nthFirstLine = selectUnits(
      benefit('product_discount', 'unit', {
        productId: null,
        limitToCategoryId: null,
        selector: 'nth',
        maxQuantity: null,
        maxLines: null,
        quantityStep: null,
        nthPosition: 999_999_999_999,
      }),
      ctx,
    )
    expect(nthFirstLine.lines).toEqual([expect.objectContaining({ lineId: 'line-cheap', appliedQuantity: 1 })])
    expect(nthFirstLine.totalQuantity).toBe(1)

    const nthSecondLine = selectUnits(
      benefit('product_discount', 'unit', {
        productId: null,
        limitToCategoryId: null,
        selector: 'nth',
        maxQuantity: null,
        maxLines: null,
        quantityStep: null,
        nthPosition: 1_000_000_000_000,
      }),
      ctx,
    )
    expect(nthSecondLine.lines).toEqual([expect.objectContaining({ lineId: 'line-expensive', appliedQuantity: 1 })])
    expect(nthSecondLine.totalQuantity).toBe(1)

    const nthOutOfRange = selectUnits(
      benefit('product_discount', 'unit', {
        productId: null,
        limitToCategoryId: null,
        selector: 'nth',
        maxQuantity: null,
        maxLines: null,
        quantityStep: null,
        nthPosition: 1_999_999_999_999,
      }),
      ctx,
    )
    expect(nthOutOfRange).toEqual({ lines: [], totalQuantity: 0 })

    expect(performance.now() - startedAt).toBeLessThan(100)
  })

  it('floors fractional quantities and ignores zero or non-positive caps under applies_to: unit', () => {
    const baseConfig = {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: null,
      maxLines: null,
      quantityStep: null,
      nthPosition: null,
    }
    const items = [
      item({ lineId: 'line-sub-unit', productId: 'p1', quantity: '0.5', unitPriceNet: '10.00' }),
      item({ lineId: 'line-fractional', productId: 'p1', quantity: '2.75', unitPriceNet: '10.00' }),
      item({ lineId: 'line-zero', productId: 'p1', quantity: '0', unitPriceNet: '10.00' }),
    ]

    const result = selectUnits(benefit('product_discount', 'unit', baseConfig), context({ items }))
    expect(result.lines).toEqual([
      expect.objectContaining({ lineId: 'line-fractional', lineQuantity: 2.75, appliedQuantity: 2 }),
    ])
    expect(result.totalQuantity).toBe(2)

    expect(
      selectUnits(benefit('product_discount', 'unit', { ...baseConfig, maxQuantity: 0 }), context({ items })),
    ).toEqual({ lines: [], totalQuantity: 0 })
    expect(
      selectUnits(benefit('product_discount', 'unit', { ...baseConfig, maxLines: 0 }), context({ items })),
    ).toEqual({ lines: [], totalQuantity: 0 })
    expect(
      selectUnits(benefit('product_discount', 'unit', { ...baseConfig, quantityStep: 0 }), context({ items })),
    ).toEqual({ lines: [], totalQuantity: 0 })
    expect(
      selectUnits(benefit('product_discount', 'unit', { ...baseConfig, selector: 'nth', nthPosition: 1.5 }), context({ items })),
    ).toEqual({ lines: [], totalQuantity: 0 })
  })

  it('skips lines that cannot fit a full quantityStep without consuming maxLines budget', () => {
    const b = benefit('product_discount', 'unit', {
      productId: null,
      limitToCategoryId: null,
      selector: 'cart_order',
      maxQuantity: null,
      maxLines: 1,
      quantityStep: 2,
      nthPosition: null,
    })
    const items = [
      item({ lineId: 'line-single', productId: 'p1', quantity: '1', unitPriceNet: '10.00' }),
      item({ lineId: 'line-pair', productId: 'p1', quantity: '4', unitPriceNet: '10.00' }),
    ]
    const result = selectUnits(b, context({ items }))
    expect(result.lines).toEqual([expect.objectContaining({ lineId: 'line-pair', appliedQuantity: 4 })])
    expect(result.totalQuantity).toBe(4)
  })
})
