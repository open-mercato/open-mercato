import { parseEudrQuantityInput } from '../quantityForm'
import { EUDR_MAX_QUANTITY } from '../../data/validators'

const DICTIONARY: Record<string, string> = {
  'eudr.errors.quantityTooLarge': 'Quantity must not exceed 99,999,999,999.999.',
}

const translate = (key: string) => DICTIONARY[key] ?? key

type FormError = Error & { fieldErrors?: Record<string, string> }

function captureError(run: () => void): FormError {
  try {
    run()
  } catch (err) {
    return err as FormError
  }
  throw new Error('expected parseEudrQuantityInput to throw')
}

describe('parseEudrQuantityInput', () => {
  it('returns null for blank, null, or undefined inputs', () => {
    const options = { field: 'quantityKg' as const, invalidMessage: 'Enter a valid quantity.' }
    expect(parseEudrQuantityInput('', translate, 'en', options)).toBeNull()
    expect(parseEudrQuantityInput('   ', translate, 'pl', options)).toBeNull()
    expect(parseEudrQuantityInput(null, translate, 'en', options)).toBeNull()
    expect(parseEudrQuantityInput(undefined, translate, 'en', options)).toBeNull()
  })

  it('parses localized positive quantities up to the numeric(14,3) maximum', () => {
    const options = { field: 'quantityKg' as const, invalidMessage: 'Enter a valid quantity.' }
    expect(parseEudrQuantityInput('132,5', translate, 'pl', options)).toBe(132.5)
    expect(parseEudrQuantityInput('99999999999', translate, 'en', options)).toBe(99_999_999_999)
    expect(parseEudrQuantityInput('99999999999.999', translate, 'en', options)).toBe(EUDR_MAX_QUANTITY)
    expect(parseEudrQuantityInput('99999999999,999', translate, 'pl', options)).toBe(EUDR_MAX_QUANTITY)
    expect(parseEudrQuantityInput('99 999 999 999,999', translate, 'pl', options)).toBe(EUDR_MAX_QUANTITY)
    expect(parseEudrQuantityInput(EUDR_MAX_QUANTITY, translate, 'en', options)).toBe(EUDR_MAX_QUANTITY)
  })

  it.each([
    '99999999999.9995',
    '99999999999,9995',
    '100000000000',
    '999999999999',
    '1000000000000',
    '100 000 000 000',
  ])('rejects over-limit value %s with a field error on quantityKg and supplementaryQuantity', (raw) => {
    for (const field of ['quantityKg', 'supplementaryQuantity'] as const) {
      const error = captureError(() => parseEudrQuantityInput(raw, translate, 'pl', {
        field,
        invalidMessage: 'Enter a valid quantity.',
      }))
      expect(error.message).toBe('Quantity must not exceed 99,999,999,999.999.')
      expect(error.fieldErrors).toEqual({ [field]: 'Quantity must not exceed 99,999,999,999.999.' })
    }
  })

  it.each(['abc', '0', '-5', '1 2', '1e400'])('rejects invalid or non-positive input %s', (raw) => {
    const error = captureError(() => parseEudrQuantityInput(raw, translate, 'en', {
      field: 'quantityKg',
      invalidMessage: 'Enter a valid quantity.',
    }))
    expect(error.message).toBe('Enter a valid quantity.')
    expect(error.fieldErrors).toEqual({ quantityKg: 'Enter a valid quantity.' })
  })
})
