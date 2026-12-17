import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CatalogOffer, CatalogProduct, CatalogProductPrice, CatalogProductUnitConversion, CatalogProductVariant } from '../data/entities'

type Scope = { tenantId: string; organizationId: string }

export type CatalogUnitConversion = {
  id: string
  unitCode: string
  toBaseFactor: string
}

function productReference(product: CatalogProduct) {
  return {
    id: product.id,
    title: product.title,
    sku: product.sku ?? null,
    handle: product.handle ?? null,
    defaultMediaUrl: product.defaultMediaUrl ?? null,
    thumbnailUrl: 'thumbnailUrl' in product && typeof product.thumbnailUrl === 'string' ? product.thumbnailUrl : null,
    metadata: product.metadata ?? null,
  }
}

export type CatalogExampleProduct = ReturnType<typeof productReference>

async function loadExampleReferences(em: EntityManager, scope: Scope) {
  const [products, variants, prices] = await Promise.all([
    em.find(CatalogProduct, { ...scope, deletedAt: null }),
    em.find(CatalogProductVariant, { ...scope, deletedAt: null }, { populate: ['product'] }),
    em.find(CatalogProductPrice, scope),
  ])
  return {
    products: products.map(productReference),
    variants: variants.map((variant) => ({
      id: variant.id,
      sku: variant.sku ?? null,
      name: variant.name ?? null,
      optionValues: variant.optionValues ?? null,
      metadata: variant.metadata ?? null,
      product: variant.product && productReference(variant.product),
    })),
    prices: prices.map((price) => ({
      variantId: typeof price.variant === 'string'
        ? price.variant
        : price.variant?.id ?? ('variant_id' in price && typeof price.variant_id === 'string' ? price.variant_id : null),
      unitPriceGross: price.unitPriceGross,
      unitPriceNet: price.unitPriceNet,
      currencyCode: price.currencyCode,
      kind: price.kind,
      priceKindCode: price.priceKind?.code,
    })),
  }
}

export type CatalogExampleVariant = Awaited<ReturnType<typeof loadExampleReferences>>['variants'][number]

export const catalogReferenceReader = {
  async loadProductUnits(em: EntityManager, scope: Scope, productId: string) {
    const product = await findOneWithDecryption(em, CatalogProduct, { ...scope, id: productId, deletedAt: null })
    if (!product) return null

    const conversions = await findWithDecryption(em, CatalogProductUnitConversion, {
      ...scope,
      product: product.id,
      deletedAt: null,
      isActive: true,
    })
    return {
      id: product.id,
      defaultUnit: product.defaultUnit,
      defaultSalesUnit: product.defaultSalesUnit,
      unitPriceEnabled: product.unitPriceEnabled,
      unitPriceReferenceUnit: product.unitPriceReferenceUnit,
      unitPriceBaseQuantity: product.unitPriceBaseQuantity,
      conversions: conversions.map(({ id, unitCode, toBaseFactor }): CatalogUnitConversion => ({ id, unitCode, toBaseFactor })),
    }
  },

  async countOffersByChannel(
    em: EntityManager,
    scope: { tenantId: string; organizationIds: string[] | null },
    channelIds: string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    if (!channelIds.length || scope.organizationIds?.length === 0) return counts
    const offers = await em.find(CatalogOffer, {
      tenantId: scope.tenantId,
      ...(scope.organizationIds ? { organizationId: { $in: scope.organizationIds } } : {}),
      channelId: { $in: channelIds },
      deletedAt: null,
    }, { fields: ['id', 'channelId'] })
    for (const { channelId } of offers) {
      if (channelId) counts.set(channelId, (counts.get(channelId) ?? 0) + 1)
    }
    return counts
  },

  loadExampleReferences,
}

export type CatalogReferenceReader = typeof catalogReferenceReader
