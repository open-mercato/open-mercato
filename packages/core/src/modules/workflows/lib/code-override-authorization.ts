import type { CodeWorkflowDefinition } from '@open-mercato/shared/modules/workflows'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { WorkflowDefinition, WorkflowDefinitionData } from '../data/entities'
import { workflowDefinitionDataSchema } from '../data/validators'
import { changesWorkflowExecution, changesWorkflowExecutionMetadata } from './definition-edit-safety'
import {
  authorizeWorkflowDefinitionEdit,
  createExecutionPrivilegeFailure,
  normalizeGrantedFeatures,
  WORKFLOW_GRANT_FEATURE,
} from './definition-grant'

type OverrideRow = Pick<
  WorkflowDefinition,
  'definition' | 'metadata' | 'version' | 'enabled' | 'createdBy' | 'grantedFeatures' | 'deletedAt'
>

/** Whether running `next` in place of the shipped workflow would change what runs. */
function changesShippedExecution(
  codeDefinition: CodeWorkflowDefinition,
  next: { definition: WorkflowDefinitionData; enabled: boolean },
): boolean {
  if (next.enabled && !codeDefinition.enabled) return true
  const shipped = codeDefinition.definition as WorkflowDefinitionData
  if (!changesWorkflowExecution(next.definition, shipped)) return false
  // A saved definition went through the write schema, which normalizes the shipped one too.
  const normalized = workflowDefinitionDataSchema.safeParse(shipped)
  return !normalized.success || changesWorkflowExecution(next.definition, normalized.data)
}

/** Whether dropping `override` would leave exactly the same workflow running. */
export function runsAsShipped(
  codeDefinition: CodeWorkflowDefinition,
  override: Pick<
    WorkflowDefinition,
    'definition' | 'metadata' | 'enabled' | 'lifecycle' | 'effectiveFrom' | 'effectiveTo'
  >,
): boolean {
  return override.enabled === codeDefinition.enabled
    && override.lifecycle === 'published'
    && !override.effectiveFrom
    && !override.effectiveTo
    && !changesWorkflowExecutionMetadata(override.metadata, codeDefinition.metadata)
    && !changesShippedExecution(codeDefinition, override)
}

/**
 * Authorizes writing a database override of a shipped workflow and returns the
 * author to store on it. Throws the refusal otherwise.
 *
 * A shipped workflow has no human author, so replacing what it runs needs the
 * privileged grant feature. Anyone who may edit can still store an override that
 * runs the same, but it stays without an author: authorship would allow later
 * execution changes that this check refuses.
 */
export async function authorizeCodeOverride(
  rbac: Parameters<typeof authorizeWorkflowDefinitionEdit>[0],
  params: {
    userId: string
    scope: { tenantId: string; organizationId: string }
    codeDefinition: CodeWorkflowDefinition
    existing: OverrideRow | null
    definition: WorkflowDefinitionData
    enabled: boolean
  },
): Promise<string | null> {
  const { userId, scope, codeDefinition, existing, definition, enabled } = params

  const ownedRemnant = !!existing?.deletedAt
    && (!!existing.createdBy || normalizeGrantedFeatures(existing.grantedFeatures).length > 0)
  if (existing && (!existing.deletedAt || ownedRemnant)) {
    const failure = await authorizeWorkflowDefinitionEdit(rbac, {
      userId,
      scope,
      current: existing,
      requested: normalizeGrantedFeatures(existing.grantedFeatures),
      executionChanged: changesWorkflowExecution(existing.definition, definition)
        || changesWorkflowExecutionMetadata(existing.metadata, codeDefinition.metadata)
        || existing.version !== codeDefinition.version
        || (!existing.enabled && enabled)
        || !!existing.deletedAt,
    })
    if (failure) throw new CrudHttpError(failure.status, failure.body)
    if (!existing.deletedAt) return existing.createdBy ?? null
  }

  if (await rbac.userHasAllFeatures(userId, [WORKFLOW_GRANT_FEATURE], scope)) return userId
  if (changesShippedExecution(codeDefinition, { definition, enabled })) {
    const failure = await createExecutionPrivilegeFailure()
    throw new CrudHttpError(failure.status, failure.body)
  }
  return null
}
