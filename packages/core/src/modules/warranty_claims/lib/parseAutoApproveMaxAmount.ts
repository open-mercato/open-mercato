import { isNegativeDecimal } from '@open-mercato/shared/lib/decimal'
import { parseLocaleDecimal } from '@open-mercato/shared/lib/number'

/**
 * Parses the warranty auto-approve limit a user typed into its exact decimal string
 * (`'150.5'`), so the money value keeps every digit on its way to the API. Both `,` and `.`
 * are accepted as the decimal separator so Polish `150,5` is 150.5, not 1505 (issue #9430).
 * Returns null for blank input; callers treat that as "no limit". Negative or unparseable
 * values also return null so the form can show an error instead of silently saving a
 * different amount.
 */
export function parseAutoApproveMaxAmountExact(input: string, locale?: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  const exact = parseLocaleDecimal(trimmed, locale)
  if (exact === null || isNegativeDecimal(exact)) return null
  return exact
}

/**
 * Numeric form of `parseAutoApproveMaxAmountExact`, for callers that compare the limit as a
 * plain number.
 */
export function parseAutoApproveMaxAmount(input: string, locale?: string): number | null {
  const exact = parseAutoApproveMaxAmountExact(input, locale)
  if (exact === null) return null
  const parsed = Number(exact)
  return Number.isFinite(parsed) ? parsed : null
}
