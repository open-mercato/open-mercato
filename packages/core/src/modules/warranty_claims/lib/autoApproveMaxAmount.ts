import { isDecimalInput, isNegativeDecimal, isWithinDecimalCaps } from '@open-mercato/shared/lib/decimal'
import { formatLocaleDecimalInput, parseLocaleDecimal } from '@open-mercato/shared/lib/number'

export type AutoApproveMaxAmountParseResult =
  | { ok: true; value: string | null }
  | { ok: false }

export function formatAutoApproveMaxAmountInput(
  value: string | number | null | undefined,
  exact?: string | null,
  locale?: string,
): string {
  const raw = typeof exact === 'string' && exact.trim().length > 0
    ? exact.trim()
    : value === null || value === undefined
      ? ''
      : String(value)
  if (!raw.length) return ''
  return isDecimalInput(raw) ? formatLocaleDecimalInput(raw, locale) : raw
}

export function parseAutoApproveMaxAmountInput(
  input: string | null | undefined,
  locale?: string,
): AutoApproveMaxAmountParseResult {
  const trimmed = typeof input === 'string' ? input.trim() : ''
  if (!trimmed.length) return { ok: true, value: null }
  const parsed = parseLocaleDecimal(trimmed, locale)
  if (parsed === null || isNegativeDecimal(parsed) || !isWithinDecimalCaps(parsed)) {
    return { ok: false }
  }
  return { ok: true, value: parsed }
}
