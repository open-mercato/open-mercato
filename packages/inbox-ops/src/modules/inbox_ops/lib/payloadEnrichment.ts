import type { EntityManager } from '@mikro-orm/postgresql'
import type { EntityClass } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { normalized, resolveProduct, type CatalogCandidate } from './productMatching'
import type { ContactMatchResult } from './contactMatcher'

export interface SalesChannelLike {
  id: string
  name: string
  tenantId?: string
  organizationId?: string
  deletedAt?: Date | null
}

export interface CustomerAddressLike {
  id: string
  isPrimary: boolean
  addressLine1?: string
  addressLine2?: string | null
  city?: string | null
  postalCode?: string | null
  country?: string | null
  tenantId?: string
  organizationId?: string
  entity?: { id: string } | string
  createdAt?: Date
}

interface EnrichmentContext {
  em: EntityManager
  scope: { tenantId: string; organizationId: string }
  contactMatches: ContactMatchResult[]
  catalogProducts: CatalogCandidate[]
  senderEmail: string
  salesChannelClass?: EntityClass<SalesChannelLike>
  customerAddressClass?: EntityClass<CustomerAddressLike>
}

export interface EnrichmentResult {
  payload: Record<string, unknown>
  warnings: string[]
  conflicts: Map<number, string[]>
}

function memoizeLookup<T>(lookup: (key: string) => Promise<T>) {
  const reads = new Map<string, Promise<T>>()
  return (key: string) => {
    let result = reads.get(key)
    if (!result) {
      result = lookup(key)
      reads.set(key, result)
    }
    return result
  }
}

// Keep reads local to a single extraction and its tenant/organization scope.
export function createOrderEnricher(ctx: EnrichmentContext) {
  const { em, salesChannelClass, customerAddressClass, scope } = ctx
  const channel = memoizeLookup(async (id) => salesChannelClass && findOneWithDecryption(
    em, salesChannelClass, { ...scope, deletedAt: null, ...(id && { id }) },
    id ? undefined : { orderBy: { name: 'ASC' } }, scope,
  ))
  const address = memoizeLookup(async (entity) => customerAddressClass && findOneWithDecryption(
    em, customerAddressClass, { ...scope, entity },
    { orderBy: { isPrimary: 'DESC', createdAt: 'DESC' } }, scope,
  ))
  return (payload: Record<string, unknown>) => enrich(payload, ctx, channel, address)
}

export function enrichOrderPayload(payload: Record<string, unknown>, ctx: EnrichmentContext): Promise<EnrichmentResult> {
  return createOrderEnricher(ctx)(payload)
}

async function enrich(
  payload: Record<string, unknown>, ctx: EnrichmentContext,
  readChannel: (id: string) => Promise<SalesChannelLike | null | undefined>,
  readAddress: (id: string) => Promise<CustomerAddressLike | null | undefined>,
): Promise<EnrichmentResult> {
  const enriched = { ...payload }
  const warnings: string[] = []

  // 1. Resolve channelId if missing
  if (ctx.salesChannelClass) {
    try {
      const channel = await readChannel(String(enriched.channelId ?? ''))
      if (channel) {
        if (!enriched.channelId) enriched.channelId = channel.id
      } else {
        warnings.push('no_channel_resolved')
      }
    } catch {
      warnings.push('no_channel_resolved')
    }
  } else if (!enriched.channelId) {
    warnings.push('no_channel_resolved')
  }

  // Do not infer the buyer from the forwarding employee or text submitter.
  // A name match (even a perfect one) does not verify a CRM email address.
  const buyerEmail = normalized(enriched.customerEmail)
  const customerName = normalized(enriched.customerName)
  const suppliedId = enriched.customerEntityId
  const buyer = ctx.contactMatches.find(({ participant }) => buyerEmail
    ? normalized(participant.email) === buyerEmail
    : ctx.senderEmail && normalized(participant.email) === normalized(ctx.senderEmail)
      && customerName && normalized(participant.name) === customerName)
  const verified = buyer?.nameOnly || buyer?.ambiguous ? null : buyer?.match
  const conflictingName = buyerEmail && customerName && ctx.contactMatches.some(({ participant, match, nameOnly }) =>
    match && !nameOnly && match.contactId !== verified?.contactId && normalized(participant.email) !== buyerEmail
      && (normalized(participant.name) === customerName || normalized(match.contactName) === customerName),
  )
  delete enriched.customerEntityId
  delete enriched.resolvedCustomerName
  delete enriched.resolvedAddress
  // The prompt does not include address IDs. Only use IDs obtained from this
  // customer's scoped address book, never model-provided foreign keys.
  delete enriched.billingAddressId
  delete enriched.shippingAddressId
  if (buyer?.ambiguous || conflictingName || (suppliedId && suppliedId !== verified?.contactId)) {
    warnings.push('customer_conflict')
  } else if (verified) {
    enriched.customerEntityId = verified.contactId
    enriched.customerEmail = buyer?.participant.email
    enriched.resolvedCustomerName = verified.contactName
  }

  // 3. Resolve billing/shipping address from CRM when not in email
  const customerEntityId = typeof enriched.customerEntityId === 'string' ? enriched.customerEntityId : null
  if (customerEntityId && !enriched.billingAddress && !enriched.shippingAddress && ctx.customerAddressClass) {
    try {
      const primaryAddress = await readAddress(customerEntityId)
      if (primaryAddress) {
        enriched.billingAddressId = primaryAddress.id
        enriched.shippingAddressId = primaryAddress.id
        const { addressLine1, addressLine2, city, postalCode, country } = primaryAddress
        enriched.resolvedAddress = { addressLine1, addressLine2, city, postalCode, country }
      }
    } catch {
      // Customer address module not available — skip
    }
  }

  // 4. Resolve products in line items
  const lineItems = Array.isArray(enriched.lineItems)
    ? (enriched.lineItems as Record<string, unknown>[])
    : []

  const conflicts = new Map<number, string[]>()
  for (const [index, item] of lineItems.entries()) {
    const result = resolveProduct(item, ctx.catalogProducts)
    delete item.productId
    delete item.variantId
    delete item.resolvedProductName
    if (result.conflicts) conflicts.set(index, result.conflicts)
    if (result.match) {
      const match = result.match
      item.productId = match.id
      item.resolvedProductName = match.name
      if (match.variantId) item.variantId = match.variantId
      if (match.sku && !item.sku) item.sku = match.sku
      if (match.price && !item.unitPrice) item.catalogPrice = match.price
    }
  }

  // 5. Coerce numeric fields to strings
  for (const item of lineItems) {
    if (typeof item.quantity === 'number') {
      item.quantity = String(item.quantity)
    }
    if (typeof item.unitPrice === 'number') {
      item.unitPrice = String(item.unitPrice)
    }
  }

  // 6. Warn if currencyCode is still missing after all enrichment
  if (!enriched.currencyCode) {
    warnings.push('no_currency_resolved')
  }

  return { payload: enriched, warnings, conflicts }
}
