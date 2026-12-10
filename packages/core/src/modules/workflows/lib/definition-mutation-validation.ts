import type { z } from 'zod'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { WorkflowDefinitionData } from '../data/entities'
import { normalizeDefinitionValidationIssues } from './definition-error-body'
import { mappingTargetIssuesForApi, UNSAFE_MAPPING_TARGET_MESSAGE, UNSAFE_MAPPING_TARGET_MESSAGE_KEY } from './mapping-target-validation'

export async function parseDefinitionMutation<Input extends { definition?: WorkflowDefinitionData }>(
  schema: z.ZodType<Input>,
  value: unknown,
): Promise<Input> {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: 'Validation failed',
      details: normalizeDefinitionValidationIssues(parsed.error, translate),
    })
  }

  if (parsed.data.definition) {
    const { translate } = await resolveTranslations()
    const message = translate(UNSAFE_MAPPING_TARGET_MESSAGE_KEY, UNSAFE_MAPPING_TARGET_MESSAGE)
    const details = mappingTargetIssuesForApi(parsed.data.definition, ['definition'], message)
    if (details.length) throw new CrudHttpError(400, { error: 'Validation failed', details })
  }
  return parsed.data
}

export async function assertNoRecursiveSubWorkflow(definition: Pick<WorkflowDefinitionData, 'steps'>, workflowId: string): Promise<void> {
  const stepIndex = definition.steps.findIndex((step) =>
    step.stepType === 'SUB_WORKFLOW'
    && (step.config?.subWorkflowId === workflowId || step.subWorkflowConfig?.subWorkflowId === workflowId),
  )
  if (stepIndex < 0) return

  const { translate } = await resolveTranslations()
  const message = translate('workflows.errors.subWorkflowSelfReference', 'A workflow cannot call itself as a sub-workflow.')
  throw new CrudHttpError(400, {
    error: message,
    code: 'WORKFLOW_SUB_WORKFLOW_SELF_REFERENCE',
    details: [{ path: ['definition', 'steps', stepIndex], message }],
  })
}
