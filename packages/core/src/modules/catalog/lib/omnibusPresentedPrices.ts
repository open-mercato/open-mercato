import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CatalogProductPrice, CatalogProductVariant } from '../data/entities'
import { isPromotionPriceKind, resolveOmnibusPresentedEntries } from './omnibusPresentedEntry'
import { resolvePriceChannelId, resolvePriceKindId, resolvePriceVariantId } from './pricing'

export async function readOmnibusPresentedPrices(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  priceIds: string[],
  variantIds: string[],
) {
  const [prices, variants] = await Promise.all([
    findWithDecryption(em, CatalogProductPrice, { ...scope, id: { $in: priceIds } }, { populate: ['priceKind', 'offer'] }, scope),
    variantIds.length
      ? findWithDecryption(em, CatalogProductVariant, { ...scope, id: { $in: variantIds }, deletedAt: null }, { fields: ['id', 'product'] }, scope)
      : [],
  ])
  const productIdsByVariant = new Map(variants.map((variant) => [variant.id, variant.product.id]))
  const entries = await resolveOmnibusPresentedEntries(em, prices)
  const presentedPrices = new Map(prices.map((price) => [price.id, {
    productId: price.product?.id ?? (price.variant && productIdsByVariant.get(price.variant.id)) ?? price.offer?.product?.id ?? null,
    variantId: resolvePriceVariantId(price),
    channelId: resolvePriceChannelId(price),
    currencyCode: price.currencyCode,
    priceKindId: resolvePriceKindId(price),
    priceKindIsPromotion: isPromotionPriceKind(price),
    presentedEntry: entries.get(price.id) ?? null,
    customerId: price.customerId,
    customerGroupId: price.customerGroupId,
    userId: price.userId,
    userGroupId: price.userGroupId,
  }]))
  return { presentedPrices, productIdsByVariant }
}
