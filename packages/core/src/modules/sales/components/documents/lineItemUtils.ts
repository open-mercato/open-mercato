"use client"

type TranslateWithFallback = (key: string, fallback?: string) => string

const LINE_ITEM_SERVER_ERROR_TRANSLATIONS = new Map<
  string,
  { key: string; fallback: string }
>([
  [
    "uom.unit_not_found",
    {
      key: "sales.documents.items.errors.uom.unitNotFound",
      fallback: "The specified unit code was not found.",
    },
  ],
  [
    "uom.conversion_not_found",
    {
      key: "sales.documents.items.errors.uom.conversionNotFound",
      fallback: "No unit conversion found for this product.",
    },
  ],
  [
    "uom.default_unit_missing",
    {
      key: "sales.documents.items.errors.uom.defaultUnitMissing",
      fallback: "Product is missing a default base unit.",
    },
  ],
  [
    "uom.invalid_factor",
    {
      key: "sales.documents.items.errors.uom.invalidFactor",
      fallback: "Conversion factor must be a positive number.",
    },
  ],
  [
    "uom.precision_overflow",
    {
      key: "sales.documents.items.errors.uom.precisionOverflow",
      fallback: "Result exceeds the allowed decimal precision.",
    },
  ],
])

export function translateLineItemServerError(
  message: string,
  t: TranslateWithFallback,
): string {
  const translation = LINE_ITEM_SERVER_ERROR_TRANSLATIONS.get(message)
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
 * Pass `locale` to format in the application locale (`useLocale()` in client components).
 * Omitting it keeps the runtime default, which varies per machine and is therefore not
 * assertable in tests.
 */
export function formatMoney(value: number, currency: string | null | undefined, locale?: string): string {
  if (!currency) return value.toFixed(2)
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(value)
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
  if (amount > 0) {
    return {
      amount,
      percent: percentAccountsForAmount(line, percent, amount) ? percent : null,
    }
  }
  if (percent > 0) return { amount: null, percent }
  return null
}
