import { isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { resolveLocaleNumberSeparators } from '@open-mercato/shared/lib/number'

export function formatPromotionDecimal(value: unknown, locale = 'en'): string {
  const raw = value == null ? '' : String(value)
  if (!isDecimalInput(raw)) return raw
  const { decimal } = resolveLocaleNumberSeparators(locale)
  return decimal === '.' ? raw : raw.replace('.', decimal)
}
