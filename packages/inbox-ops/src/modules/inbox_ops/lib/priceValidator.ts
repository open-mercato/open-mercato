import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { EntityClass } from '@mikro-orm/core'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { InboxDiscrepancyType } from '../data/entities'

export interface PriceDiscrepancy {
  type: InboxDiscrepancyType
  severity: 'warning' | 'error'
  description: string
  expectedValue?: string
  foundValue?: string
  actionIndex: number
}

interface LineItem {
  productName: string
  productId?: string
  variantId?: string
  unitPrice?: string
  quantity: string
  currencyCode?: string
}

interface PriceValidatorScope {
  tenantId: string
  organizationId: string
  channelId?: string
  customerId?: string
}

interface CatalogProductPriceLike {
  product?: unknown
  variant?: unknown
  priceKind?: unknown
  offer?: unknown
  unitPriceNet?: string | null
  unitPriceGross?: string | null
  currencyCode?: string | null
  tenantId?: string
  organizationId?: string
  deletedAt?: Date | null
  createdAt?: Date
}

// Minimal structural view of catalog's `PricingContext`. The validator resolves
// prices through the catalog pricing engine so channel/customer/quantity/time/kind
// scoping is honored consistently with the rest of the platform.
export interface CatalogPricingContext {
  channelId?: string | null
  customerId?: string | null
  customerGroupId?: string | null
  quantity: number
  date: Date
}

// Minimal structural view of the `catalogPricingService` DI token. Using the engine
// (selectBestPrice + resolver pipeline) instead of a bespoke query is mandated by
// packages/core/src/modules/catalog/AGENTS.md and ensures tenant pricing overrides apply.
export interface CatalogPricingServiceLike {
  resolvePrice(
    rows: CatalogProductPriceLike[],
    context: CatalogPricingContext,
  ): Promise<CatalogProductPriceLike | null>
}

export interface PriceValidatorDeps {
  catalogProductPriceClass: EntityClass<CatalogProductPriceLike>
  catalogPricingService: CatalogPricingServiceLike
}

const DEFAULT_MISMATCH_THRESHOLD = 0.05 // 5%

function readUuid(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function parsePositiveQuantity(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? parseFloat(value) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1
}

export async function validatePrices(
  em: EntityManager,
  actions: { actionType: string; payload: Record<string, unknown>; index: number }[],
  scope: PriceValidatorScope,
  deps?: PriceValidatorDeps,
): Promise<PriceDiscrepancy[]> {
  const prices = await loadPriceRows(em, actions, scope, deps)

  const configured = Number(process.env.INBOX_OPS_PRICE_MISMATCH_THRESHOLD?.trim() || DEFAULT_MISMATCH_THRESHOLD)
  const threshold = Number.isFinite(configured) && configured >= 0 && configured <= 1 ? configured : DEFAULT_MISMATCH_THRESHOLD
  const discrepancies: PriceDiscrepancy[] = []
  const now = new Date()

  for (const action of actions) {
    if (action.actionType !== 'create_order' && action.actionType !== 'create_quote') {
      continue
    }

    const lineItems = (action.payload.lineItems as LineItem[]) || []

    const orderCurrency = typeof action.payload.currencyCode === 'string'
      ? action.payload.currencyCode.trim().toUpperCase()
      : null

    // Channel and customer scoping come from the proposal payload (or the caller's
    // scope as a fallback). When unknown, the engine correctly excludes channel/
    // customer-specific rows and falls back to the generally-applicable price.
    const channelId = readUuid(action.payload.channelId) ?? scope.channelId ?? null
    const customerId = readUuid(action.payload.customerEntityId) ?? scope.customerId ?? null

    for (const line of lineItems) {
      if (!line.productId || !line.unitPrice) continue

      const unavailable: PriceDiscrepancy = {
        type: 'other', severity: 'warning',
        description: 'inbox_ops.discrepancy.desc.price_unavailable',
        actionIndex: action.index, foundValue: line.productName,
      }
      try {
        const pricingContext: CatalogPricingContext = {
          channelId,
          customerId,
          customerGroupId: null,
          quantity: parsePositiveQuantity(line.quantity),
          date: now,
        }
        const rows = [
          ...(prices.get(`product:${line.productId}`) ?? []),
          ...(line.variantId ? prices.get(`variant:${line.variantId}`) ?? [] : []),
        ]
        const sameCurrency = rows.filter((row) => row.currencyCode?.toUpperCase() === orderCurrency)
        const candidates = sameCurrency.length ? sameCurrency : rows
        const catalogResult = candidates.length
          ? await deps?.catalogPricingService.resolvePrice(candidates, pricingContext) : null
        const price = catalogResult?.unitPriceNet ?? catalogResult?.unitPriceGross
        if (!catalogResult || !price) {
          discrepancies.push(unavailable)
          continue
        }

        if (orderCurrency && catalogResult.currencyCode && orderCurrency !== catalogResult.currencyCode.toUpperCase()) {
          discrepancies.push({
            type: 'currency_mismatch',
            severity: 'warning',
            description: `Currency mismatch for "${line.productName}": order uses ${orderCurrency} but catalog price is in ${catalogResult.currencyCode.toUpperCase()}`,
            expectedValue: catalogResult.currencyCode.toUpperCase(),
            foundValue: orderCurrency,
            actionIndex: action.index,
          })
          continue
        }

        const extractedPrice = parseFloat(line.unitPrice)
        const catPrice = parseFloat(price)

        if (!Number.isFinite(extractedPrice) || !Number.isFinite(catPrice)) {
          discrepancies.push(unavailable)
          continue
        }

        const priceDiff = catPrice === 0
          ? (extractedPrice === 0 ? 0 : 1)
          : Math.abs(extractedPrice - catPrice) / Math.abs(catPrice)

        if (priceDiff > threshold) {
          const percentDiff = (priceDiff * 100).toFixed(1)
          discrepancies.push({
            type: 'price_mismatch',
            severity: priceDiff > 0.2 ? 'error' : 'warning',
            description: `Price for "${line.productName}": email says ${line.unitPrice} but catalog price is ${price} (${percentDiff}% difference)`,
            expectedValue: price,
            foundValue: line.unitPrice,
            actionIndex: action.index,
          })
        }
      } catch (error) {
        reportTelemetryError(error, { module: 'inbox_ops', code: 'inbox_ops.price_lookup_failed' })
        discrepancies.push(unavailable)
      }
    }
  }

  return discrepancies
}

function relationId(relation: unknown): string | undefined {
  if (typeof relation === 'string') return relation
  if (relation && typeof relation === 'object' && 'id' in relation) return String(relation.id)
  return undefined
}

async function loadPriceRows(
  em: EntityManager, actions: Parameters<typeof validatePrices>[1], scope: PriceValidatorScope, deps?: PriceValidatorDeps,
) {
  const grouped = new Map<string, CatalogProductPriceLike[]>()
  if (!deps?.catalogProductPriceClass || !deps.catalogPricingService) return grouped
  const products = new Set<string>()
  const variants = new Set<string>()
  for (const action of actions) {
    if (action.actionType !== 'create_order' && action.actionType !== 'create_quote') continue
    for (const line of (action.payload.lineItems as LineItem[] ?? [])) {
      if (!line.productId || !line.unitPrice) continue
      products.add(line.productId)
      if (line.variantId) variants.add(line.variantId)
    }
  }
  if (!products.size) return grouped

  const lookupScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const product = { $in: [...products] }
  // Price rows have no soft-delete column. Never apply a sibling variant's
  // price, even when the row also carries the parent product ID.
  const rows = await findWithDecryption(em, deps.catalogProductPriceClass, {
    ...lookupScope,
    ...(variants.size ? { $or: [{ product }, { variant: { $in: [...variants] } }] } : { product }),
  }, { populate: ['priceKind', 'offer'] }, lookupScope).catch((error) => {
    reportTelemetryError(error, { module: 'inbox_ops', code: 'inbox_ops.price_rows_failed' })
    return []
  })
  for (const row of rows) {
    const variantId = relationId(row.variant)
    const key = variantId ? `variant:${variantId}` : `product:${relationId(row.product)}`
    const bucket = grouped.get(key) ?? []
    bucket.push(row)
    grouped.set(key, bucket)
  }
  return grouped
}
