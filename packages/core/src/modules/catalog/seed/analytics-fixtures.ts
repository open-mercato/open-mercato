import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AnalyticsExampleScope } from '@open-mercato/shared/modules/analytics'
import { CatalogProduct, CatalogProductVariant } from '../data/entities'

type ProductFixture = {
  title: string
  handle: string
  sku: string
  createdAt: Date
}

export const catalogAnalyticsFixtures = {
  createProduct(em: EntityManager, { tenantId, organizationId }: AnalyticsExampleScope, fixture: ProductFixture) {
    const product = em.create(CatalogProduct, {
      ...fixture,
      id: randomUUID(),
      organizationId,
      tenantId,
      productType: 'simple',
      isConfigurable: false,
      isActive: true,
      updatedAt: fixture.createdAt,
    })
    em.persist(product)
    const variant = em.create(CatalogProductVariant, {
      id: randomUUID(),
      organizationId,
      tenantId,
      product,
      name: 'Default',
      sku: `${product.sku}-DEFAULT`,
      isDefault: true,
      isActive: true,
      createdAt: fixture.createdAt,
      updatedAt: fixture.createdAt,
    })
    em.persist(variant)
    return {
      id: product.id,
      title: product.title,
      sku: product.sku,
      variant: { id: variant.id, name: variant.name, sku: variant.sku },
    }
  },
}
