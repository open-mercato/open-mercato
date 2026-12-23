import type { EntityManager } from '@mikro-orm/postgresql'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { CatalogProductCategorySuggestion } from '../data/entities'

export function createActorPrivacyHandler(em: EntityManager) {
  return createActorRetentionPrivacyHandler([
    {
      table: 'catalog_product_category_suggestions',
      count: (scope, actorId) => em.count(CatalogProductCategorySuggestion, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        $or: [{ requestedByUserId: actorId }, { reviewedByUserId: actorId }],
      }),
    },
  ])
}
