import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'

/**
 * Duck types of the `cartService` reads this module consumes (spec §6.0). Every member is
 * optional, as on cart's own `CartService`; a caller that needs a missing member fails closed.
 * No type or value is imported from `cart`.
 */
export type AssistedSellingCartSummary = {
  id: string
  tenantId: string
  organizationId: string
  storeId: string | null
  channel?: string | null
  kind: string
  status: string
  customerId: string | null
  customerUserId: string | null
}

export type AssistedSellingProposalCartLine = {
  productId: string
  variantId: string | null
  quantity: string
  configuration: Record<string, unknown> | null
}

export type AssistedSellingResolvedBasket = {
  id: string
  tenantId: string
  organizationId: string
  storeId: string | null
  status: string
  customerId: string | null
  customerUserId: string | null
}

export type AssistedSellingProposalCartPricedLine = {
  id: string
  productId: string
  variantId: string | null
  sku: string | null
  name: string
  quantity: string
  unitPriceNet: string | null
  unitPriceGross: string | null
  taxRate: string | null
  priceKindId: string | null
  priceRowId: string | null
  lineTotals: Record<string, unknown>
}

export type AssistedSellingProposalCartPricedDetail = {
  currencyCode: string
  status: string
  expiresAt: Date
  lines: AssistedSellingProposalCartPricedLine[]
} | null

export type AssistedSellingAttributionLine = {
  id: string
  addedByActorType: string
  addedByActorId: string | null
  netAmount: string
  grossAmount: string
  proposalCartId: string | null
  proposalContributions?: Array<{ proposalCartId: string; quantity: string }>
  quantity?: string
}

export type AssistedSellingAttributionCartDetail = {
  currencyCode: string
  lines: AssistedSellingAttributionLine[]
} | null

export type AssistedSellingCartServiceLike = {
  getForOrganizations?(input: {
    tenantId: string
    organizationIds: string[] | null
    cartId: string
  }): Promise<AssistedSellingCartSummary | null>
  getProposalCartLines?(input: {
    tenantId: string
    organizationId: string
    proposalCartId: string
  }): Promise<AssistedSellingProposalCartLine[]>
  resolveBasketByToken?(input: {
    token: string
    tenantId: string
    organizationId: string
    storeId: string | null
  }): Promise<AssistedSellingResolvedBasket | null>
  getProposalCartPricedLines?(input: {
    tenantId: string
    organizationId: string
    proposalCartId: string
  }): Promise<AssistedSellingProposalCartPricedDetail>
  getAttributionLines?(input: {
    tenantId: string
    organizationId: string
    cartId: string
  }): Promise<AssistedSellingAttributionCartDetail>
}

export function resolveCartService(container: SoftResolver): AssistedSellingCartServiceLike | null {
  return tryResolve<AssistedSellingCartServiceLike>(container, 'cartService') ?? null
}
