import {
  addDecimals,
  compareDecimals,
  decimalToString,
  divideDecimals,
  multiplyDecimals,
  roundDecimal,
  type DecimalInput,
  type DecimalValue,
} from '@open-mercato/shared/lib/decimal'

/**
 * Catalog-owned buyer price derivation and fallback tax-rate selection, shared by
 * `catalogBuyerPricingService` (cart/order lines) and the storefront's page-batched
 * `ecommerce/lib/storefrontPricing.ts`. Pure functions only: each caller keeps its own
 * query ownership, caching, scope, precision policy and error contract.
 */

export type BuyerPriceSide = 'net' | 'gross'

export type BuyerTaxRateCandidate = {
  rate: string | number | null | undefined
  customerGroupId?: string | null
  channelId?: string | null
  priority?: number | null
  isDefault?: boolean | null
  code: string
  startsAt?: Date | null
  endsAt?: Date | null
}

export type DeriveBuyerPriceSideInput = {
  amount: DecimalInput
  ratePercent: DecimalInput
  target: BuyerPriceSide
  decimalPlaces: number
}

export function buyerTaxFactor(ratePercent: DecimalInput): DecimalValue {
  return addDecimals(1, divideDecimals(ratePercent, 100))
}

export function hasPositiveBuyerTaxFactor(ratePercent: DecimalInput): boolean {
  return compareDecimals(buyerTaxFactor(ratePercent), 0) > 0
}

/**
 * Derives the `target` side from the other side's exact `amount` and the percentage rate,
 * rounded half up to `decimalPlaces`. Returns an exact decimal string. Throws when the factor
 * is zero for a net derivation or the result is out of the decimal range; callers decide how
 * an unusable rate or out-of-range result surfaces (see `hasPositiveBuyerTaxFactor`).
 */
export function deriveBuyerPriceSide({ amount, ratePercent, target, decimalPlaces }: DeriveBuyerPriceSideInput): string {
  const factor = buyerTaxFactor(ratePercent)
  const derived = target === 'gross' ? multiplyDecimals(amount, factor) : divideDecimals(amount, factor)
  return decimalToString(roundDecimal(derived, decimalPlaces))
}

function parseRate(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

export function compareBuyerTaxRates(left: BuyerTaxRateCandidate, right: BuyerTaxRateCandidate): number {
  const channelDiff = (right.channelId ? 1 : 0) - (left.channelId ? 1 : 0)
  if (channelDiff !== 0) return channelDiff
  const defaultDiff = (right.isDefault ? 1 : 0) - (left.isDefault ? 1 : 0)
  if (defaultDiff !== 0) return defaultDiff
  const priorityDiff = (right.priority ?? 0) - (left.priority ?? 0)
  if (priorityDiff !== 0) return priorityDiff
  return left.code < right.code ? -1 : left.code > right.code ? 1 : 0
}

/**
 * Selects the fallback percentage rate from already-loaded candidates (Storefront Public API §6.2
 * multi-group rule): only rates valid at `date` count; `customer_group_id` is single-valued, so the
 * rate of the first group in `customerGroupIds` order that has one wins, otherwise the ungrouped
 * rate applies. Within a group, channel-specific beats channel-less, then default, then higher
 * priority, then the lower code.
 */
export function selectBuyerTaxRate(
  rates: BuyerTaxRateCandidate[],
  customerGroupIds: string[],
  date: Date,
): number | null {
  const active = rates.filter(
    (rate) => (!rate.startsAt || rate.startsAt <= date) && (!rate.endsAt || rate.endsAt >= date),
  )
  const pick = (candidates: BuyerTaxRateCandidate[]): number | null => {
    if (!candidates.length) return null
    const [best] = [...candidates].sort(compareBuyerTaxRates)
    return parseRate(best.rate)
  }
  for (const groupId of customerGroupIds) {
    const groupRate = pick(active.filter((rate) => rate.customerGroupId === groupId))
    if (groupRate !== null) return groupRate
  }
  return pick(active.filter((rate) => !rate.customerGroupId))
}
