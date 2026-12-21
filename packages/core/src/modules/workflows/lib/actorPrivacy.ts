import type { EntityManager } from '@mikro-orm/postgresql'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { WorkflowDefinition, WorkflowDefinitionDraft, WorkflowEventTrigger } from '../data/entities'

export function createActorPrivacyHandler(em: EntityManager) {
  return createActorRetentionPrivacyHandler([
    {
      table: 'workflow_definitions',
      count: (scope, actorId) => em.count(WorkflowDefinition, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        $or: [{ createdBy: actorId }, { updatedBy: actorId }],
      }),
    },
    {
      table: 'workflow_definition_drafts',
      count: (scope, actorId) => em.count(WorkflowDefinitionDraft, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        userId: actorId,
      }),
    },
    {
      table: 'workflow_event_triggers',
      count: (scope, actorId) => em.count(WorkflowEventTrigger, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        $or: [{ createdBy: actorId }, { updatedBy: actorId }],
      }),
    },
  ])
}
