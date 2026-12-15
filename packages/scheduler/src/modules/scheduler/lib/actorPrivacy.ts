import type { EntityManager } from '@mikro-orm/core'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { ScheduledJob, ScheduledJobExecution, ScheduledJobOccurrence } from '../data/entities.js'

export function createActorPrivacyHandler(em: EntityManager) {
  return createActorRetentionPrivacyHandler([
    {
      table: 'scheduled_jobs',
      count: (scope, actorId) => em.count(ScheduledJob, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        $or: [{ createdByUserId: actorId }, { updatedByUserId: actorId }],
      }),
    },
    {
      table: 'scheduled_job_occurrences',
      count: (scope, actorId) => em.count(ScheduledJobOccurrence, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        $or: [{ triggeredByUserId: actorId }, { resolvedByUserId: actorId }],
      }),
    },
    {
      table: 'scheduled_job_executions',
      count: (scope, actorId) => em.count(ScheduledJobExecution, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        triggeredByUserId: actorId,
      }),
    },
  ])
}
