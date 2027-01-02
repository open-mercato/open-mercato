import type { EntityManager } from '@mikro-orm/postgresql'
import type { CodeWorkflowDefinition } from '@open-mercato/shared/modules/workflows'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { WorkflowDefinition, type WorkflowDefinitionData } from '../data/entities'
import { workflowDefinitionDataSchema } from '../data/validators'
import { getCodeWorkflow } from './code-registry'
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

/** Whether dropping `override` would leave exactly the same workflow running under the same identity. */
export function runsAsShipped(
  codeDefinition: CodeWorkflowDefinition,
  override: Pick<
    WorkflowDefinition,
    'definition' | 'metadata' | 'enabled' | 'lifecycle' | 'effectiveFrom' | 'effectiveTo' | 'grantedFeatures'
  >,
): boolean {
  return normalizeGrantedFeatures(override.grantedFeatures).length === 0
    && override.enabled === codeDefinition.enabled
    && override.lifecycle === 'published'
    && !override.effectiveFrom
    && !override.effectiveTo
    && !changesWorkflowExecutionMetadata(override.metadata, codeDefinition.metadata)
    && !changesShippedExecution(codeDefinition, override)
}

/** Whether unpinned starts would run another stored or shipped workflow if `record` stopped counting. */
export async function hidesAnotherWorkflow(em: EntityManager, record: WorkflowDefinition): Promise<boolean> {
  if (!record.enabled || record.lifecycle !== 'published') return false
  const scope = { tenantId: record.tenantId, organizationId: record.organizationId }
  const published = await findWithDecryption(
    em,
    WorkflowDefinition,
    { workflowId: record.workflowId, ...scope, enabled: true, lifecycle: 'published', deletedAt: null },
    { fields: ['id', 'version'] },
    scope,
  )
  const others = published.filter((row) => row.id !== record.id)
  if (others.length > 0) return others.every((row) => row.version < record.version)
  const codeDefinition = getCodeWorkflow(record.workflowId)
  return !!codeDefinition?.enabled && !runsAsShipped(codeDefinition, record)
}

/**
 * Authorizes writing a database override of a shipped workflow and returns the
 * author to store on it. Throws the refusal otherwise.
 *
 * A shipped workflow has no human author, so replacing what it runs needs the
 * privileged grant feature. Anyone who may edit can still store an override that
 * runs the same, but it stays without an author: authorship would allow later
 * execution changes that this check refuses. A removed override counts as none:
 * the shipped workflow is what runs.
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

  if (existing && !existing.deletedAt) {
    const failure = await authorizeWorkflowDefinitionEdit(rbac, {
      userId,
      scope,
      current: existing,
      requested: normalizeGrantedFeatures(existing.grantedFeatures),
      executionChanged: changesWorkflowExecution(existing.definition, definition)
        || changesWorkflowExecutionMetadata(existing.metadata, codeDefinition.metadata)
        || existing.version !== codeDefinition.version
        || (!existing.enabled && enabled),
    })
    if (failure) throw new CrudHttpError(failure.status, failure.body)
    return existing.createdBy ?? null
  }

  if (await rbac.userHasAllFeatures(userId, [WORKFLOW_GRANT_FEATURE], scope)) return userId
  if (changesShippedExecution(codeDefinition, { definition, enabled })) {
    const failure = await createExecutionPrivilegeFailure()
    throw new CrudHttpError(failure.status, failure.body)
  }
  return null
}
