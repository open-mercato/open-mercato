import {
  compareDecimals,
  countDecimalPlaces,
  decimalToNumber,
  resolveExactDecimal,
  resolveIsoCurrencyDecimalPlaces,
} from '@open-mercato/shared/lib/decimal'
import { formatLocaleDecimalInput, parseLocaleDecimal } from '@open-mercato/shared/lib/number'
import { formatCurrency } from '@open-mercato/ui/utils/format'

/**
 * Client-safe amount helpers for the public pay page. Amounts travel as a
 * `number` (kept for display and injection widgets) plus an exact decimal string
 * so values beyond float precision reach the server unchanged.
 */

export type PayPageAmount = {
  amount: number | null
  amountExact: string | null
}

export type PayPageSubmitBodyInput = {
  amount: number | null
  amountExact?: string | null
}

export type PayPageCustomAmountBounds = {
  customAmountMin?: number | null
  customAmountMinExact?: string | null
  customAmountMax?: number | null
  customAmountMaxExact?: string | null
  customAmountCurrencyCode?: string | null
  customAmountCurrencyDecimalPlaces?: number | null
}

export type PayPageCustomAmountIssue = 'required' | 'min' | 'max' | 'precision'

export type PayPageCustomAmountPrecisionError = {
  amount: string
  formattedAmount: string
  currencyCode: string
  decimalPlaces: number
}

const PLAIN_AMOUNT_DECIMAL_PLACES = 2

export function toPayPageAmount(legacy: unknown, exact: unknown): PayPageAmount {
  const amountExact = resolveExactDecimal(exact, legacy)
  if (amountExact == null) return { amount: null, amountExact: null }
  return { amount: decimalToNumber(amountExact), amountExact }
}

export function parsePayPageAmountInput(value: string, locale?: string): PayPageAmount {
  const parsed = parseLocaleDecimal(value, locale)
  if (parsed == null) return { amount: null, amountExact: null }
  return { amount: decimalToNumber(parsed), amountExact: parsed }
}

export function formatPayPageAmountInput(
  value: number | string | null | undefined,
  locale?: string,
  exact?: string | null,
): string {
  const resolved = resolveExactDecimal(exact, value)
  if (resolved == null) return ''
  return formatLocaleDecimalInput(resolved, locale)
}

/**
 * Applies an amount set through the pay page form API. Strings are parsed
 * exactly; a number keeps the current exact string only while it still stands
 * for the same value, so a widget changing the number is never overridden.
 */
export function applyPayPageAmountValue(current: PayPageAmount, value: unknown, locale?: string): PayPageAmount {
  if (typeof value === 'string') return parsePayPageAmountInput(value, locale)
  if (typeof value !== 'number' || !Number.isFinite(value)) return { amount: null, amountExact: null }
  return { amount: value, amountExact: resolveExactDecimal(current.amountExact, value) }
}

export function buildPayPageSubmitBody<TData extends PayPageSubmitBodyInput>(
  data: TData,
): Omit<TData, 'amount' | 'amountExact'> & { amount: string | null } {
  const { amount, amountExact, ...rest } = data
  return { ...rest, amount: resolveExactDecimal(amountExact, amount) }
}

export function resolvePayPageCurrencyDecimalPlaces(
  currencyCode: string | null | undefined,
  configuredDecimalPlaces?: number | null,
): number | null {
  const isoDecimalPlaces = resolveIsoCurrencyDecimalPlaces(currencyCode)
  const configured =
    typeof configuredDecimalPlaces === 'number' && Number.isInteger(configuredDecimalPlaces) && configuredDecimalPlaces >= 0
      ? configuredDecimalPlaces
      : null
  if (configured !== null && isoDecimalPlaces !== null) {
    return Math.min(configured, isoDecimalPlaces)
  }
  return configured ?? isoDecimalPlaces
}

export function findPayPageCustomAmountPrecisionError(
  value: PayPageAmount,
  currencyCode: string | null | undefined,
  locale?: string,
  configuredDecimalPlaces?: number | null,
): PayPageCustomAmountPrecisionError | null {
  const submitted = resolveExactDecimal(value.amountExact, value.amount)
  const normalizedCurrency = currencyCode?.trim().toUpperCase()
  if (submitted == null || !normalizedCurrency) return null
  const decimalPlaces = resolvePayPageCurrencyDecimalPlaces(normalizedCurrency, configuredDecimalPlaces)
  if (decimalPlaces === null || countDecimalPlaces(submitted) <= decimalPlaces) return null
  return {
    amount: submitted,
    formattedAmount: locale ? formatLocaleDecimalInput(submitted, locale) : submitted,
    currencyCode: normalizedCurrency,
    decimalPlaces,
  }
}

export function validatePayPageCustomAmount(
  bounds: PayPageCustomAmountBounds,
  value: PayPageAmount,
): PayPageCustomAmountIssue | null {
  const submitted = resolveExactDecimal(value.amountExact, value.amount)
  if (submitted == null) return 'required'
  if (
    findPayPageCustomAmountPrecisionError(
      value,
      bounds.customAmountCurrencyCode,
      undefined,
      bounds.customAmountCurrencyDecimalPlaces,
    ) != null
  ) {
    return 'precision'
  }
  const minimum = resolveExactDecimal(bounds.customAmountMinExact, bounds.customAmountMin)
  const maximum = resolveExactDecimal(bounds.customAmountMaxExact, bounds.customAmountMax)
  if (maximum != null && compareDecimals(submitted, maximum) > 0) return 'max'
  if (minimum != null && compareDecimals(submitted, minimum) < 0) return 'min'
  return null
}

/**
 * Formats a pay page amount from its exact decimal string, so the page shows
 * every digit that is charged: ISO currencies at their minor-unit digits, codes
 * without a known precision (`ETH`) with all of their decimals.
 */
export function formatPayPageAmount(
  value: number | string | null | undefined,
  currencyCode: string | null | undefined,
  locale: string,
  exact?: string | null,
): string {
  const exactValue = exact ? resolveExactDecimal(exact, value) : null
  const normalizedValue = exactValue ?? (typeof value === 'number' && !Number.isFinite(value) ? 0 : value ?? 0)
  return formatCurrency(
    normalizedValue,
    currencyCode,
    locale,
    currencyCode ? null : PLAIN_AMOUNT_DECIMAL_PLACES,
  ) ?? ''
}
