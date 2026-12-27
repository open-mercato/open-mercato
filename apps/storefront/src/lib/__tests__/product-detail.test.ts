import { findTier, initialSelection, isChoiceAvailable, resolveQuantityLimits, resolveVariant, selectChoice, selectableOptions } from '@/lib/product-detail'
import { buildProductDetail } from '@/test-support/fixtures'

const product = buildProductDetail()
const options = selectableOptions(product)

describe('product detail helpers', () => {
  it('starts from the variant the API selected', () => {
    expect(initialSelection(product)).toEqual({ size: '250', grind: 'whole' })
    expect(initialSelection({ variants: [], selectedVariantId: null })).toEqual({})
  })

  it('resolves the variant only when every option matches', () => {
    expect(resolveVariant(product.variants, options, { size: '1000', grind: 'whole' })?.name).toBe('1 kg, Whole bean')
    expect(resolveVariant(product.variants, options, { size: '1000' })).toBeNull()
    expect(resolveVariant([], options, {})).toBeNull()
  })

  it('offers a choice only when a fulfillable variant exists for it with the other choices', () => {
    const selection = { size: '250', grind: 'whole' }
    expect(isChoiceAvailable(product.variants, options, selection, 'grind', 'espresso')).toBe(false)
    expect(isChoiceAvailable(product.variants, options, { ...selection, size: '1000' }, 'grind', 'espresso')).toBe(true)
    expect(isChoiceAvailable(product.variants, options, selection, 'size', '1000')).toBe(true)
    expect(isChoiceAvailable(product.variants, options, selection, 'size', '500')).toBe(false)
  })

  it('turns quantity rules into stepper limits', () => {
    expect(resolveQuantityLimits({ minOrderQuantity: null, maxOrderQuantity: null, quantityIncrement: null })).toEqual({ min: 1, step: 1, max: null })
    expect(resolveQuantityLimits({ minOrderQuantity: 6, maxOrderQuantity: 240, quantityIncrement: 6 })).toEqual({ min: 6, step: 6, max: 240 })
    expect(resolveQuantityLimits({ minOrderQuantity: null, maxOrderQuantity: 2, quantityIncrement: 6 })).toEqual({ min: 6, step: 6, max: null })
  })

  it('finds the price tier for a quantity', () => {
    const tiers = [
      { minQuantity: 1, maxQuantity: 5, amount: 84, formatted: '84,00 zł' },
      { minQuantity: 6, maxQuantity: null, amount: 79, formatted: '79,00 zł' },
    ]
    expect(findTier(tiers, 5)?.amount).toBe(84)
    expect(findTier(tiers, 6)?.amount).toBe(79)
    expect(findTier(tiers, 0)).toBeNull()
  })
})

describe('options without a schema', () => {
  const availability = { state: 'in_stock' as const, canFulfil: true, leadTimeDays: null, releaseAt: null }
  const variants = [
    { ...product.variants[0], id: 'a', optionValues: { size: 'Medium', color: 'Rosewood' }, availability },
    { ...product.variants[0], id: 'b', optionValues: { size: 'Large', color: 'Celestial' }, availability },
  ]

  it('reads the choices from the variants when the product declares no option schema', () => {
    const derived = selectableOptions({ optionSchema: null, variants })
    expect(derived.map((option) => [option.code, option.label, option.choices?.map((choice) => choice.code)])).toEqual([
      ['size', 'Size', ['Medium', 'Large']],
      ['color', 'Color', ['Rosewood', 'Celestial']],
    ])
    expect(resolveVariant(variants, derived, { size: 'Large', color: 'Celestial' })?.id).toBe('b')
  })

  it('keeps a choice open when its combination is not sold, and moves the other choices on pick', () => {
    const derived = selectableOptions({ optionSchema: null, variants })
    const selection = { size: 'Medium', color: 'Rosewood' }
    expect(isChoiceAvailable(variants, derived, selection, 'color', 'Celestial')).toBe(true)
    expect(selectChoice(variants, derived, selection, 'color', 'Celestial')).toEqual({ size: 'Large', color: 'Celestial' })
    expect(selectChoice(variants, derived, selection, 'size', 'Medium')).toEqual(selection)
  })

  it('refuses a choice whose combination exists and is sold out', () => {
    const derived = selectableOptions({ optionSchema: null, variants })
    const soldOut = [variants[0], { ...variants[1], optionValues: { size: 'Medium', color: 'Celestial' }, availability: { ...availability, state: 'out_of_stock' as const, canFulfil: false } }]
    expect(isChoiceAvailable(soldOut, derived, { size: 'Medium', color: 'Rosewood' }, 'color', 'Celestial')).toBe(false)
  })

  it('offers nothing to pick for a single variant', () => {
    expect(selectableOptions({ optionSchema: null, variants: variants.slice(0, 1) })).toEqual([])
  })
})
