import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { parseDecimal } from '@open-mercato/shared/lib/decimal'
import { CatalogProductPrice } from '@open-mercato/core/modules/catalog/data/entities'
import { buildPriceRowFilter, filterRowsForVariant, type PriceRow } from '@open-mercato/core/modules/catalog/lib/pricing'
import type {
  BuyerPricingContext,
  CatalogBuyerPricingService,
} from '@open-mercato/core/modules/catalog/services/catalogBuyerPricingService'
import type { CustomerReferenceReader } from '@open-mercato/core/modules/customers/services/customerReferenceReader'
import type { BuyerPriceQuery } from '../data/validators'

type Scope = { tenantId: string; organizationId: string }
type BuyerLookup = { customerId: string; customerIds: string[]; tenantId: string; at: Date }
type CustomerGroupsReader = {
  resolveGroups(input: BuyerLookup): Promise<{ groupIds: string[] }>
  resolveTerms(input: BuyerLookup & { groupIds: string[]; organizationId?: string }): Promise<{ priceKindId: string | null }>
}

export type BuyerPrice = { priceId: string; priceMode: 'net' | 'gross' }

function resolvePriceMode(row: PriceRow): BuyerPrice['priceMode'] | null {
  const hasNet = parseDecimal(row.unitPriceNet)?.gt(0) ?? false
  const hasGross = parseDecimal(row.unitPriceGross)?.gt(0) ?? false
  if (!hasNet && !hasGross) return null
  const displayMode = row.priceKind && typeof row.priceKind !== 'string' ? row.priceKind.displayMode : null
  if (displayMode === 'excluding-tax') return hasNet ? 'net' : 'gross'
  return hasGross ? 'gross' : 'net'
}

/**
 * The catalog price row a sales document's customer buys at, or `null` when none applies.
 * Same buyer context and row selection as the cart; only the row's identity is returned, so
 * callers keep reading amounts from the catalog price itself.
 */
export async function resolveBuyerPrice(
  container: SoftResolver,
  em: EntityManager,
  scope: Scope,
  query: BuyerPriceQuery,
): Promise<BuyerPrice | null> {
  const pricing = tryResolve<CatalogBuyerPricingService>(container, 'catalogBuyerPricingService')
  if (!pricing) return null

  const customers = tryResolve<CustomerReferenceReader>(container, 'customerReferenceReader')
  const customerIds = (await customers?.resolveBuyerCustomerIds?.(em, scope, query.customerId)) ?? []
  if (!customerIds.length) return null

  const date = new Date()
  const buyer = { customerId: query.customerId, customerIds, tenantId: scope.tenantId, at: date }
  const customerGroups = tryResolve<CustomerGroupsReader>(container, 'customerGroupsService')
  const customerGroupIds = (await customerGroups?.resolveGroups(buyer))?.groupIds ?? []
  const terms = await customerGroups?.resolveTerms({
    ...buyer,
    groupIds: customerGroupIds,
    organizationId: scope.organizationId,
  })

  const context: BuyerPricingContext = {
    channelId: query.channelId ?? null,
    customerId: query.customerId,
    customerIds,
    customerGroupIds,
    currencyCode: query.currencyCode,
    priceKindId: terms?.priceKindId ?? null,
    quantity: query.quantity,
    date,
  }
  const variantId = query.variantId ?? null
  const target = variantId
    ? { $or: [{ product: query.productId }, { variant: variantId }] }
    : { product: query.productId }
  const rows = await findWithDecryption(
    em,
    CatalogProductPrice,
    { $and: [buildPriceRowFilter(context), target], ...scope } as never,
    { populate: ['priceKind', 'offer'] as never },
    scope,
  )
  const { priceRow } = await pricing.resolveLinePrice(
    em,
    filterRowsForVariant(rows as unknown as PriceRow[], variantId),
    context,
    scope,
  )
  const priceMode = priceRow ? resolvePriceMode(priceRow) : null
  return priceRow && priceMode ? { priceId: priceRow.id, priceMode } : null
}
