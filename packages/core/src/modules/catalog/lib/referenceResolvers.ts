import type { EntityManager } from '@mikro-orm/postgresql'
import type { AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import {
  createEntityReferenceResolver,
  type ReferenceResolverRbacService,
} from '@open-mercato/shared/lib/ai/entityReferenceResolver'
import { CatalogProduct, CatalogProductVariant } from '../data/entities'

export const CATALOG_PRODUCT_REFERENCE_RESOLVER_ID = 'catalog.product'
export const CATALOG_VARIANT_REFERENCE_RESOLVER_ID = 'catalog.variant'

export function createCatalogProductReferenceResolver(
  em: EntityManager,
  rbacService?: ReferenceResolverRbacService | null,
): AgentReferenceResolver {
  return createEntityReferenceResolver({
    id: CATALOG_PRODUCT_REFERENCE_RESOLVER_ID,
    entity: CatalogProduct,
    em,
    rbacService,
    requiredFeatures: ['catalog.products.view'],
  })
}

export function createCatalogVariantReferenceResolver(
  em: EntityManager,
  rbacService?: ReferenceResolverRbacService | null,
): AgentReferenceResolver {
  return createEntityReferenceResolver({
    id: CATALOG_VARIANT_REFERENCE_RESOLVER_ID,
    entity: CatalogProductVariant,
    em,
    rbacService,
    requiredFeatures: ['catalog.products.view'],
  })
}
