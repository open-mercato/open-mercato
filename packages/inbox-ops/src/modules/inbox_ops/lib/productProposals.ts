import type { ExtractionOutput } from '../data/validators'
import { REQUIRED_FEATURES_MAP } from './constants'
import { normalized, resolveProduct, type CatalogCandidate } from './productMatching'
import { safeParsePayloadJson } from './validation'

type Action = ExtractionOutput['proposedActions'][number]
type Item = Record<string, unknown>

export function orderLines(payload: Item): Item[] {
  return Array.isArray(payload.lineItems) ? payload.lineItems : []
}

export function productProposals(
  sources: Action[],
  orders: { index: number; payload: Item; conflicts: Map<number, string[]> }[],
  catalog: CatalogCandidate[],
) {
  const discrepancies: ExtractionOutput['discrepancies'] = []
  const products = new Map<string, Action>()
  const aliases = new Map<Action, Action>()
  const skus = new Map<string, Map<string, string>>()
  const modelItems = sources.flatMap((action, index) => action.actionType === 'create_product'
    ? [{ action, index, payload: safeParsePayloadJson(action.payloadJson) }] : [])
  const lines = orders.flatMap((order) => orderLines(order.payload))
  for (const item of [...lines, ...modelItems.map(({ payload }) => payload)]) {
    const name = normalized(item.productName ?? item.title)
    if (!name || typeof item.sku !== 'string' || !item.sku.trim()) continue
    const values = skus.get(name) ?? new Map<string, string>()
    values.set(normalized(item.sku), item.sku)
    skus.set(name, values)
  }

  function identity(title: string, value: unknown) {
    const name = normalized(title)
    const variants = skus.get(name)
    if (!normalized(value) && variants && variants.size > 1) return null
    const sku = typeof value === 'string' && value.trim() ? value : variants?.values().next().value
    return { key: sku ? `sku:${normalized(sku)}` : `name:${name}`, sku }
  }

  // Keep the richer model action, move it ahead of all dependent orders, and
  // remember every source that was merged into it for discrepancy ownership.
  for (const { action, index, payload } of modelItems) {
    const title = typeof payload.title === 'string' ? payload.title : ''
    const ref = identity(title, payload.sku)
    if (!ref) continue
    const existing = resolveProduct({ productName: title, sku: ref.sku }, catalog)
    if (existing.match) continue
    if (existing.conflicts) {
      discrepancies.push({
        actionIndex: index, type: 'other', severity: 'error',
        description: 'inbox_ops.discrepancy.desc.product_conflict',
        foundValue: title, expectedValue: existing.conflicts.join(', '),
      })
    }
    const canonical = products.get(ref.key)
    if (canonical) aliases.set(action, canonical)
    else {
      action.payloadJson = JSON.stringify({ ...payload, sku: ref.sku })
      products.set(ref.key, action)
    }
  }

  for (const { index, payload, conflicts } of orders) {
    for (const [lineIndex, item] of orderLines(payload).entries()) {
      if (item.productId || item.kind === 'service') continue
      const title = typeof item.productName === 'string' ? item.productName : ''
      const ref = identity(title, item.sku)
      const candidates = conflicts.get(lineIndex)
      if (!ref || candidates) {
        discrepancies.push({
          actionIndex: index, type: 'other', severity: 'error',
          description: 'inbox_ops.discrepancy.desc.product_conflict',
          foundValue: [title, item.sku].filter(Boolean).join(' · '),
          expectedValue: candidates?.join(', '),
        })
        continue
      }
      discrepancies.push({
        actionIndex: index, type: 'product_not_found', severity: 'error',
        description: 'inbox_ops.discrepancy.desc.product_not_matched',
        foundValue: title, expectedValue: ref.sku,
      })
      if (!normalized(title) || normalized(title) === 'unknown' || products.has(ref.key)) continue
      products.set(ref.key, {
        actionType: 'create_product', description: 'inbox_ops.action.desc.create_product',
        confidence: 0.9, requiredFeature: REQUIRED_FEATURES_MAP.create_product,
        payloadJson: JSON.stringify({
          title, sku: ref.sku, unitPrice: item.unitPrice, currencyCode: payload.currencyCode, kind: 'product',
        }),
      })
    }
  }
  return { products: [...products.values()], aliases, discrepancies }
}
