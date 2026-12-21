import type { EntityManager } from '@mikro-orm/postgresql'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { ProgressJob } from '../data/entities'

export function createActorPrivacyHandler(em: EntityManager) {
  return createActorRetentionPrivacyHandler([
    {
      table: 'progress_jobs',
      count: (scope, actorId) => em.count(ProgressJob, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        $or: [{ startedByUserId: actorId }, { cancelledByUserId: actorId }],
      }),
    },
  ])
}
