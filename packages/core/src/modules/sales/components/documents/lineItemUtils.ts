"use client"

import {
  DEFAULT_AMOUNT_DECIMAL_PLACES,
  FX_DECIMAL_PLACES,
  addDecimals,
  countDecimalPlaces,
  decimalToNumber,
  decimalToString,
  divideDecimals,
  multiplyDecimals,
  parseDecimal,
  resolveAmountDecimalPlaces,
  resolveIsoCurrencyDecimalPlaces,
  roundDecimal,
  toDecimal,
  type DecimalInput,
  type DecimalValue,
} from '@open-mercato/shared/lib/decimal'
import { formatCurrency } from '@open-mercato/ui/utils/format'

type TranslateWithFallback = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) => string

export type TranslateLineItemServerErrorOptions = {
  availableUnits?: ReadonlyArray<string | null | undefined>
}

const PREFERRED_SUGGESTED_UNIT_CODES = ['pc', 'kg', 'm', 'l', 'hour'] as const
const MAX_SUGGESTED_UNIT_CODES = 6

export function selectSuggestedUnitCodes(
  availableUnits?: ReadonlyArray<string | null | undefined>,
  limit = MAX_SUGGESTED_UNIT_CODES,
): string[] {
  if (!availableUnits?.length || limit <= 0) return []
  const unique = new Map<string, string>()
  for (const raw of availableUnits) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (!unique.has(key)) unique.set(key, trimmed)
  }
  if (!unique.size) return []
  const selected: string[] = []
  for (const preferred of PREFERRED_SUGGESTED_UNIT_CODES) {
    const match = unique.get(preferred)
    if (match) {
      selected.push(match)
      unique.delete(preferred)
      if (selected.length >= limit) return selected
    }
  }
  const remaining = Array.from(unique.values()).sort((left, right) => left.localeCompare(right))
  for (const code of remaining) {
    selected.push(code)
    if (selected.length >= limit) break
  }
  return selected
}

export function translateLineItemServerError(
  message: string,
  t: TranslateWithFallback,
  options?: TranslateLineItemServerErrorOptions,
): string {
  if (message === "uom.unit_not_found") {
    const suggestedUnits = selectSuggestedUnitCodes(options?.availableUnits)
    if (suggestedUnits.length > 0) {
      return t(
        "sales.documents.items.errors.uom.unitNotFoundWithAvailable",
        "The specified unit code is not recognized. Accepted units include: {{units}}.",
        { units: suggestedUnits.join(", ") },
      )
    }
    return t(
      "sales.documents.items.errors.uom.unitNotFound",
      "The specified unit code is not recognized. Use an accepted unit code (e.g. pc, kg, m, l, hour).",
    )
  }
  const translations: Record<string, { key: string; fallback: string }> = {
    "uom.conversion_not_found": {
      key: "sales.documents.items.errors.uom.conversionNotFound",
      fallback: "No unit conversion found for this product.",
    },
    "uom.default_unit_missing": {
      key: "sales.documents.items.errors.uom.defaultUnitMissing",
      fallback: "Product is missing a default base unit.",
    },
    "uom.invalid_factor": {
      key: "sales.documents.items.errors.uom.invalidFactor",
      fallback: "Conversion factor must be a positive number.",
    },
    "uom.precision_overflow": {
      key: "sales.documents.items.errors.uom.precisionOverflow",
      fallback: "Result exceeds the allowed decimal precision.",
    },
  }
  const translation = translations[message]
  if (translation) return t(translation.key, translation.fallback)
  return message
}

export function normalizeNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length) {
    const parsed = Number(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return fallback
}

/**
 * A catalog price is only usable on a line when it carries a positive amount, because line
 * submission rejects a unit price of zero. Returns the amount for the requested mode, falling
 * back to the other mode only when the requested amount is missing, or `null` when the price
 * has no positive amount to use.
 */
export function resolveCatalogPriceAmount(
  amountNet: number | null | undefined,
  amountGross: number | null | undefined,
  mode: 'net' | 'gross',
): number | null {
  const exact = resolveCatalogPriceAmountExact(amountNet, amountGross, mode)
  return exact === null ? null : decimalToNumber(exact)
}

/** Exact variant of {@link resolveCatalogPriceAmount}: same rules, decimal string result. */
export function resolveCatalogPriceAmountExact(
  amountNet: DecimalInput | null | undefined,
  amountGross: DecimalInput | null | undefined,
  mode: 'net' | 'gross',
): string | null {
  const [preferred, fallback] = mode === 'net' ? [amountNet, amountGross] : [amountGross, amountNet]
  const amount = parseDecimal(preferred) ?? parseDecimal(fallback)
  return amount && amount.gt(0) ? decimalToString(amount) : null
}

/**
 * Pass `locale` to format in the application locale (`useLocale()` in client components).
 * Omitting it keeps the runtime default, which varies per machine and is therefore not
 * assertable in tests.
 */
export function formatMoney(
  value: number | string,
  currency: string | null | undefined,
  locale?: string,
  decimalPlaces?: number | null,
): string {
  const exact = parseDecimal(value)
  if (!exact) return String(value)
  if (!currency) {
    const digits =
      typeof decimalPlaces === 'number' && Number.isInteger(decimalPlaces) && decimalPlaces >= 0 ? decimalPlaces : 2
    return exact.toFixed(digits)
  }
  return formatCurrency(decimalToString(exact), currency, locale, decimalPlaces) ?? decimalToString(exact)
}

export function toExactAmount(value: unknown): string | null {
  const exact = parseDecimal(typeof value === 'string' ? value.trim() : value)
  return exact ? decimalToString(exact) : null
}

export function resolveMoneyDecimalPlaces(...values: Array<DecimalInput | null | undefined>): number {
  return values.reduce<number>((places, value) => {
    if (value === null || value === undefined) return places
    return Math.max(places, countDecimalPlaces(value))
  }, DEFAULT_AMOUNT_DECIMAL_PLACES)
}

export function roundMoney(value: DecimalInput, decimalPlaces: number = DEFAULT_AMOUNT_DECIMAL_PLACES): string {
  return decimalToString(roundDecimal(value, decimalPlaces))
}

function resolveTaxMultiplier(taxRate: DecimalInput | null | undefined): DecimalValue | null {
  const rate = parseDecimal(taxRate)
  const multiplier = addDecimals(1, rate ? divideDecimals(rate, 100) : 0)
  return multiplier.gt(0) ? multiplier : null
}

function resolveDerivedDecimalPlaces(source: DecimalInput, decimalPlaces: number | null | undefined): number {
  const sourcePlaces = resolveMoneyDecimalPlaces(source)
  return typeof decimalPlaces === 'number' && Number.isInteger(decimalPlaces) && decimalPlaces >= 0
    ? Math.max(sourcePlaces, decimalPlaces)
    : sourcePlaces
}

/**
 * Gross for `net` at `taxRate`, rounded to DEFAULT_AMOUNT_DECIMAL_PLACES or the
 * source's decimals, or to `decimalPlaces` when that is more.
 */
export function grossFromNet(
  net: DecimalInput,
  taxRate: DecimalInput | null | undefined,
  decimalPlaces?: number | null,
): string {
  const multiplier = resolveTaxMultiplier(taxRate)
  return multiplier
    ? roundMoney(multiplyDecimals(net, multiplier), resolveDerivedDecimalPlaces(net, decimalPlaces))
    : decimalToString(net)
}

/**
 * Net for `gross` at `taxRate`, rounded to DEFAULT_AMOUNT_DECIMAL_PLACES or the
 * source's decimals, or to `decimalPlaces` when that is more.
 */
export function netFromGross(
  gross: DecimalInput,
  taxRate: DecimalInput | null | undefined,
  decimalPlaces?: number | null,
): string {
  const multiplier = resolveTaxMultiplier(taxRate)
  return multiplier
    ? roundMoney(divideDecimals(gross, multiplier, FX_DECIMAL_PLACES), resolveDerivedDecimalPlaces(gross, decimalPlaces))
    : decimalToString(gross)
}

/** A currency code with the decimal places the tenant configured for it, when known. */
export type CurrencyPrecision = {
  code?: string | null
  decimalPlaces?: number | null
}

/** The configured decimal places, else the ISO 4217 digits, else `null` for an unknown code. */
export function resolveCurrencyDecimalPlaces(currency: CurrencyPrecision | null | undefined): number | null {
  const configured = currency?.decimalPlaces
  if (typeof configured === 'number' && Number.isInteger(configured) && configured >= 0) return configured
  return resolveIsoCurrencyDecimalPlaces(currency?.code)
}

function maxSourceDecimalPlaces(base: number, sources: Array<DecimalInput | null | undefined>): number {
  return sources.reduce<number>((places, source) => {
    if (source === null || source === undefined) return places
    return Math.max(places, countDecimalPlaces(source))
  }, base)
}

/**
 * Decimal places an amount a dialog fills in for the user is rounded to: the
 * currency's configured decimals, else its ISO 4217 digits, else
 * DEFAULT_AMOUNT_DECIMAL_PLACES for an unknown code, or more when a typed source
 * amount carries more.
 */
export function resolveAutoFillDecimalPlaces(
  currency: CurrencyPrecision | null | undefined,
  ...sources: Array<DecimalInput | null | undefined>
): number {
  return maxSourceDecimalPlaces(resolveCurrencyDecimalPlaces(currency) ?? DEFAULT_AMOUNT_DECIMAL_PLACES, sources)
}

/**
 * Decimal places a stored line total is rounded to: the currency's decimals but
 * never fewer than DEFAULT_AMOUNT_DECIMAL_PLACES, as the server rounds them, or
 * more when a source amount carries more.
 */
export function resolveStoredAmountDecimalPlaces(
  currency: CurrencyPrecision | null | undefined,
  ...sources: Array<DecimalInput | null | undefined>
): number {
  return maxSourceDecimalPlaces(resolveAmountDecimalPlaces(resolveCurrencyDecimalPlaces(currency)), sources)
}

export function roundAutoFilledAmount(
  value: DecimalInput,
  currency: CurrencyPrecision | null | undefined,
  ...sources: Array<DecimalInput | null | undefined>
): string {
  const decimalPlaces = resolveAutoFillDecimalPlaces(currency, ...sources)
  return roundDecimal(value, decimalPlaces).toFixed(decimalPlaces)
}

/**
 * Net and gross unit prices for a unit price typed in `priceMode`: the typed side
 * is kept as entered and the other side is rounded to the stored amount precision
 * of `currency`, as the server stores line amounts.
 */
export function deriveUnitPrices(
  priceMode: 'net' | 'gross',
  unitPrice: string,
  taxRate: DecimalInput | null | undefined,
  currency: CurrencyPrecision | null | undefined,
): { unitPriceNet: string; unitPriceGross: string } {
  const decimalPlaces = resolveStoredAmountDecimalPlaces(currency, unitPrice)
  return priceMode === 'net'
    ? { unitPriceNet: unitPrice, unitPriceGross: grossFromNet(unitPrice, taxRate, decimalPlaces) }
    : { unitPriceNet: netFromGross(unitPrice, taxRate, decimalPlaces), unitPriceGross: unitPrice }
}

/** The other side of a typed net or gross amount, rounded like `roundAutoFilledAmount`. */
export function autoFillOppositeAmount(
  source: 'net' | 'gross',
  amount: DecimalInput,
  taxRate: DecimalInput | null | undefined,
  currency: CurrencyPrecision | null | undefined,
): string {
  const multiplier = resolveTaxMultiplier(taxRate)
  const opposite = !multiplier
    ? toDecimal(amount)
    : source === 'net'
      ? multiplyDecimals(amount, multiplier)
      : divideDecimals(amount, multiplier, FX_DECIMAL_PLACES)
  return roundAutoFilledAmount(opposite, currency, amount)
}

export type LineDiscountDisplay = {
  amount: number | null
  percent: number | null
}

type LineDiscountSource = {
  discountAmount?: unknown
  discountPercent?: unknown
  unitPriceNet?: unknown
  quantity?: unknown
}

const DISCOUNT_MATCH_TOLERANCE = 0.01
const DISCOUNT_MATCH_TOLERANCE_PER_UNIT = 0.0001

function percentAccountsForAmount(
  line: LineDiscountSource,
  percent: number,
  amount: number,
): boolean {
  if (percent <= 0) return false
  const quantity = normalizeNumber(line.quantity, 0)
  const netBeforeDiscount = normalizeNumber(line.unitPriceNet, 0) * quantity
  if (netBeforeDiscount <= 0) return false
  const tolerance = Math.max(
    DISCOUNT_MATCH_TOLERANCE,
    quantity * DISCOUNT_MATCH_TOLERANCE_PER_UNIT,
  )
  return Math.abs((percent / 100) * netBeforeDiscount - amount) <= tolerance
}

export function resolveLineDiscountDisplay(
  line: LineDiscountSource,
): LineDiscountDisplay | null {
  const amount = normalizeNumber(line.discountAmount, 0)
  const percent = normalizeNumber(line.discountPercent, 0)
  if (amount !== 0) {
    return {
      amount,
      percent: amount > 0 && percentAccountsForAmount(line, percent, amount) ? percent : null,
    }
  }
  if (percent > 0) return { amount: null, percent }
  return null
}

export function normalizeCurrencyCode(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length ? value.trim().toUpperCase() : null
}

export function buildServiceLookupSubtitle(
  title: string | null | undefined,
  scope: string | null | undefined,
  description: string | null | undefined,
): string | undefined {
  const normalizedTitle = typeof title === 'string' ? title.trim() : ''
  const normalizedTitleLower = normalizedTitle.toLowerCase()
  for (const candidate of [scope, description]) {
    const text = typeof candidate === 'string' ? candidate.trim() : ''
    if (!text) continue
    if (!normalizedTitleLower) return text
    const lower = text.toLowerCase()
    if (lower === normalizedTitleLower) continue
    if (lower.startsWith(normalizedTitleLower)) {
      const remainder = text.slice(normalizedTitle.length).replace(/^[\s:–—-]+/, '').trim()
      if (remainder) return remainder
      continue
    }
    return text
  }
  return undefined
}
