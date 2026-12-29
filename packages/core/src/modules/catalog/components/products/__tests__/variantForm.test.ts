import {
  VARIANT_BASE_VALUES,
  createVariantInitialValues,
  normalizeOptionSchema,
  buildVariantMetadata,
  mapPriceItemToDraft,
  isPublicVariantPriceItem,
  selectPublicVariantPriceDrafts,
  findInvalidVariantPriceKinds,
  resolveVariantPriceAmount,
  formatVariantPriceDisplay,
  formatVariantPricePlaceholder,
} from '../variantForm'
import type { VariantFormValues } from '../variantForm'
import type { PriceKindSummary } from '../productForm'

describe('VARIANT_BASE_VALUES', () => {
  it('has correct string defaults', () => {
    expect(VARIANT_BASE_VALUES.name).toBe('')
    expect(VARIANT_BASE_VALUES.sku).toBe('')
    expect(VARIANT_BASE_VALUES.barcode).toBe('')
    expect(VARIANT_BASE_VALUES.mediaDraftId).toBe('')
    expect(VARIANT_BASE_VALUES.defaultMediaUrl).toBe('')
  })

  it('has correct boolean defaults', () => {
    expect(VARIANT_BASE_VALUES.isDefault).toBe(false)
    expect(VARIANT_BASE_VALUES.isActive).toBe(true)
  })

  it('has correct object defaults', () => {
    expect(VARIANT_BASE_VALUES.optionValues).toEqual({})
    expect(VARIANT_BASE_VALUES.metadata).toEqual({})
    expect(VARIANT_BASE_VALUES.prices).toEqual({})
  })

  it('has correct array defaults', () => {
    expect(VARIANT_BASE_VALUES.mediaItems).toEqual([])
  })

  it('has correct null defaults', () => {
    expect(VARIANT_BASE_VALUES.defaultMediaId).toBeNull()
    expect(VARIANT_BASE_VALUES.taxRateId).toBeNull()
    expect(VARIANT_BASE_VALUES.customFieldsetCode).toBeNull()
  })
})

describe('createVariantInitialValues', () => {
  it('returns an object matching VariantFormValues shape', () => {
    const values = createVariantInitialValues()
    expect(values.name).toBe('')
    expect(values.sku).toBe('')
    expect(values.barcode).toBe('')
    expect(values.isDefault).toBe(false)
    expect(values.isActive).toBe(true)
    expect(values.optionValues).toEqual({})
    expect(values.metadata).toEqual({})
    expect(values.mediaItems).toEqual([])
    expect(values.defaultMediaId).toBeNull()
    expect(values.defaultMediaUrl).toBe('')
    expect(values.prices).toEqual({})
    expect(values.taxRateId).toBeNull()
    expect(values.customFieldsetCode).toBeNull()
  })

  it('generates a non-empty mediaDraftId', () => {
    const values = createVariantInitialValues()
    expect(typeof values.mediaDraftId).toBe('string')
    expect(values.mediaDraftId.length).toBeGreaterThan(0)
  })

  it('generates a unique mediaDraftId on each call', () => {
    const first = createVariantInitialValues()
    const second = createVariantInitialValues()
    expect(first.mediaDraftId).not.toBe(second.mediaDraftId)
  })
})

describe('normalizeOptionSchema', () => {
  it('returns empty array for non-array input', () => {
    expect(normalizeOptionSchema('string')).toEqual([])
    expect(normalizeOptionSchema(42)).toEqual([])
    expect(normalizeOptionSchema({})).toEqual([])
    expect(normalizeOptionSchema(true)).toEqual([])
  })

  it('returns empty array for null', () => {
    expect(normalizeOptionSchema(null)).toEqual([])
  })

  it('returns empty array for undefined', () => {
    expect(normalizeOptionSchema(undefined)).toEqual([])
  })

  it('skips null entries in the array', () => {
    const result = normalizeOptionSchema([null, null])
    expect(result).toEqual([])
  })

  it('skips non-object entries in the array', () => {
    const result = normalizeOptionSchema([42, 'text', true, null, undefined])
    expect(result).toEqual([])
  })

  it('normalizes valid entries with all fields', () => {
    const raw = [
      {
        id: 'opt-1',
        code: 'color',
        label: 'Color',
        values: [{ id: 'v1', label: 'Red' }],
      },
    ]
    const result = normalizeOptionSchema(raw)
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('opt-1')
    expect(result[0].code).toBe('color')
    expect(result[0].label).toBe('Color')
    expect(result[0].values).toEqual([{ id: 'v1', label: 'Red' }])
  })

  it('generates fallback id when id is missing', () => {
    const raw = [{ code: 'size', label: 'Size', values: [] }]
    const result = normalizeOptionSchema(raw)
    expect(result).toHaveLength(1)
    expect(typeof result[0].id).toBe('string')
    expect(result[0].id.length).toBeGreaterThan(0)
  })

  it('generates fallback code when code is missing', () => {
    const raw = [{ id: 'opt-1', label: 'Color', values: [] }]
    const result = normalizeOptionSchema(raw)
    expect(result).toHaveLength(1)
    expect(typeof result[0].code).toBe('string')
    expect(result[0].code.length).toBeGreaterThan(0)
  })

  it('falls back label to code when label is missing', () => {
    const raw = [{ id: 'opt-1', code: 'material', values: [] }]
    const result = normalizeOptionSchema(raw)
    expect(result).toHaveLength(1)
    expect(result[0].label).toBe('material')
  })

  it('normalizes values within an option definition', () => {
    const raw = [
      {
        id: 'opt-1',
        code: 'size',
        label: 'Size',
        values: [
          { id: 'v1', label: 'Small' },
          { id: 'v2', label: 'Large' },
        ],
      },
    ]
    const result = normalizeOptionSchema(raw)
    expect(result[0].values).toEqual([
      { id: 'v1', label: 'Small' },
      { id: 'v2', label: 'Large' },
    ])
  })

  it('generates fallback id for values missing id', () => {
    const raw = [
      {
        id: 'opt-1',
        code: 'size',
        label: 'Size',
        values: [{ label: 'Medium' }],
      },
    ]
    const result = normalizeOptionSchema(raw)
    expect(result[0].values).toHaveLength(1)
    expect(typeof result[0].values[0].id).toBe('string')
    expect(result[0].values[0].id.length).toBeGreaterThan(0)
    expect(result[0].values[0].label).toBe('Medium')
  })

  it('falls back value label to value id', () => {
    const raw = [
      {
        id: 'opt-1',
        code: 'size',
        label: 'Size',
        values: [{ id: 'val-1' }],
      },
    ]
    const result = normalizeOptionSchema(raw)
    expect(result[0].values).toHaveLength(1)
    expect(result[0].values[0].label).toBe('val-1')
  })

  it('returns empty values array when values is not an array', () => {
    const raw = [{ id: 'opt-1', code: 'size', label: 'Size', values: 'not-array' }]
    const result = normalizeOptionSchema(raw)
    expect(result[0].values).toEqual([])
  })
})

describe('buildVariantMetadata', () => {
  it('returns a shallow copy of metadata', () => {
    const metadata = { key: 'value', nested: { a: 1 } }
    const values = { ...VARIANT_BASE_VALUES, metadata } as VariantFormValues
    const result = buildVariantMetadata(values)
    expect(result).toEqual({ key: 'value', nested: { a: 1 } })
    expect(result).not.toBe(metadata)
  })

  it('returns empty object when metadata is null', () => {
    const values = { ...VARIANT_BASE_VALUES, metadata: null } as VariantFormValues
    const result = buildVariantMetadata(values)
    expect(result).toEqual({})
  })

  it('returns empty object when metadata is undefined', () => {
    const values = { ...VARIANT_BASE_VALUES, metadata: undefined } as VariantFormValues
    const result = buildVariantMetadata(values)
    expect(result).toEqual({})
  })

  it('preserves all keys in a shallow copy', () => {
    const metadata = { alpha: 'a', beta: 2, gamma: true }
    const values = { ...VARIANT_BASE_VALUES, metadata } as VariantFormValues
    const result = buildVariantMetadata(values)
    expect(result).toEqual({ alpha: 'a', beta: 2, gamma: true })
    result['alpha'] = 'modified'
    expect(metadata.alpha).toBe('a')
  })
})

describe('mapPriceItemToDraft', () => {
  it('picks unitGross for amount when price kind is including-tax', () => {
    const modes = new Map<string, 'including-tax' | 'excluding-tax'>([['kind-1', 'including-tax']])
    const item = {
      id: 'price-1',
      price_kind_id: 'kind-1',
      unit_price_net: '975.61',
      unit_price_gross: '1200.00',
      currency_code: 'USD',
    }
    const draft = mapPriceItemToDraft(item, modes)
    expect(draft).not.toBeNull()
    expect(draft!.amount).toBe('1200.00')
    expect(draft!.displayMode).toBe('including-tax')
  })

  it('picks unitNet for amount when price kind is excluding-tax', () => {
    const modes = new Map<string, 'including-tax' | 'excluding-tax'>([['kind-2', 'excluding-tax']])
    const item = {
      id: 'price-2',
      price_kind_id: 'kind-2',
      unit_price_net: '975.61',
      unit_price_gross: '1200.00',
      currency_code: 'EUR',
    }
    const draft = mapPriceItemToDraft(item, modes)
    expect(draft).not.toBeNull()
    expect(draft!.amount).toBe('975.61')
    expect(draft!.displayMode).toBe('excluding-tax')
  })

  it('falls back to heuristic when price kind is unknown', () => {
    const modes = new Map<string, 'including-tax' | 'excluding-tax'>()
    const itemWithGross = {
      price_kind_id: 'unknown-kind',
      unit_price_net: '100.00',
      unit_price_gross: '123.00',
    }
    const draft = mapPriceItemToDraft(itemWithGross, modes)
    expect(draft).not.toBeNull()
    expect(draft!.displayMode).toBe('including-tax')
    expect(draft!.amount).toBe('123.00')
  })

  it('falls back to excluding-tax when price kind is unknown and no gross value', () => {
    const modes = new Map<string, 'including-tax' | 'excluding-tax'>()
    const itemNetOnly = {
      price_kind_id: 'unknown-kind',
      unit_price_net: '100.00',
    }
    const draft = mapPriceItemToDraft(itemNetOnly, modes)
    expect(draft).not.toBeNull()
    expect(draft!.displayMode).toBe('excluding-tax')
    expect(draft!.amount).toBe('100.00')
  })

  it('returns null when no price kind ID is present', () => {
    const modes = new Map<string, 'including-tax' | 'excluding-tax'>()
    const item = { unit_price_net: '100.00' }
    expect(mapPriceItemToDraft(item, modes)).toBeNull()
  })

  it('round-trip stability: including-tax load produces same value that save would send', () => {
    const modes = new Map<string, 'including-tax' | 'excluding-tax'>([['kind-1', 'including-tax']])
    const item = {
      id: 'price-1',
      price_kind_id: 'kind-1',
      unit_price_net: '975.61',
      unit_price_gross: '1200.00',
    }
    const draft = mapPriceItemToDraft(item, modes)
    expect(draft!.amount).toBe('1200.00')
    expect(draft!.displayMode).toBe('including-tax')
  })

  it('round-trip stability: excluding-tax load produces same value that save would send', () => {
    const modes = new Map<string, 'including-tax' | 'excluding-tax'>([['kind-1', 'excluding-tax']])
    const item = {
      id: 'price-1',
      price_kind_id: 'kind-1',
      unit_price_net: '975.61',
      unit_price_gross: '1200.00',
    }
    const draft = mapPriceItemToDraft(item, modes)
    expect(draft!.amount).toBe('975.61')
    expect(draft!.displayMode).toBe('excluding-tax')
  })

  it('handles camelCase field names from API', () => {
    const modes = new Map<string, 'including-tax' | 'excluding-tax'>([['kind-1', 'including-tax']])
    const item = {
      id: 'price-1',
      priceKindId: 'kind-1',
      unitPriceNet: '80.00',
      unitPriceGross: '100.00',
      currencyCode: 'PLN',
    }
    const draft = mapPriceItemToDraft(item, modes)
    expect(draft).not.toBeNull()
    expect(draft!.amount).toBe('100.00')
    expect(draft!.currencyCode).toBe('PLN')
    expect(draft!.priceKindId).toBe('kind-1')
  })

  it('falls back to net when gross is missing for including-tax kind', () => {
    const modes = new Map<string, 'including-tax' | 'excluding-tax'>([['kind-1', 'including-tax']])
    const item = {
      price_kind_id: 'kind-1',
      unit_price_net: '100.00',
    }
    const draft = mapPriceItemToDraft(item, modes)
    expect(draft!.amount).toBe('100.00')
    expect(draft!.displayMode).toBe('including-tax')
  })
})

describe('findInvalidVariantPriceKinds', () => {
  const priceKinds: PriceKindSummary[] = [
    { id: 'regular', code: 'regular', title: 'Regular', currencyCode: 'USD', displayMode: 'excluding-tax' },
    { id: 'promo', code: 'promo', title: 'Promo', currencyCode: 'USD', displayMode: 'including-tax' },
  ]

  it('returns empty list when no prices provided', () => {
    expect(findInvalidVariantPriceKinds(priceKinds, undefined)).toEqual([])
    expect(findInvalidVariantPriceKinds(priceKinds, {})).toEqual([])
  })

  it('ignores empty amounts', () => {
    const drafts = {
      regular: { priceKindId: 'regular', amount: '   ', displayMode: 'excluding-tax' as const },
    }
    expect(findInvalidVariantPriceKinds(priceKinds, drafts)).toEqual([])
  })

  it('accepts valid numeric input', () => {
    const drafts = {
      regular: { priceKindId: 'regular', amount: '99.50', displayMode: 'excluding-tax' as const },
      promo: { priceKindId: 'promo', amount: '0', displayMode: 'including-tax' as const },
    }
    expect(findInvalidVariantPriceKinds(priceKinds, drafts)).toEqual([])
  })

  it('accepts valid numeric input with whitespace separators', () => {
    const drafts = {
      promo: { priceKindId: 'promo', amount: '1 000', displayMode: 'including-tax' as const },
    }
    expect(findInvalidVariantPriceKinds(priceKinds, drafts)).toEqual([])
  })

  it('flags negative values', () => {
    const drafts = {
      regular: { priceKindId: 'regular', amount: '-10', displayMode: 'excluding-tax' as const },
    }
    expect(findInvalidVariantPriceKinds(priceKinds, drafts)).toEqual(['regular'])
  })

  it('flags non-numeric values', () => {
    const drafts = {
      promo: { priceKindId: 'promo', amount: '99q', displayMode: 'including-tax' as const },
    }
    expect(findInvalidVariantPriceKinds(priceKinds, drafts)).toEqual(['promo'])
  })

  it('accepts localized decimal strings with commas', () => {
    const drafts = {
      promo: { priceKindId: 'promo', amount: '99,9999', displayMode: 'including-tax' as const },
    }
    expect(findInvalidVariantPriceKinds(priceKinds, drafts)).toEqual([])
  })

  it('accepts values beyond 12 integer digits', () => {
    const drafts = {
      regular: { priceKindId: 'regular', amount: '1000000000000000000000', displayMode: 'excluding-tax' as const },
    }
    expect(findInvalidVariantPriceKinds(priceKinds, drafts)).toEqual([])
  })

  it('accepts values with more than four decimal places', () => {
    const drafts = {
      regular: { priceKindId: 'regular', amount: '0.000000000000000001', displayMode: 'excluding-tax' as const },
    }
    expect(findInvalidVariantPriceKinds(priceKinds, drafts)).toEqual([])
  })
})

describe('resolveVariantPriceAmount', () => {
  const draft = (amount: string) => ({ priceKindId: 'kind-1', amount, displayMode: 'excluding-tax' as const })

  it('returns the exact decimal string for a valid amount', () => {
    expect(resolveVariantPriceAmount(draft(' 19.90 '))).toBe('19.9')
    expect(resolveVariantPriceAmount(draft('0.123456789012345678'))).toBe('0.123456789012345678')
  })

  it.each([
    ['149,99', '149.99'],
    ['149.99', '149.99'],
    ['246.0000', '246'],
    ['0', '0'],
    ['0,0000', '0'],
    ['149', '149'],
    [' 1\u00a0234,5678 ', '1234.5678'],
    ['1 234.5678', '1234.5678'],
    ['12345678901234,123456789', '12345678901234.123456789'],
    ['0,123456789012345678', '0.123456789012345678'],
    ['0,000000000000000001', '0.000000000000000001'],
  ])('validates and resolves %s consistently without losing precision', (amount, exact) => {
    const priceDraft = draft(amount)
    const priceKinds: PriceKindSummary[] = [
      { id: 'kind-1', code: 'regular', title: 'Regular', displayMode: 'excluding-tax', currencyCode: 'USD' },
    ]
    expect(findInvalidVariantPriceKinds(priceKinds, { 'kind-1': priceDraft })).toEqual([])
    expect(resolveVariantPriceAmount(priceDraft)).toBe(exact)
    expect(priceDraft.amount).toBe(amount)
  })

  it.each(['-1,50', '12,3,4', '1.234,56', '1,234.56', 'abc', 'NaN', 'Infinity', '1e2', '.5', ',5', '12,', '12.'])(
    'rejects %s consistently during validation and payload resolution', (amount) => {
      const priceKinds: PriceKindSummary[] = [
        { id: 'kind-1', code: 'regular', title: 'Regular', displayMode: 'excluding-tax', currencyCode: 'USD' },
      ]
      expect(findInvalidVariantPriceKinds(priceKinds, { 'kind-1': draft(amount) })).toEqual(['kind-1'])
      expect(resolveVariantPriceAmount(draft(amount))).toBeNull()
    },
  )

  it('returns null for blank, invalid or negative amounts', () => {
    expect(resolveVariantPriceAmount(undefined)).toBeNull()
    expect(resolveVariantPriceAmount(draft('   '))).toBeNull()
    expect(resolveVariantPriceAmount(draft('abc'))).toBeNull()
    expect(resolveVariantPriceAmount(draft('-1'))).toBeNull()
  })
})

describe('formatVariantPricePlaceholder', () => {
  it.each([
    ['PLN', 'pl-PL', '0,00'],
    ['PLN', 'en-US', '0.00'],
    ['pln', 'de-DE', '0,00'],
    [' eur ', 'es-ES', '0,00'],
    ['KRW', 'ko-KR', '0'],
    ['JPY', 'pl-PL', '0'],
    ['KWD', 'pl-PL', '0,000'],
    ['KWD', 'en-US', '0.000'],
    ['ETH', 'pl-PL', '0,00'],
    [null, 'pl-PL', '0,00'],
    [undefined, 'en-US', '0.00'],
  ])('formats empty placeholder for %s in %s as %s', (currencyCode, locale, expected) => {
    expect(formatVariantPricePlaceholder(currencyCode, locale)).toBe(expected)
  })
})

describe('formatVariantPriceDisplay', () => {
  it.each([
    ['246.0000', 'PLN', 'pl-PL', '246,00'],
    ['246.0000', 'PLN', 'en-US', '246.00'],
    ['246.1200', 'PLN', 'pl-PL', '246,12'],
    ['246.1234', 'PLN', 'pl-PL', '246,1234'],
    ['246.5', 'EUR', 'de-DE', '246,50'],
    ['246.5', 'EUR', 'es-ES', '246,50'],
    ['246.5', 'KRW', 'ko-KR', '246.5'],
    ['246.0000', 'JPY', 'pl-PL', '246'],
    ['246.5000', 'JPY', 'pl-PL', '246,5'],
    ['246.0000', 'KWD', 'pl-PL', '246,000'],
    ['246.1234', 'KWD', 'pl-PL', '246,1234'],
    ['0.0000', 'PLN', 'pl-PL', '0,00'],
    ['0.0000', 'JPY', 'pl-PL', '0'],
    ['0.000000000000000001', 'ETH', 'pl-PL', '0,000000000000000001'],
    ['12345678901234.123456789012345678', 'PLN', 'pl-PL', '12345678901234,123456789012345678'],
    ['1\u00a0234,5', 'PLN', 'pl-PL', '1234,50'],
    ['1000000000000000000000', 'PLN', 'pl-PL', '1000000000000000000000,00'],
  ])('formats %s (%s, %s) as %s and round-trips through resolveVariantPriceAmount', (raw, currencyCode, locale, expected) => {
    const formatted = formatVariantPriceDisplay(raw, currencyCode, locale)
    expect(formatted).toBe(expected)
    expect(resolveVariantPriceAmount({ priceKindId: 'k', amount: formatted, displayMode: 'excluding-tax' }))
      .toBe(resolveVariantPriceAmount({ priceKindId: 'k', amount: raw, displayMode: 'excluding-tax' }))
  })

  it.each(['', '   ', '12,', '12.', '12,3,4', 'abc', '-1,50', '1e2'])(
    'leaves empty, partial, or invalid input %s untouched',
    (raw) => {
      expect(formatVariantPriceDisplay(raw, 'PLN', 'pl-PL')).toBe(raw)
    },
  )
})

describe('isPublicVariantPriceItem', () => {
  it('accepts base public rows', () => {
    expect(isPublicVariantPriceItem({ id: 'p1', price_kind_id: 'regular' })).toBe(true)
    expect(isPublicVariantPriceItem({ id: 'p2', price_kind_id: 'regular', min_quantity: 1 })).toBe(true)
    expect(isPublicVariantPriceItem({ id: 'p3', priceKindId: 'regular', minQuantity: null, customerId: null })).toBe(true)
  })

  it.each([
    ['snake bulk integer', { min_quantity: 10 }],
    ['camel bulk integer', { minQuantity: 2 }],
    ['serialized bulk string', { min_quantity: '10' }],
    ['malformed min_quantity string', { min_quantity: 'invalid' }],
    ['customer_id', { customer_id: 'cust-1' }],
    ['customerId', { customerId: 'cust-1' }],
    ['customer_group_id', { customer_group_id: 'cg-1' }],
    ['customerGroupId', { customerGroupId: 'cg-1' }],
    ['user_id', { user_id: 'user-1' }],
    ['userId', { userId: 'user-1' }],
    ['user_group_id', { user_group_id: 'ug-1' }],
    ['userGroupId', { userGroupId: 'ug-1' }],
  ])('rejects %s rows', (_label, override) => {
    expect(isPublicVariantPriceItem({ id: 'p1', price_kind_id: 'regular', ...override })).toBe(false)
  })
})

describe('selectPublicVariantPriceDrafts', () => {
  const modes = new Map<string, 'including-tax' | 'excluding-tax'>([['regular', 'including-tax']])
  const now = new Date('2026-06-10T12:00:00.000Z')

  it('ignores bulk and individualized rows that appear after the public price (#6418)', () => {
    const drafts = selectPublicVariantPriceDrafts([
      { id: 'public', price_kind_id: 'regular', unit_price_gross: '199.0000', min_quantity: 1, starts_at: '2026-06-10T10:00:00.000Z' },
      { id: 'bulk', price_kind_id: 'regular', unit_price_gross: '150.0000', min_quantity: 10 },
      { id: 'customer', price_kind_id: 'regular', unit_price_gross: '140.0000', customer_id: 'cust-1' },
      { id: 'group', price_kind_id: 'regular', unit_price_gross: '130.0000', customer_group_id: 'cg-1' },
      { id: 'user', price_kind_id: 'regular', unit_price_gross: '120.0000', user_id: 'user-1' },
      { id: 'user-group', price_kind_id: 'regular', unit_price_gross: '110.0000', user_group_id: 'ug-1' },
    ], modes, now)
    expect(drafts.regular?.priceId).toBe('public')
    expect(drafts.regular?.amount).toBe('199.0000')
  })

  it('omits a price kind when only bulk or individualized rows exist', () => {
    const drafts = selectPublicVariantPriceDrafts([
      { id: 'bulk', price_kind_id: 'regular', unit_price_gross: '150.0000', min_quantity: 10 },
      { id: 'customer', price_kind_id: 'regular', unit_price_gross: '140.0000', customer_id: 'cust-1' },
    ], modes, now)
    expect(drafts).toEqual({})
  })

  it('prefers unscoped active dated public prices over undated, future, expired, or channel/offer rows', () => {
    const drafts = selectPublicVariantPriceDrafts([
      { id: 'offer', price_kind_id: 'regular', unit_price_gross: '170.0000', offer_id: 'offer-1', starts_at: '2026-06-10T11:00:00.000Z' },
      { id: 'channel', price_kind_id: 'regular', unit_price_gross: '180.0000', channel_id: 'ch-1', starts_at: '2026-06-10T11:00:00.000Z' },
      { id: 'expired', price_kind_id: 'regular', unit_price_gross: '160.0000', starts_at: '2026-05-01T00:00:00.000Z', ends_at: '2026-05-10T00:00:00.000Z' },
      { id: 'future', price_kind_id: 'regular', unit_price_gross: '155.0000', starts_at: '2026-06-20T00:00:00.000Z' },
      { id: 'promo', price_kind_id: 'regular', unit_price_gross: '199.0000', starts_at: '2026-06-10T10:00:00.000Z' },
      { id: 'undated', price_kind_id: 'regular', unit_price_gross: '248.0000', starts_at: null },
    ], modes, now)
    expect(drafts.regular?.priceId).toBe('promo')
    expect(drafts.regular?.amount).toBe('199.0000')
  })

  it('falls back to a channel-scoped public row when no unscoped base row exists', () => {
    const drafts = selectPublicVariantPriceDrafts([
      { id: 'channel', price_kind_id: 'regular', unit_price_gross: '180.0000', channel_id: 'ch-1' },
      { id: 'bulk', price_kind_id: 'regular', unit_price_gross: '150.0000', min_quantity: 10 },
    ], modes, now)
    expect(drafts.regular?.priceId).toBe('channel')
  })
})
