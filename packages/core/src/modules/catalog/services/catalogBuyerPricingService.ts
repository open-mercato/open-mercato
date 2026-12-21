import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import {
  addDecimals,
  compareDecimals,
  decimalToNumber,
  decimalToString,
  decimalsEqual,
  divideDecimals,
  multiplyDecimals,
  parseDecimal,
  resolveAmountDecimalPlaces,
  resolveIsoCurrencyDecimalPlaces,
  roundDecimal,
} from '@open-mercato/shared/lib/decimal'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { SalesTaxRate } from '@open-mercato/core/modules/sales/data/entities'
import { isPromotionPriceKind } from '../lib/omnibusPresentedEntry'
import type { PriceRow, PricingContext } from '../lib/pricing'
import type { CatalogPricingService } from './catalogPricingService'

/**
 * Pricing context for a single cart/order line: the buyer's scoping dimensions plus the
 * quantity and the evaluation date the price rows and tax rates are resolved against.
 */
export type BuyerPricingContext = PricingContext & {
  customerGroupIds: string[]
  currencyCode: string
  quantity: number
  date: Date
  /** The tenant's configured decimal places for `currencyCode`; the ISO 4217 minor units when omitted. */
  currencyDecimalPlaces?: number | null
}

export type BuyerPricingScope = {
  tenantId: string
  organizationId: string
}

/**
 * One collapsed quantity tier (Storefront Public API §6.1 convention — adjacent quantities
 * resolving to the same net/gross pair are merged into a single `[minQuantity, maxQuantity]`
 * band). Present only when the rows actually produce 2+ distinct price points; a flat price
 * yields an empty `tiers` array on `ResolvedLinePrice`.
 */
export type LinePriceTier = {
  minQuantity: number
  maxQuantity: number | null
  amountNet: number | null
  amountGross: number | null
  amountNetExact?: string | null
  amountGrossExact?: string | null
}

export type ResolvedLinePrice = {
  /** The winning `CatalogProductPrice` row for `context`, or `null` when nothing matched. */
  priceRow: PriceRow | null
  amountNet: number | null
  amountGross: number | null
  amountNetExact?: string | null
  amountGrossExact?: string | null
  /** The percentage rate used to derive whichever side the winning row did not carry; `null` when neither side needed deriving or no rate could be resolved. */
  taxRatePercent: number | null
  /**
   * The authored price basis of the winning `priceRow`: `'net'` when the row carries only a
   * net price (gross was derived) or uses an `excluding-tax` price kind; `'gross'` when the
   * row carries only a gross price (net was derived) or uses an `including-tax` price kind;
   * `null` when no row matched or the basis cannot be determined.
   */
  priceBasis?: 'net' | 'gross' | null
  /** `true` when the winning row's price kind is a promotional kind (same semantic as `EvaluateItem.priceIsPromotional`, SPEC-055 D-R4-16). */
  priceIsPromotional: boolean
  /** The tier `context.quantity` currently falls into, or `null` when there is no tiering. */
  currentTier: LinePriceTier | null
  /** The next higher tier a buyer could reach by increasing quantity, or `null` when already at the top tier (or there is no tiering). */
  nextTier: LinePriceTier | null
  tiers: LinePriceTier[]
}

export interface CatalogBuyerPricingService {
  /**
   * Resolves everything a cart/order line needs from a batch of already-fetched
   * `CatalogProductPrice` rows for one product/variant: the winning row (via
   * `catalogPricingService`, so registered resolvers apply), both price sides (deriving
   * the missing one from a resolved tax rate), the current and next quantity tier, and
   * whether the winning row is a promotional price kind.
   *
   * Resolves ONE line at a time, with no shared cache across targets — fine for `cart`'s
   * per-line call sites, but `ecommerce/lib/storefrontPricing.ts`'s page-batch resolution
   * deliberately does NOT call this (3.4 Part A, owner decision 2026-10-16, permanent
   * exemption): calling it once per product/variant on a page regressed the Storefront
   * Public API's O(1)-queries-per-page invariant. See that file's own header comment and
   * `ecommerce/lib/__tests__/storefrontPricingEquivalence.test.ts` for the guard proving the
   * two paths still agree on the same unit price.
   */
  resolveLinePrice(
    em: EntityManager,
    rows: PriceRow[],
    context: BuyerPricingContext,
    scope: BuyerPricingScope,
  ): Promise<ResolvedLinePrice>
}

function parseAmount(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

function parseExactAmount(value: string | number | null | undefined): string | null {
  const parsed = parseDecimal(value)
  return parsed ? decimalToString(parsed) : null
}

function deriveSide(other: string, ratePercent: string, target: 'net' | 'gross', decimalPlaces: number): string {
  const factor = addDecimals(1, divideDecimals(ratePercent, 100))
  const derived = target === 'gross' ? multiplyDecimals(other, factor) : divideDecimals(other, factor)
  return decimalToString(roundDecimal(derived, decimalPlaces))
}

type AmountSource = {
  net: string | number | null | undefined
  gross: string | number | null | undefined
  rowTaxRate: string | number | null | undefined
}

function rowAmountSource(row: PriceRow): AmountSource {
  return { net: row.unitPriceNet, gross: row.unitPriceGross, rowTaxRate: row.taxRate }
}

type TaxRateCandidate = Pick<
  SalesTaxRate,
  'rate' | 'customerGroupId' | 'channelId' | 'priority' | 'isDefault' | 'code' | 'startsAt' | 'endsAt'
>

function compareTaxRates(left: TaxRateCandidate, right: TaxRateCandidate): number {
  const channelDiff = (right.channelId ? 1 : 0) - (left.channelId ? 1 : 0)
  if (channelDiff !== 0) return channelDiff
  const defaultDiff = (right.isDefault ? 1 : 0) - (left.isDefault ? 1 : 0)
  if (defaultDiff !== 0) return defaultDiff
  const priorityDiff = (right.priority ?? 0) - (left.priority ?? 0)
  if (priorityDiff !== 0) return priorityDiff
  return left.code < right.code ? -1 : left.code > right.code ? 1 : 0
}

/**
 * Same multi-group rule as the storefront's `selectStorefrontTaxRate`: `sales_tax_rates.customer_group_id`
 * is single-valued, so the rate of the highest-priority group (in `customerGroupIds` order) that
 * has one wins; otherwise the ungrouped rate applies.
 */
function selectBuyerTaxRate(rates: TaxRateCandidate[], customerGroupIds: string[], date: Date): number | null {
  const active = rates.filter(
    (rate) => (!rate.startsAt || rate.startsAt <= date) && (!rate.endsAt || rate.endsAt >= date),
  )
  const pick = (candidates: TaxRateCandidate[]): number | null => {
    if (!candidates.length) return null
    const [best] = [...candidates].sort(compareTaxRates)
    return parseAmount(best.rate)
  }
  for (const groupId of customerGroupIds) {
    const groupRate = pick(active.filter((rate) => rate.customerGroupId === groupId))
    if (groupRate !== null) return groupRate
  }
  return pick(active.filter((rate) => !rate.customerGroupId))
}

function resolveRowPriceBasis(row: PriceRow | null): 'net' | 'gross' | null {
  if (!row) return null
  const hasNet = parseExactAmount(row.unitPriceNet) !== null
  const hasGross = parseExactAmount(row.unitPriceGross) !== null
  if (!hasNet && !hasGross) return null
  if (hasNet && !hasGross) return 'net'
  if (hasGross && !hasNet) return 'gross'
  const priceKind = row.priceKind
  if (priceKind && typeof priceKind !== 'string') {
    if (priceKind.displayMode === 'excluding-tax') return 'net'
    if (priceKind.displayMode === 'including-tax') return 'gross'
  }
  return null
}

function createFallbackTaxRateLoader(
  em: EntityManager,
  scope: BuyerPricingScope,
  context: BuyerPricingContext,
): () => Promise<number | null> {
  let pending: Promise<number | null> | null = null
  return () => {
    if (!pending) {
      pending = (async () => {
        if (!em.getMetadata().has(SalesTaxRate)) return null
        const groupIds = context.customerGroupIds
        const where: FilterQuery<SalesTaxRate> = {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          deletedAt: null,
          productCategoryId: null,
          $and: [
            context.channelId
              ? { $or: [{ channelId: null }, { channelId: context.channelId }] }
              : { channelId: null },
            groupIds.length
              ? { $or: [{ customerGroupId: null }, { customerGroupId: { $in: groupIds } }] }
              : { customerGroupId: null },
          ],
        }
        const rates = await findWithDecryption(em, SalesTaxRate, where, undefined, scope)
        return selectBuyerTaxRate(rates, groupIds, context.date)
      })()
    }
    return pending
  }
}

type ResolvedSides = {
  unpriceable: boolean
  net: number | null
  gross: number | null
  netExact: string | null
  grossExact: string | null
  taxRatePercent: number | null
}

function toSides(
  netExact: string | null,
  grossExact: string | null,
  taxRatePercent: number | null,
  unpriceable = false,
): ResolvedSides {
  return {
    unpriceable,
    net: netExact === null ? null : decimalToNumber(netExact),
    gross: grossExact === null ? null : decimalToNumber(grossExact),
    netExact,
    grossExact,
    taxRatePercent,
  }
}

async function resolveBothSides(
  source: AmountSource,
  fallbackRate: () => Promise<number | null>,
  decimalPlaces: number,
): Promise<ResolvedSides> {
  const net0 = parseExactAmount(source.net)
  const gross0 = parseExactAmount(source.gross)
  const rowRate = parseExactAmount(source.rowTaxRate)
  if (rowRate !== null && compareDecimals(rowRate, 0) < 0) return toSides(null, null, null, true)
  const rowRatePercent = rowRate === null ? null : decimalToNumber(rowRate)
  if (net0 !== null && gross0 !== null) return toSides(net0, gross0, rowRatePercent)
  if (net0 === null && gross0 === null) return toSides(null, null, rowRatePercent)
  const fallback = rowRate === null ? await fallbackRate() : null
  const rate = rowRate ?? (fallback === null ? null : parseExactAmount(fallback))
  if (rate === null) return toSides(net0, gross0, null)
  if (compareDecimals(rate, 0) < 0) return toSides(null, null, null, true)
  const ratePercent = decimalToNumber(rate)
  try {
    if (net0 !== null) return toSides(net0, deriveSide(net0, rate, 'gross', decimalPlaces), ratePercent)
    return toSides(deriveSide(gross0 as string, rate, 'net', decimalPlaces), gross0, ratePercent)
  } catch (error) {
    if (!(error instanceof Error) || error.message !== '[internal] Decimal result out of range') throw error
    getTelemetryRuntime()?.reportError(error, {
      module: 'catalog',
      code: 'catalog.buyer_price_out_of_range',
    })
    return toSides(null, null, null, true)
  }
}

function sameExactAmount(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right
  return decimalsEqual(left, right)
}

function collectTierQuantities(rows: PriceRow[]): number[] {
  const quantities = new Set<number>([1])
  for (const row of rows) {
    const minQuantity = row.minQuantity ?? 1
    if (Number.isInteger(minQuantity) && minQuantity > 1) quantities.add(minQuantity)
  }
  return Array.from(quantities).sort((left, right) => left - right)
}

async function buildLineTiers(
  quantities: number[],
  rows: Array<PriceRow | null>,
  fallbackRate: () => Promise<number | null>,
  decimalPlaces: number,
): Promise<LinePriceTier[]> {
  const collapsed: Array<{
    minQuantity: number
    amountNet: number | null
    amountGross: number | null
    amountNetExact: string | null
    amountGrossExact: string | null
  }> = []
  for (let index = 0; index < quantities.length; index += 1) {
    const row = rows[index]
    if (!row) continue
    const sides = await resolveBothSides(rowAmountSource(row), fallbackRate, decimalPlaces)
    if (sides.unpriceable) return []
    if (sides.netExact === null && sides.grossExact === null) continue
    const previous = collapsed[collapsed.length - 1]
    if (
      previous &&
      sameExactAmount(previous.amountNetExact, sides.netExact) &&
      sameExactAmount(previous.amountGrossExact, sides.grossExact)
    ) continue
    collapsed.push({
      minQuantity: quantities[index],
      amountNet: sides.net,
      amountGross: sides.gross,
      amountNetExact: sides.netExact,
      amountGrossExact: sides.grossExact,
    })
  }
  if (collapsed.length < 2) return []
  return collapsed.map((tier, index) => {
    const next = collapsed[index + 1]
    return {
      minQuantity: tier.minQuantity,
      maxQuantity: next ? next.minQuantity - 1 : null,
      amountNet: tier.amountNet,
      amountGross: tier.amountGross,
      amountNetExact: tier.amountNetExact,
      amountGrossExact: tier.amountGrossExact,
    }
  })
}

function selectCurrentAndNextTier(
  tiers: LinePriceTier[],
  quantity: number,
): { currentTier: LinePriceTier | null; nextTier: LinePriceTier | null } {
  if (!tiers.length) return { currentTier: null, nextTier: null }
  let currentIndex = -1
  for (let index = 0; index < tiers.length; index += 1) {
    if (tiers[index].minQuantity <= quantity) currentIndex = index
    else break
  }
  const currentTier = currentIndex >= 0 ? tiers[currentIndex] : null
  const nextTier = currentIndex + 1 < tiers.length ? tiers[currentIndex + 1] : null
  return { currentTier, nextTier }
}

export class DefaultCatalogBuyerPricingService implements CatalogBuyerPricingService {
  constructor(private readonly pricingService: CatalogPricingService) {}

  async resolveLinePrice(
    em: EntityManager,
    rows: PriceRow[],
    context: BuyerPricingContext,
    scope: BuyerPricingScope,
  ): Promise<ResolvedLinePrice> {
    const fallbackRate = createFallbackTaxRateLoader(em, scope, context)
    const decimalPlaces = resolveAmountDecimalPlaces(
      context.currencyDecimalPlaces ?? resolveIsoCurrencyDecimalPlaces(context.currencyCode),
    )
    const selected = await this.pricingService.resolvePrice(rows, context)
    const sides = selected
      ? await resolveBothSides(rowAmountSource(selected), fallbackRate, decimalPlaces)
      : toSides(null, null, null)
    const priceRow = sides.unpriceable ? null : selected
    const priceIsPromotional = isPromotionPriceKind(priceRow)

    let tiers: LinePriceTier[] = []
    if (!sides.unpriceable) {
      const quantities = collectTierQuantities(rows)
      const tierRows = await this.pricingService.resolvePriceMany(
        quantities.map((quantity) => ({ rows, context: { ...context, quantity } })),
      )
      tiers = await buildLineTiers(quantities, tierRows, fallbackRate, decimalPlaces)
    }
    const { currentTier, nextTier } = selectCurrentAndNextTier(tiers, context.quantity)

    return {
      priceRow,
      amountNet: sides.net,
      amountGross: sides.gross,
      amountNetExact: sides.netExact,
      amountGrossExact: sides.grossExact,
      taxRatePercent: sides.taxRatePercent,
      priceBasis: resolveRowPriceBasis(priceRow),
      priceIsPromotional,
      currentTier,
      nextTier,
      tiers,
    }
  }
}
