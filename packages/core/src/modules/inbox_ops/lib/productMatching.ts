import { raw, type EntityClass } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { z } from 'zod'

export interface CatalogCandidate {
  id: string
  name: string
  sku?: string
  variantId?: string
  price?: string
}

type Scope = { tenantId: string; organizationId: string }
type Product = Scope & { id: string; title: string; sku?: string | null; deletedAt?: Date | null }
type Variant = Scope & { id: string; product: Product; sku?: string | null; deletedAt?: Date | null }
type Item = Record<string, unknown>

export function normalized(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

// The model only sees a sample. Resolve exact identifiers across the entire
// scoped catalog, including variant SKUs, in at most two queries per batch.
export async function findCatalogCandidates(
  em: EntityManager, { tenantId, organizationId }: Scope, items: Item[], ctx: SoftResolver,
): Promise<CatalogCandidate[]> {
  if (!items.length) return []
  const productClass = tryResolve<EntityClass<Product>>(ctx, 'CatalogProduct')
  if (!productClass) return []
  const variantClass = tryResolve<EntityClass<Variant>>(ctx, 'CatalogProductVariant')
  const scope = { tenantId, organizationId }
  const uuid = z.string().uuid()
  const values = (field: string) => [...new Set(items.map((item) => normalized(item[field])).filter(Boolean))]
  const ids = values('productId').filter((id) => uuid.safeParse(id).success)
  const variantIds = values('variantId').filter((id) => uuid.safeParse(id).success)
  const names = values('productName')
  const skus = [...new Set([...values('sku'), ...names])]
  const skuFilter = () => ({ [raw((alias) => `lower(btrim(${alias}."sku"))`)]: { $in: skus } })
  const products = await findWithDecryption<Product>(em, productClass, {
    ...scope, deletedAt: null,
    $or: [{ id: { $in: ids } }, skuFilter(), { [raw((alias) => `lower(btrim(${alias}."title"))`)]: { $in: names } }],
  }, undefined, scope)
  const candidates: CatalogCandidate[] = products.map(({ id, title, sku }) => ({ id, name: title, sku: sku ?? undefined }))
  if (variantClass && (variantIds.length || skus.length)) {
    const variants = await findWithDecryption<Variant>(em, variantClass, {
      ...scope, deletedAt: null, product: { ...scope, deletedAt: null },
      $or: [{ id: { $in: variantIds } }, skuFilter()],
    }, { populate: ['product'] }, scope)
    for (const variant of variants) {
      candidates.push({
        id: variant.product.id, name: variant.product.title, sku: variant.sku ?? undefined, variantId: variant.id,
      })
    }
  }
  return candidates
}

export function resolveProduct(item: Item, candidates: CatalogCandidate[]): { match?: CatalogCandidate; conflicts?: string[] } {
  const name = normalized(item.productName)
  const sku = normalized(item.sku)
  const id = normalized(item.productId)
  const variant = normalized(item.variantId)
  const byName = candidates.filter((p) => !p.variantId && name && normalized(p.name) === name)
  const bySku = candidates.filter((p) => (sku || name) && normalized(p.sku) === (sku || name))
  const byId = candidates.filter((p) => variant ? p.variantId === variant : id && !p.variantId && p.id === id)
  const exact = variant ? byId : sku ? bySku : id ? byId : bySku.length ? bySku : byName
  // A product and its default variant may carry the same SKU.
  const variants = exact.filter((p) => p.variantId)
  const match = exact.length === 1 ? exact[0]
    : variants.length === 1 && exact.every((p) => p.id === variants[0].id) ? variants[0] : undefined
  if (match && (!id || id === match.id) && (!sku || sku === normalized(match.sku))
    && (!byName.length || byName.some((p) => p.id === match.id))) {
    return { match }
  }

  const related = new Set([...byId, ...bySku, ...byName])
  if (!related.size && name) {
    for (const candidate of candidates) {
      const title = normalized(candidate.name)
      if (title && (title.includes(name) || name.includes(title))) related.add(candidate)
    }
  }
  if (!variant && !related.size) return {}
  return { conflicts: [...related].slice(0, 5).map((p) => [p.name, p.sku, p.variantId ?? p.id].filter(Boolean).join(' · ')) }
}
