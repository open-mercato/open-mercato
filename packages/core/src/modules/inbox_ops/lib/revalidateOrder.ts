import type { EntityClass } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboxDiscrepancy, type InboxProposalAction } from '../data/entities'
import type { ExtractionOutput } from '../data/validators'
import { matchContacts, type CustomerEntityLike } from './contactMatcher'
import { enrichOrderPayload, type SalesChannelLike, type CustomerAddressLike } from './payloadEnrichment'
import { validatePrices, type PriceValidatorDeps } from './priceValidator'
import { findCatalogCandidates, normalized } from './productMatching'
import { orderLines, productProposals } from './productProposals'

type Scope = { tenantId: string; organizationId: string }
type Order = Pick<InboxProposalAction, 'id' | 'proposalId' | 'actionType' | 'payload'>
type Issues = ExtractionOutput['discrepancies']

export function enrichmentIssues(warnings: string[], actionIndex: number): Issues {
  return warnings.map((warning) => {
    const currency = warning === 'no_currency_resolved'
    const key = currency ? 'no_currency' : warning === 'customer_conflict' ? warning : 'no_channel'
    return {
      actionIndex,
      type: currency ? 'currency_mismatch' : 'other',
      severity: currency ? 'warning' : 'error',
      description: `inbox_ops.discrepancy.desc.${key}`,
    }
  })
}

type SalesOrder = Scope & { id: string; orderNumber: string; customerReference?: string | null; deletedAt?: Date | null }

export async function detectDuplicateOrders(
  em: EntityManager, orders: Parameters<typeof validatePrices>[1], scope: Scope, salesOrderClass?: EntityClass<SalesOrder>,
) {
  const issues: Issues = []
  if (!salesOrderClass) return issues
  const references = orders.flatMap(({ payload, index, actionType }) => {
    const ref = typeof payload.customerReference === 'string' ? payload.customerReference.trim() : ''
    return actionType === 'create_order' && ref ? [{ index, customerReference: ref }] : []
  })
  if (!references.length) return issues
  const rows = await findWithDecryption(em, salesOrderClass, {
    ...scope, customerReference: { $in: [...new Set(references.map((r) => r.customerReference))] }, deletedAt: null,
  }, undefined, scope)
  const byReference = new Map(rows.map((order) => [order.customerReference, order]))
  for (const { index, customerReference } of references) {
    const existing = byReference.get(customerReference)
    if (existing) issues.push({
      type: 'duplicate_order', severity: 'error', actionIndex: index,
      description: 'inbox_ops.discrepancy.desc.duplicate_order_reference',
      expectedValue: existing.orderNumber || existing.id, foundValue: customerReference,
    })
  }
  return issues
}

// Called inside the editor's transaction or after an approved dependency
// has been linked. Dependency changes must not clear unrelated review errors.
export async function revalidateOrder(
  em: EntityManager, action: Order, { tenantId, organizationId }: Scope, ctx: SoftResolver,
  { edited = false } = {},
) {
  const scope = { tenantId, organizationId }
  const issues: Issues = []
  let payload = action.payload
  if (edited) {
    const customerEntityClass = tryResolve<EntityClass<CustomerEntityLike>>(ctx, 'CustomerEntity')
    const email = normalized(payload.customerEmail)
    const contactMatches = email && customerEntityClass ? await matchContacts(em, [{
      name: String(payload.customerName ?? ''), email, role: 'buyer',
    }], scope, { customerEntityClass }) : []
    const catalogProducts = await findCatalogCandidates(em, scope, orderLines(payload), ctx)
    const enriched = await enrichOrderPayload({
      ...payload, lineItems: orderLines(payload).map((line) => ({ ...line })),
    }, {
      em, scope, contactMatches, catalogProducts, senderEmail: '',
      salesChannelClass: tryResolve<EntityClass<SalesChannelLike>>(ctx, 'SalesChannel'),
      customerAddressClass: tryResolve<EntityClass<CustomerAddressLike>>(ctx, 'CustomerAddress'),
    })
    payload = enriched.payload
    issues.push(...enrichmentIssues(enriched.warnings, 0))
    issues.push(...productProposals([], [{ payload, index: 0, conflicts: enriched.conflicts }], catalogProducts).discrepancies)
  }

  const orders = [{ actionType: action.actionType, index: 0, payload }]
  const salesOrderClass = edited ? tryResolve<EntityClass<SalesOrder>>(ctx, 'SalesOrder') : undefined
  if (salesOrderClass) issues.push(...await detectDuplicateOrders(em, orders, scope, salesOrderClass))
  if (edited) action.payload = payload
  await revalidateDependencies(em, [action], scope, ctx, { edited, issues, checkDuplicates: Boolean(salesOrderClass) })
}

// The caller holds the proposal lock. Read prices and prior discrepancies once
// for all affected orders, then let the transaction flush the changes together.
export async function revalidateDependencies(
  em: EntityManager, actions: Order[], scope: Scope, ctx: SoftResolver,
  { edited = false, issues = [], checkDuplicates = false }: { edited?: boolean; issues?: Issues; checkDuplicates?: boolean } = {},
) {
  if (!actions.length) return
  const orders = actions.map(({ actionType, payload }, index) => ({ actionType, payload, index }))
  const owner = { ...scope, proposalId: actions[0].proposalId }
  const catalogProductPriceClass = tryResolve<PriceValidatorDeps['catalogProductPriceClass']>(ctx, 'CatalogProductPrice')
  const catalogPricingService = tryResolve<PriceValidatorDeps['catalogPricingService']>(ctx, 'catalogPricingService')
  issues.push(...await validatePrices(em, orders, scope,
    catalogProductPriceClass && catalogPricingService ? { catalogProductPriceClass, catalogPricingService } : undefined,
  ))

  const previous = await findWithDecryption(em, InboxDiscrepancy, {
    ...owner, actionId: actions.length === 1 ? actions[0].id : { $in: actions.map((action) => action.id) },
    resolved: false, deletedAt: null,
  }, undefined, scope)
  for (const issue of previous) {
    const pricing = issue.type === 'price_mismatch' || issue.type === 'currency_mismatch'
      || issue.description === 'inbox_ops.discrepancy.desc.price_unavailable'
    const identity = issue.type === 'product_not_found'
      || (checkDuplicates && issue.type === 'duplicate_order')
      || ['customer_conflict', 'product_conflict', 'no_channel'].some((key) => issue.description === `inbox_ops.discrepancy.desc.${key}`)
    if (pricing || (edited && identity)) issue.resolved = true
  }
  for (const { actionIndex, type, severity, description, expectedValue, foundValue } of issues) {
    const actionId = actions[actionIndex ?? 0].id
    em.persist(em.create(InboxDiscrepancy, { ...owner, actionId, type, severity, description, expectedValue, foundValue }))
  }
}
