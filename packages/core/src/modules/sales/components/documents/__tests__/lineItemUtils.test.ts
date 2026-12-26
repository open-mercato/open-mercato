import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  resolveLineDiscountDisplay,
  translateLineItemServerError,
} from '../lineItemUtils'

const UOM_ERROR_CASES = [
  ['uom.unit_not_found', 'unitNotFound'],
  ['uom.conversion_not_found', 'conversionNotFound'],
  ['uom.default_unit_missing', 'defaultUnitMissing'],
  ['uom.invalid_factor', 'invalidFactor'],
  ['uom.precision_overflow', 'precisionOverflow'],
] as const

const SALES_LOCALES = ['en', 'pl', 'es', 'de', 'ko'] as const

describe('translateLineItemServerError', () => {
  it.each(UOM_ERROR_CASES)(
    'translates %s using its sales UOM error copy',
    (message, errorKey) => {
      const t = (key: string, fallback?: string) => `${key}:${fallback ?? ''}`

      expect(translateLineItemServerError(message, t)).toContain(
        `sales.documents.items.errors.uom.${errorKey}:`,
      )
    },
  )

  it('preserves other server messages and ignores prototype keys', () => {
    const t = jest.fn((key: string, fallback?: string) => fallback ?? key)

    expect(translateLineItemServerError('Something went wrong.', t)).toBe(
      'Something went wrong.',
    )
    expect(translateLineItemServerError('toString', t)).toBe('toString')
    expect(translateLineItemServerError('constructor', t)).toBe('constructor')
    expect(translateLineItemServerError('__proto__', t)).toBe('__proto__')
    expect(t).not.toHaveBeenCalled()
  })

  it.each(SALES_LOCALES)(
    'resolves every mapped UOM error to localized copy in %s',
    (locale) => {
      const filePath = path.resolve(__dirname, `../../../i18n/${locale}.json`)
      const dictionary = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>
      const t = (key: string, fallback?: string) => dictionary[key] ?? fallback ?? key

      for (const [code, errorKey] of UOM_ERROR_CASES) {
        const key = `sales.documents.items.errors.uom.${errorKey}`
        const resolved = translateLineItemServerError(code, t)
        expect(typeof dictionary[key]).toBe('string')
        expect(dictionary[key].trim().length).toBeGreaterThan(0)
        expect(resolved).toBe(dictionary[key])
        expect(resolved).not.toBe(code)
        expect(resolved).not.toBe(key)
        if (locale !== 'en') {
          const enPath = path.resolve(__dirname, '../../../i18n/en.json')
          const enDict = JSON.parse(readFileSync(enPath, 'utf8')) as Record<string, string>
          expect(resolved).not.toBe(enDict[key])
        }
      }
    },
  )
})

describe('resolveLineDiscountDisplay', () => {
  it('returns null when neither a discount amount nor a percentage is recorded', () => {
    expect(resolveLineDiscountDisplay({ discountAmount: 0, discountPercent: 0, unitPriceNet: 10, quantity: 3 })).toBeNull()
    expect(resolveLineDiscountDisplay({ unitPriceNet: 10, quantity: 3 })).toBeNull()
    expect(resolveLineDiscountDisplay({})).toBeNull()
  })

  it('treats absent and zero alike, and ignores negative values', () => {
    expect(resolveLineDiscountDisplay({ discountAmount: undefined, discountPercent: undefined })).toBeNull()
    expect(resolveLineDiscountDisplay({ discountAmount: null, discountPercent: null })).toBeNull()
    expect(resolveLineDiscountDisplay({ discountAmount: -5, discountPercent: -10 })).toBeNull()
  })

  it('reads numeric strings, which is how the numeric columns arrive on some drivers', () => {
    expect(
      resolveLineDiscountDisplay({
        discountAmount: '4.5000',
        discountPercent: '15.0000',
        unitPriceNet: '10.0000',
        quantity: '3',
      }),
    ).toEqual({ amount: 4.5, percent: 15 })
  })

  it('shows the amount alone when no percentage is recorded', () => {
    expect(
      resolveLineDiscountDisplay({ discountAmount: 4.5, discountPercent: 0, unitPriceNet: 10, quantity: 3 }),
    ).toEqual({ amount: 4.5, percent: null })
  })

  it('shows the percentage alongside the amount when it accounts for that amount', () => {
    expect(
      resolveLineDiscountDisplay({ discountAmount: 4.5, discountPercent: 15, unitPriceNet: 10, quantity: 3 }),
    ).toEqual({ amount: 4.5, percent: 15 })
  })

  it('suppresses the percentage when it does not account for the amount', () => {
    // discountAmount 5 was supplied per unit, so 15.00 is persisted for a 3 × 10.00 line
    // while discount_percent stays the raw 15 — 15% of that line is 4.50, not 15.00.
    expect(
      resolveLineDiscountDisplay({ discountAmount: 15, discountPercent: 15, unitPriceNet: 10, quantity: 3 }),
    ).toEqual({ amount: 15, percent: null })
  })

  it('suppresses the percentage when the line net cannot be reconstructed', () => {
    expect(resolveLineDiscountDisplay({ discountAmount: 4.5, discountPercent: 15 })).toEqual({
      amount: 4.5,
      percent: null,
    })
    expect(
      resolveLineDiscountDisplay({ discountAmount: 4.5, discountPercent: 15, unitPriceNet: 10, quantity: 0 }),
    ).toEqual({ amount: 4.5, percent: null })
  })

  it('absorbs per-unit rounding on large quantities instead of suppressing a valid percentage', () => {
    // 7% of 1000 × 0.4999 (a unit price rounded for storage) is 34.993, not the
    // persisted 35 — a percentage-driven line must not lose its percentage to that.
    expect(
      resolveLineDiscountDisplay({ discountAmount: 35, discountPercent: 7, unitPriceNet: 0.4999, quantity: 1000 }),
    ).toEqual({ amount: 35, percent: 7 })
  })

  it('shows the percentage as the primary value when no amount was resolved', () => {
    expect(
      resolveLineDiscountDisplay({ discountAmount: 0, discountPercent: 10, unitPriceNet: 100, quantity: 2 }),
    ).toEqual({ amount: null, percent: 10 })
  })
})
