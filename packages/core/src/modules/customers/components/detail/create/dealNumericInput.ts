import { z } from 'zod'
import { decimalToString, isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { parseLocaleDecimal } from '@open-mercato/shared/lib/number'

/**
 * Numeric input helpers for deal forms. `sanitizeAmount` and `parseDealAmount` normalize
 * locale-formatted currency amounts, while `parseDealProbability` validates whole-number
 * percentages without mutating invalid input into a different number.
 */

const DOT_GROUPED_AMOUNT = /^[1-9]\d*(\.\d{3})+(?:,|$)/
const STRICT_DOT_GROUPED_DEAL_AMOUNT = /^[+-]?[1-9]\d{0,2}(\.\d{3})+(?:,\d*)?$/
const STRICT_COMMA_GROUPED_DEAL_AMOUNT = /^[+-]?[1-9]\d{0,2}(,\d{3})+(?:\.\d*)?$/
const WHOLE_PROBABILITY_PATTERN = /^\d+$/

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

/**
 * Parses a deal probability input into a whole integer in 0–100.
 * Returns `undefined` when empty, an integer in `0..100` when valid, or `null` when
 * invalid (decimals with `.` or `,`, negatives, values above 100, or non-numeric text)
 * so invalid input is rejected instead of silently rewritten into another number.
 */
export function parseDealProbability(raw: unknown): number | undefined | null {
  if (raw === '' || raw === null || raw === undefined) return undefined
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 100 ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (!WHOLE_PROBABILITY_PATTERN.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isInteger(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null
  }
  return null
}

export function isValidDealProbabilityInput(raw: unknown): boolean {
  return parseDealProbability(raw) !== null
}

export const DEAL_PROBABILITY_INVALID_MESSAGE_KEY = 'customers.people.detail.deals.probabilityInvalid'

/**
 * Shared form-level Zod schema for deal probability across CreateDealForm, DealForm,
 * and QuickDealDialog. Parses raw user input without coercing trailing-zero decimals
 * (`7,0`, `7.0`) or precision-rounded fractions (`12.0000000000000001`) into integers.
 */
export const dealProbabilityFieldSchema = z
  .preprocess((value) => {
    const parsed = parseDealProbability(value)
    return parsed === null ? value : parsed
  }, z
    .number(DEAL_PROBABILITY_INVALID_MESSAGE_KEY)
    .int(DEAL_PROBABILITY_INVALID_MESSAGE_KEY)
    .min(0, DEAL_PROBABILITY_INVALID_MESSAGE_KEY)
    .max(100, DEAL_PROBABILITY_INVALID_MESSAGE_KEY)
    .optional())
  .optional()
