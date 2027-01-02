import { parseLocaleNumber } from '@open-mercato/shared/lib/number'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { EUDR_MAX_QUANTITY } from '../data/validators'
import type { Translator } from './formConfig'

export type EudrQuantityField = 'quantityKg' | 'supplementaryQuantity'

export function parseEudrQuantityInput(
  value: unknown,
  translate: Translator,
  locale: string,
  options: {
    field: EudrQuantityField
    invalidMessage: string
  },
): number | null {
  if (value === null || value === undefined) return null
  let parsedNumber: number | null
  if (typeof value === 'number') {
    parsedNumber = Number.isFinite(value) ? value : null
  } else if (typeof value === 'string') {
    const text = value.trim()
    if (!text.length) return null
    parsedNumber = parseLocaleNumber(text, locale)
  } else {
    return null
  }
  if (parsedNumber === null || parsedNumber <= 0) {
    throw createCrudFormError(options.invalidMessage, { [options.field]: options.invalidMessage })
  }
  if (parsedNumber > EUDR_MAX_QUANTITY) {
    const message = translate('eudr.errors.quantityTooLarge')
    throw createCrudFormError(message, { [options.field]: message })
  }
  return parsedNumber
}
