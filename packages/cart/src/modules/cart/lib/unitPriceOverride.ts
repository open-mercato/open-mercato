import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { countDecimalPlaces, decimalToString, divideDecimals, roundDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'
import { isNegativeMoney } from '@open-mercato/shared/lib/money'
import type { Money } from '@open-mercato/shared/lib/money'
import type { Cart, CartLine, CartLineUnitPriceOverrideBasis } from '../data/entities'

// Release 5, slice CA2b (D-R5-19, D-CA2b-1, cart spec §4.2): a merchant-fixed unit price on a
// pay-link line. Stored as `MoneyColumns` plus a basis; shared by `commands/lines.ts` (which
// writes it) and `lib/reprice.ts` (which must keep it), so both price an override line the
// same way.

export type CartLineUnitPriceOverrideInput = {
  amount: Money
  basis: CartLineUnitPriceOverrideBasis
}

export type StoredUnitPriceOverride = {
  amount: string
  basis: CartLineUnitPriceOverrideBasis
  currencyDecimalPlaces: number
}

const DEFAULT_CURRENCY_DECIMAL_PLACES = 2

type TaxRateSource = string | number | null | undefined

export function readUnitPriceOverride(line: Pick<CartLine, 'unitPriceOverride' | 'unitPriceOverrideBasis'>): StoredUnitPriceOverride | null {
  const columns = line.unitPriceOverride
  const basis = line.unitPriceOverrideBasis
  if (!columns || columns.amount == null || (basis !== 'net' && basis !== 'gross')) return null
  const decimalPlaces = Number(columns.currencyDecimalPlaces)
  return {
    amount: String(columns.amount),
    basis,
    currencyDecimalPlaces: Number.isInteger(decimalPlaces) && decimalPlaces >= 0 ? decimalPlaces : DEFAULT_CURRENCY_DECIMAL_PLACES,
  }
}

export function hasUnitPriceOverride(line: Pick<CartLine, 'unitPriceOverride' | 'unitPriceOverrideBasis'>): boolean {
  return readUnitPriceOverride(line) !== null
}

/**
 * Checks a command-input override against the cart it targets: a known basis, a `Money` in the
 * cart's own currency (D-CA2b-1) and a non-negative amount. Returns the stored shape.
 */
export function parseUnitPriceOverrideInput(cart: Pick<Cart, 'currencyCode'>, input: CartLineUnitPriceOverrideInput): StoredUnitPriceOverride {
  if (input.basis !== 'net' && input.basis !== 'gross') {
    throw badRequest('[internal] unitPriceOverride.basis must be "net" or "gross"')
  }
  const amount = input.amount
  if (!amount || typeof amount !== 'object' || !amount.currency || typeof amount.amount?.toFixed !== 'function') {
    throw badRequest('[internal] unitPriceOverride.amount must be a Money value')
  }
  if (amount.currency.code.toUpperCase() !== cart.currencyCode.toUpperCase()) {
    throw badRequest('[internal] unitPriceOverride.amount must be in the cart currency')
  }
  if (isNegativeMoney(amount)) {
    throw badRequest('[internal] unitPriceOverride.amount must not be negative')
  }
  const columns = moneyToColumns(amount)
  return { amount: columns.amount, basis: input.basis, currencyDecimalPlaces: columns.currencyDecimalPlaces }
}

export function writeUnitPriceOverride(line: CartLine, money: Money, basis: CartLineUnitPriceOverrideBasis): void {
  line.unitPriceOverride = moneyToColumns(money)
  line.unitPriceOverrideBasis = basis
}

/**
 * §4.2: the override line uses "the tax rate the catalog resolves for the product". The price
 * rows resolve as usual and their rate wins; when no row resolves or the winning row carries no
 * rate, the variant's, then the product's own `tax_rate` is used, then the `fallback`.
 */
export function pickOverrideTaxRate(resolvedTaxRatePercent: number | null | undefined, ...sources: TaxRateSource[]): string | null {
  if (resolvedTaxRatePercent !== null && resolvedTaxRatePercent !== undefined) return String(resolvedTaxRatePercent)
  for (const source of sources) {
    if (source !== null && source !== undefined && String(source).trim() !== '') return String(source)
  }
  return null
}

/**
 * The other side of an override's unit price, derived at the line's tax rate the way
 * `taxCalculationService` derives a price row's: rounded to the currency's decimals (or the
 * amount's own, when finer). Only stored for the readers that need both sides (promotions, the
 * line view); line and cart totals keep using the override side alone.
 */
export function deriveUnitPriceOverrideCounterpart(override: StoredUnitPriceOverride, taxRate: string | null): string {
  const amount = toDecimal(override.amount)
  const fraction = taxRate !== null && taxRate.trim() !== '' ? divideDecimals(taxRate, 100) : toDecimal(0)
  if (!fraction.gt(0)) return decimalToString(amount)
  const multiplier = fraction.plus(1)
  const decimalPlaces = Math.max(override.currencyDecimalPlaces, countDecimalPlaces(amount))
  const counterpart = override.basis === 'net' ? amount.times(multiplier) : divideDecimals(amount, multiplier)
  return decimalToString(roundDecimal(counterpart, decimalPlaces))
}

/** The line's price snapshot under an override: both unit sides, no price row, kind or tier. */
export function applyUnitPriceOverrideSnapshot(line: CartLine, override: StoredUnitPriceOverride, taxRate: string | null, pricedAt: Date): void {
  const counterpart = deriveUnitPriceOverrideCounterpart(override, taxRate)
  line.unitPriceNet = override.basis === 'net' ? override.amount : counterpart
  line.unitPriceGross = override.basis === 'gross' ? override.amount : counterpart
  line.taxRate = taxRate
  line.priceKindId = null
  line.priceRowId = null
  line.priceTierMinQuantity = null
  line.pricedAt = pricedAt
}

/** The `salesCalculationService` unit-price inputs: exact decimal strings, never `Number()`. */
export function unitPriceOverrideTotalsInput(override: StoredUnitPriceOverride, taxRate: string | null) {
  return {
    unitPriceNet: null,
    unitPriceGross: null,
    unitPriceNetExact: override.basis === 'net' ? override.amount : null,
    unitPriceGrossExact: override.basis === 'gross' ? override.amount : null,
    taxRate: taxRate !== null ? Number(taxRate) : null,
  }
}
