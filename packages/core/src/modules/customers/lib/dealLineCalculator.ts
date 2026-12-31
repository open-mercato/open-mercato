import { countDecimalPlaces, decimalToString, isNegativeDecimal, type DecimalInput } from '@open-mercato/shared/lib/decimal'
import {
  compareMoney,
  multiplyMoney,
  roundMoney,
  subtractMoney,
  zeroMoney,
  type Money,
} from '@open-mercato/shared/lib/money'

export const DEAL_LINE_MAX_ACTIVE = 1000
export const DEAL_LINE_MAX_QUANTITY = 1_000_000
export const DEAL_LINE_DECIMAL_PLACES = 4
const MAX_INTEGER_DIGITS = 14
const ONE_PERCENT = '0.01'

export type DealLineDiscount =
  | { type: 'none' }
  | { type: 'percent'; percent: string }
  | { type: 'fixed'; amount: Money }

export type DealLineTotal =
  | { lineTotal: Money }
  | { field: 'unitPrice' | 'discountAmount'; reason: 'totalTooLarge' | 'discountTooLarge' }

export function normalizeDealCurrency(currency: string | null | undefined): string {
  return currency?.trim().toUpperCase() ?? ''
}

export function isDealCurrencyCode(currency: string): boolean {
  return /^[A-Z]{3}$/.test(currency)
}

export function fitsDealAmountDigits(amount: DecimalInput): boolean {
  return decimalToString(amount).replace('-', '').split('.')[0].length <= MAX_INTEGER_DIGITS
}

export function isDealLineAmount(amount: string): boolean {
  return !isNegativeDecimal(amount) && fitsDealAmountDigits(amount) &&
    countDecimalPlaces(amount) <= DEAL_LINE_DECIMAL_PLACES
}

function discountValue(gross: Money, discount: DealLineDiscount): Money {
  if (discount.type === 'fixed') return discount.amount
  if (discount.type === 'percent') return multiplyMoney(multiplyMoney(gross, discount.percent), ONE_PERCENT)
  return zeroMoney(gross.currency)
}

export function calculateDealLineTotal(quantity: string, unitPrice: Money, discount: DealLineDiscount): DealLineTotal {
  const gross = multiplyMoney(unitPrice, quantity)
  const reduction = discountValue(gross, discount)
  if (compareMoney(reduction, gross) > 0) return { field: 'discountAmount', reason: 'discountTooLarge' }
  const lineTotal = roundMoney(subtractMoney(gross, reduction), {
    decimalPlaces: DEAL_LINE_DECIMAL_PLACES,
    mode: 'halfUp',
  })
  return fitsDealAmountDigits(lineTotal.amount) ? { lineTotal } : { field: 'unitPrice', reason: 'totalTooLarge' }
}
