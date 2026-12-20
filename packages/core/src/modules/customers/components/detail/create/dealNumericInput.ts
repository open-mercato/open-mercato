import { decimalToString, isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { parseLocaleDecimal } from '@open-mercato/shared/lib/number'

/**
 * Input sanitizers for the deal create form's numeric fields. They guarantee the
 * underlying state only ever holds a valid numeric string (or empty), so non-numeric
 * input can never reach the zod schema and surface a raw "expected number" type error.
 */

const DOT_GROUPED_AMOUNT = /^[1-9]\d*(\.\d{3})+(?:,|$)/
const STRICT_DOT_GROUPED_DEAL_AMOUNT = /^[+-]?[1-9]\d{0,2}(\.\d{3})+(?:,\d*)?$/
const STRICT_COMMA_GROUPED_DEAL_AMOUNT = /^[+-]?[1-9]\d{0,2}(,\d{3})+(?:\.\d*)?$/

function usesDecimalComma(locale: string | undefined): boolean {
  if (!locale) return false
  const decimal = new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === 'decimal')
  return decimal?.value === ','
}

/**
 * Keep only digits and a single decimal point; strips letters, signs, and extra dots.
 * A comma is the decimal separator where the locale writes it that way (`12,50` is 12.50
 * in Polish) and a grouping separator everywhere else (`1,250` is 1250 in English).
 * In decimal-comma locales (`de`, `es`, `pl`), dot-grouped thousands amounts such as
 * `15.000`, `1.250.000`, and `1.250,50` strip the grouping dots so deal values are not
 * silently divided by 1000.
 */
export function sanitizeAmount(raw: string, locale?: string): string {
  const stripped = raw.replace(/[^\d.,]/g, '')
  const normalized = usesDecimalComma(locale)
    ? (DOT_GROUPED_AMOUNT.test(stripped) ? stripped.replace(/\./g, '') : stripped).replace(/,/g, '.')
    : stripped.replace(/,/g, '')
  const firstDot = normalized.indexOf('.')
  if (firstDot === -1) return normalized
  return normalized.slice(0, firstDot + 1) + normalized.slice(firstDot + 1).replace(/\./g, '')
}

/**
 * Parses a deal amount entered in a locale-aware decimal input (`DealForm`).
 * Preserves negative signs so validation rejects negative deals, and treats
 * dot-grouped thousands (`15.000`, `1.250.000`, `1.250,50`) as thousands in
 * decimal-comma locales (`de`, `es`, `pl`) before falling back to `parseLocaleDecimal`.
 */
export function parseDealAmount(raw: string, locale?: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const compact = trimmed.replace(/[−‒–—]/g, '-').replace(/[\s'’ʼ]/g, '')
  if (usesDecimalComma(locale)) {
    if (STRICT_DOT_GROUPED_DEAL_AMOUNT.test(compact)) {
      const normalized = compact.replace(/\./g, '').replace(',', '.')
      if (isDecimalInput(normalized)) return decimalToString(normalized)
    }
  } else if (STRICT_COMMA_GROUPED_DEAL_AMOUNT.test(compact)) {
    const normalized = compact.replace(/,/g, '')
    if (isDecimalInput(normalized)) return decimalToString(normalized)
  }
  return parseLocaleDecimal(raw, locale) ?? raw
}

/** Digits only, clamped to 0–100, so probability is always a valid percentage. */
export function sanitizeProbability(raw: string): string {
  const digits = raw.replace(/\D/g, '')
  if (!digits) return ''
  return String(Math.min(100, Number(digits)))
}
