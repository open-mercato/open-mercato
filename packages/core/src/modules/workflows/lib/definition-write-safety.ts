import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { WorkflowInstance, type WorkflowDefinition } from '../data/entities'
import { ACTIVE_WORKFLOW_INSTANCE_STATUSES, buildStructuralEditConflictBody, diffDefinitionStructure } from './definition-edit-safety'

export async function activeRunCount(em: EntityManager, definition: WorkflowDefinition) {
  return em.count(WorkflowInstance, {
    definitionId: definition.id,
    tenantId: definition.tenantId,
    organizationId: definition.organizationId,
    status: { $in: [...ACTIVE_WORKFLOW_INSTANCE_STATUSES] },
    deletedAt: null,
  })
}

export async function assertWorkflowEditSafe(em: EntityManager, definition: WorkflowDefinition, next: unknown) {
  const changes = diffDefinitionStructure(definition.definition, next)
  if (!changes.length) return
  const activeInstanceCount = await activeRunCount(em, definition)
  if (activeInstanceCount > 0) {
    throw new CrudHttpError(409, buildStructuralEditConflictBody({
      definitionId: definition.id, activeInstanceCount, changes,
    }))
  }
}
