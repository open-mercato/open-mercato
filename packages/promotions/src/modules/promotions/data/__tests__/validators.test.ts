// QA F2 (High, confirmed live): `promotionUpdateSchema`/`promotionCodeUpdateSchema` were
// derived from a base shape whose fields carried their own `.default(...)`. Zod v4 still
// applies a field's own default when that key is omitted from the input, even once
// `.partial()` makes the key optional at the schema-container level — so an update body
// that omitted `active`/`tags`/etc. got those keys silently filled with CREATE-time
// defaults instead of staying `undefined`. Live repro: `PUT /api/promotions/{id}
// { id, eligibleCurrencies: ['USD'] }` also set `active=false` and `tags=[]` on a
// promotion that was previously active with tags. Mirrors the same assertions already
// proven for `customer_groups` in
// `customer_groups/api/customer-groups/__tests__/validators.test.ts`.

import {
  promotionCreateSchema,
  promotionUpdateSchema,
  promotionCodeCreateSchema,
  promotionCodeUpdateSchema,
  clearableEndOfDayDateSchema,
  benefitInputSchema,
  promotionCurrencyGuardSchema,
  ruleInputSchema,
  ruleInputSchemaFull,
  PROMOTIONS_HIDDEN_RULE_TYPES,
  PROMOTIONS_HIDDEN_BENEFIT_TYPES,
  MAX_EVALUATE_ITEM_QUANTITY,
  evaluateItemSchema,
  evaluateInputSchema,
} from '../validators'

const PROMOTION_ID = '11111111-1111-4111-8111-111111111111'
const CODE_ID = '22222222-2222-4222-8222-222222222222'

describe('promotion update schema', () => {
  it('does not inject create-time defaults into a partial promotion update (QA F2 live repro)', () => {
    const parsed = promotionUpdateSchema.parse({ id: PROMOTION_ID, eligibleCurrencies: ['USD'] })

    expect(parsed.active).toBeUndefined()
    expect(parsed.tags).toBeUndefined()
    expect(parsed.cumulative).toBeUndefined()
    expect(parsed.excludedTags).toBeUndefined()
    expect(parsed.excludeFlags).toBeUndefined()
    expect(parsed.eligibleCurrencies).toEqual(['USD'])
  })

  it('still carries explicitly sent flags on a promotion update', () => {
    const parsed = promotionUpdateSchema.parse({
      id: PROMOTION_ID,
      active: false,
      tags: [],
      cumulative: false,
      excludedTags: ['x'],
      excludeFlags: { gift: true },
    })

    expect(parsed.active).toBe(false)
    expect(parsed.tags).toEqual([])
    expect(parsed.cumulative).toBe(false)
    expect(parsed.excludedTags).toEqual(['x'])
    expect(parsed.excludeFlags).toEqual({ gift: true })
  })
})

describe('promotion create schema', () => {
  it('keeps the defaults on promotion create when omitted (regression guard)', () => {
    const parsed = promotionCreateSchema.parse({ name: 'X', order: 1 })

    expect(parsed.active).toBe(false)
    expect(parsed.cumulative).toBe(true)
    expect(parsed.tags).toEqual([])
    expect(parsed.excludedTags).toEqual([])
    expect(parsed.excludeFlags).toEqual({})
    expect(parsed.eligibleCurrencies).toEqual([])
  })

  it('keeps every digit of a budget and rejects decimals past the size caps', () => {
    const exact = promotionCreateSchema.parse({ name: 'X', order: 1, maxBudget: '0.000000000000000001', budgetCurrency: 'USD' })
    expect(exact.maxBudget).toBe('0.000000000000000001')
    const oversized = promotionCreateSchema.safeParse({ name: 'X', order: 1, maxBudget: '1'.repeat(400), budgetCurrency: 'USD' })
    expect(oversized.success).toBe(false)
  })
})

describe('promotion decimal input normalization', () => {
  it.each([
    { value: '1,500.50', codes: ['invalid_format', 'custom'] },
    { value: '-10', codes: ['invalid_format'] },
    { value: 'invalid', codes: ['invalid_format', 'custom'] },
    { value: '1'.repeat(400), codes: ['custom'] },
  ])('opts decimal failures into translation without changing validation codes for $value', ({ value, codes }) => {
    const result = promotionUpdateSchema.safeParse({ id: PROMOTION_ID, maxBudget: value, budgetCurrency: 'PLN' })

    expect(result.success).toBe(false)
    if (result.success) return
    const issues = result.error.issues.filter((issue) => issue.path.join('.') === 'maxBudget')
    expect(issues.map((issue) => issue.code)).toEqual(codes)
    for (const issue of issues) {
      expect(issue).toMatchObject({
        message: 'Must be a non-negative decimal string',
        params: {
          i18nKey: 'promotions.tree.errors.nonNegativeDecimal',
          i18nFallback: 'Must be a non-negative decimal string',
        },
      })
    }
  })

  it('normalizes a decimal comma in the promotion budget', () => {
    const parsed = promotionUpdateSchema.parse({
      id: PROMOTION_ID,
      maxBudget: '1500,50',
      budgetCurrency: 'PLN',
    })

    expect(parsed.maxBudget).toBe('1500.50')
  })

  it('normalizes a decimal comma in a benefit value', () => {
    const parsed = benefitInputSchema.parse({
      benefitType: 'cart_discount',
      config: {
        discountType: 'percentage',
        value: '10,5',
        labels: { pl: 'Rabat' },
      },
    })

    expect(parsed.config.value).toBe('10.5')
  })

  it('keeps dot decimals and rejects mixed separators', () => {
    expect(
      promotionUpdateSchema.parse({ id: PROMOTION_ID, maxBudget: '1500.50', budgetCurrency: 'PLN' }).maxBudget,
    ).toBe('1500.50')
    expect(
      promotionUpdateSchema.safeParse({ id: PROMOTION_ID, maxBudget: '1,500.50', budgetCurrency: 'PLN' }).success,
    ).toBe(false)
  })
})

describe('promotion code update schema', () => {
  it('does not inject the create-time active default into a partial code update', () => {
    const parsed = promotionCodeUpdateSchema.parse({ id: CODE_ID, name: 'Renamed' })

    expect(parsed).toEqual({ id: CODE_ID, name: 'Renamed' })
    expect(Object.prototype.hasOwnProperty.call(parsed, 'active')).toBe(false)
  })

  it('still carries an explicitly sent active flag on a code update', () => {
    const parsed = promotionCodeUpdateSchema.parse({ id: CODE_ID, active: false })

    expect(parsed.active).toBe(false)
  })
})

describe('promotion code create schema', () => {
  it('keeps the active default on code create when omitted (regression guard)', () => {
    const parsed = promotionCodeCreateSchema.parse({
      name: 'Launch promo',
      type: 'static',
      code: 'LAUNCH10',
      usage: 'unlimited',
    })

    expect(parsed.active).toBe(true)
  })
})

describe('clearableEndOfDayDateSchema (QA F7)', () => {
  it('bumps a date-only string to 23:59:59.999 UTC of that same calendar day', () => {
    const parsed = clearableEndOfDayDateSchema.parse('2026-10-16')

    expect(parsed?.toISOString()).toBe('2026-10-16T23:59:59.999Z')
  })

  it('passes a full ISO timestamp through unchanged, preserving exact pre-existing semantics', () => {
    const parsed = clearableEndOfDayDateSchema.parse('2026-10-16T14:30:00.000Z')

    expect(parsed?.toISOString()).toBe('2026-10-16T14:30:00.000Z')
  })

  it('stays nullable for null and empty string, same as clearableDateSchema', () => {
    expect(clearableEndOfDayDateSchema.parse(null)).toBeNull()
    expect(clearableEndOfDayDateSchema.parse('')).toBeNull()
    expect(clearableEndOfDayDateSchema.parse(undefined)).toBeUndefined()
  })
})

describe('promotion code casing/charset normalization (QA F9 live repro)', () => {
  it('upper-cases a lowercase static code on create', () => {
    const parsed = promotionCodeCreateSchema.parse({
      name: 'Summer promo',
      type: 'static',
      code: 'summer10',
      usage: 'unlimited',
    })

    expect(parsed.code).toBe('SUMMER10')
  })

  it('upper-cases a lowercase prefix/suffix on create', () => {
    const parsed = promotionCodeCreateSchema.parse({
      name: 'Dynamic promo',
      type: 'dynamic',
      amount: 10,
      prefix: 'sum',
      suffix: 'end',
      usage: 'unlimited',
    })

    expect(parsed.prefix).toBe('SUM')
    expect(parsed.suffix).toBe('END')
  })

  it('upper-cases a lowercase code on a partial update', () => {
    const parsed = promotionCodeUpdateSchema.parse({ id: CODE_ID, code: 'summer10' })

    expect(parsed.code).toBe('SUMMER10')
  })

  it('rejects a code containing a space', () => {
    expect(() =>
      promotionCodeCreateSchema.parse({
        name: 'Summer promo',
        type: 'static',
        code: 'summer 10',
        usage: 'unlimited',
      }),
    ).toThrow()
  })

  it('rejects a code containing a symbol', () => {
    expect(() =>
      promotionCodeCreateSchema.parse({
        name: 'Summer promo',
        type: 'static',
        code: 'su#mmer',
        usage: 'unlimited',
      }),
    ).toThrow()
  })

  it('accepts a hyphen or underscore as a separator (real-world promo-code convention)', () => {
    const parsed = promotionCodeCreateSchema.parse({
      name: 'Summer promo',
      type: 'static',
      code: 'summer-2026_promo',
      usage: 'unlimited',
    })

    expect(parsed.code).toBe('SUMMER-2026_PROMO')
  })

  it('rejects a prefix/suffix containing a space or symbol', () => {
    const base = { name: 'Dynamic promo', type: 'dynamic' as const, amount: 10, usage: 'unlimited' as const }
    expect(() => promotionCodeCreateSchema.parse({ ...base, prefix: 'su mmer' })).toThrow()
    expect(() => promotionCodeCreateSchema.parse({ ...base, suffix: 'su#mmer' })).toThrow()
  })

  it('keeps null and omitted code/prefix/suffix valid (regression guard)', () => {
    const omitted = promotionCodeCreateSchema.parse({
      name: 'Dynamic promo',
      type: 'dynamic',
      amount: 10,
      usage: 'unlimited',
    })
    expect(omitted.code).toBeUndefined()
    expect(omitted.prefix).toBeUndefined()
    expect(omitted.suffix).toBeUndefined()

    const nulled = promotionCodeUpdateSchema.parse({ id: CODE_ID, code: null, prefix: null, suffix: null })
    expect(nulled.code).toBeNull()
    expect(nulled.prefix).toBeNull()
    expect(nulled.suffix).toBeNull()

    const emptyString = promotionCodeUpdateSchema.parse({ id: CODE_ID, code: '' })
    expect(emptyString.code).toBeNull()
  })
})

describe('promotionUpdateSchema endsAt (QA F7 live repro)', () => {
  it('stores a date-only endsAt as the end of that day, not the start', () => {
    const parsed = promotionUpdateSchema.parse({ id: PROMOTION_ID, endsAt: '2026-10-16' })

    expect(parsed.endsAt?.toISOString()).toBe('2026-10-16T23:59:59.999Z')
  })

  it('stores a date-only startsAt as the start of that day (unchanged behavior)', () => {
    const parsed = promotionUpdateSchema.parse({ id: PROMOTION_ID, startsAt: '2026-10-16' })

    expect(parsed.startsAt?.toISOString()).toBe('2026-10-16T00:00:00.000Z')
  })
})

describe('rule types without a data source', () => {
  const hiddenRules = [
    { ruleType: 'cart_weight', config: { value: '0.5', operator: 'gte' } },
    { ruleType: 'customer_order_history', config: { value: 1, operator: 'gte' } },
    { ruleType: 'product_attribute', config: { attributeCode: 'style_code', operator: 'eq', value: 'QA-STYLE' } },
  ]

  it.each(hiddenRules)('rejects a $ruleType rule on the write path', (rule) => {
    expect(PROMOTIONS_HIDDEN_RULE_TYPES).toContain(rule.ruleType)
    expect(ruleInputSchema.safeParse(rule).success).toBe(false)
  })

  it.each(hiddenRules)('keeps the $ruleType model in the full schema', (rule) => {
    expect(ruleInputSchemaFull.safeParse(rule).success).toBe(true)
  })
})

describe('promotionCurrencyGuardSchema (D-R4-27)', () => {
  const fixedBenefit = {
    benefitType: 'cart_discount',
    config: { discountType: 'fixed', value: '10.00' },
  }
  const percentageBenefit = {
    benefitType: 'cart_discount',
    config: { discountType: 'percentage', value: '10' },
  }

  it('rejects empty eligibleCurrencies with missing_currency metadata for fixed-amount benefits', () => {
    const result = promotionCurrencyGuardSchema.safeParse({
      eligibleCurrencies: [],
      rules: [],
      benefits: [fixedBenefit],
    })

    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues).toHaveLength(1)
    expect(result.error.issues[0]).toMatchObject({
      code: 'custom',
      path: ['eligibleCurrencies'],
      params: {
        reason: 'missing_currency',
        i18nKey: 'promotions.tree.errors.eligibleCurrencyRequired',
      },
    })
    expect(result.error.issues[0].message).toContain('must set exactly one eligible currency')
  })

  it('rejects multiple eligibleCurrencies with too_many_currencies metadata for currency-sensitive rules and benefits', () => {
    const result = promotionCurrencyGuardSchema.safeParse({
      eligibleCurrencies: ['PLN', 'USD'],
      rules: [{ ruleType: 'order_value' }],
      benefits: [fixedBenefit],
    })

    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues).toHaveLength(1)
    expect(result.error.issues[0]).toMatchObject({
      code: 'custom',
      path: ['eligibleCurrencies'],
      params: {
        reason: 'too_many_currencies',
        i18nKey: 'promotions.tree.errors.eligibleCurrencySingleRequired',
      },
    })
    expect(result.error.issues[0].message).toContain('cannot have more than one eligible currency')
  })

  it('accepts a single eligible currency for fixed-amount benefits and order_value rules', () => {
    const result = promotionCurrencyGuardSchema.safeParse({
      eligibleCurrencies: ['PLN'],
      rules: [{ ruleType: 'order_value' }],
      benefits: [fixedBenefit],
    })

    expect(result.success).toBe(true)
  })

  it('accepts zero or multiple eligible currencies when rules and benefits are percentage-only', () => {
    expect(
      promotionCurrencyGuardSchema.safeParse({
        eligibleCurrencies: [],
        rules: [],
        benefits: [percentageBenefit],
      }).success,
    ).toBe(true)

    expect(
      promotionCurrencyGuardSchema.safeParse({
        eligibleCurrencies: ['PLN', 'USD'],
        rules: [],
        benefits: [percentageBenefit],
      }).success,
    ).toBe(true)
  })
})

describe('delivery_method rule and delivery_discount benefit on the write path', () => {
  const deliveryBenefitConfig = { deliveryMethodCode: 'standard', discountType: 'percentage', value: '10', labels: { en: 'Free delivery' } }

  it('accepts a delivery_method rule; it is no longer hidden', () => {
    expect(PROMOTIONS_HIDDEN_RULE_TYPES).not.toContain('delivery_method')
    const rule = { ruleType: 'delivery_method', config: { deliveryMethodCode: 'standard' } }
    expect(ruleInputSchema.safeParse(rule).success).toBe(true)
  })

  it('accepts a delivery_discount benefit; no benefit type is hidden', () => {
    expect(PROMOTIONS_HIDDEN_BENEFIT_TYPES).toEqual([])
    const benefit = { benefitType: 'delivery_discount', appliesTo: 'order', config: deliveryBenefitConfig }
    expect(benefitInputSchema.safeParse(benefit).success).toBe(true)
  })

  it('rejects a delivery_discount under any target other than order', () => {
    const benefit = { benefitType: 'delivery_discount', appliesTo: 'line', config: deliveryBenefitConfig }
    expect(benefitInputSchema.safeParse(benefit).success).toBe(false)
  })

  it('rejects a delivery_discount with a quantity cap', () => {
    const benefit = {
      benefitType: 'delivery_discount',
      appliesTo: 'order',
      config: { ...deliveryBenefitConfig, maxQuantity: 5 },
    }
    expect(benefitInputSchema.safeParse(benefit).success).toBe(false)
  })

  it.each([
    ['selector', { selector: 'cheapest' }],
    ['nthPosition', { nthPosition: 2 }],
  ])('rejects a delivery_discount with %s set', (key, extra) => {
    const benefit = { benefitType: 'delivery_discount', appliesTo: 'order', config: { ...deliveryBenefitConfig, ...extra } }
    const result = benefitInputSchema.safeParse(benefit)
    expect(result.success).toBe(false)
    expect(result.error?.issues.map((issue) => issue.path.at(-1))).toContain(key)
  })

  it('accepts a delivery_discount whose selector and nthPosition are null', () => {
    const benefit = {
      benefitType: 'delivery_discount',
      appliesTo: 'order',
      config: { ...deliveryBenefitConfig, selector: null, nthPosition: null },
    }
    expect(benefitInputSchema.safeParse(benefit).success).toBe(true)
  })

  it('requires exactly one eligible currency for a fixed delivery_discount, none for a percentage one', () => {
    const fixed = { benefitType: 'delivery_discount', config: { discountType: 'fixed', value: '5.00' } }
    const percentage = { benefitType: 'delivery_discount', config: { discountType: 'percentage', value: '10' } }
    const guard = (eligibleCurrencies: string[], benefit: typeof fixed) =>
      promotionCurrencyGuardSchema.safeParse({ eligibleCurrencies, rules: [], benefits: [benefit] }).success

    expect(guard([], fixed)).toBe(false)
    expect(guard(['PLN', 'USD'], fixed)).toBe(false)
    expect(guard(['USD'], fixed)).toBe(true)
    expect(guard([], percentage)).toBe(true)
  })
})

describe('evaluateItemSchema quantity ceiling (#13921)', () => {
  const baseItem = {
    lineId: 'line-1',
    productId: PROMOTION_ID,
    variantId: null,
    unitPriceNet: '10.00',
    unitPriceGross: '12.30',
    priceIsPromotional: false,
  }

  it.each(['0', '1', '10,5', '999999999999', MAX_EVALUATE_ITEM_QUANTITY])(
    'accepts valid evaluate item quantity %s',
    (quantity) => {
      const result = evaluateItemSchema.safeParse({ ...baseItem, quantity })
      expect(result.success).toBe(true)
    },
  )

  it.each(['1000000000000', '999999999999.99991', '9'.repeat(100), '-1'])(
    'rejects evaluate item quantity above the ceiling or negative (%s)',
    (quantity) => {
      const itemResult = evaluateItemSchema.safeParse({ ...baseItem, quantity })
      expect(itemResult.success).toBe(false)
      if (!itemResult.success) {
        expect(itemResult.error.issues.some((issue) => issue.path[0] === 'quantity')).toBe(true)
      }

      const payloadResult = evaluateInputSchema.safeParse({
        items: [{ ...baseItem, quantity }],
        currency: 'USD',
        evaluatedAt: '2026-06-15T00:00:00.000Z',
        buyer: { customerId: null, customerIds: [], customerGroupIds: [] },
        customerOrderCount: null,
        cartWeight: null,
        codes: [],
      })
      expect(payloadResult.success).toBe(false)
      if (!payloadResult.success) {
        expect(payloadResult.error.issues.some((issue) => issue.path.join('.') === 'items.0.quantity')).toBe(true)
      }
    },
  )
})
