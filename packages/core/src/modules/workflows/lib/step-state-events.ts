import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { emitWorkflowsEvent } from '../events'
import type { StepInstance } from '../data/entities'
import { reportErrorSafely } from './report-error-safely'

const logger = createLogger('workflows')

export const WORKFLOW_STEP_CHANGED_EVENT_ID = 'workflows.step.changed' as const

export type WorkflowStepChangedPayload = {
  instanceId: string
  stepInstanceId: string
  stepId: string
  status: string
  previousStatus: string | null
  subStatus: string | null
  previousSubStatus: string | null
  branchInstanceId: string | null
  occurredAt: string
  tenantId: string
  organizationId: string
}

type StepIdentity = Pick<
  StepInstance,
  'id' | 'workflowInstanceId' | 'stepId' | 'status' | 'subStatus' | 'branchInstanceId' | 'tenantId' | 'organizationId'
>

export function buildStepChangedPayload(
  stepInstance: StepIdentity,
  change: { previousStatus: string | null; previousSubStatus?: string | null },
  now: Date = new Date()
): WorkflowStepChangedPayload {
  return {
    instanceId: stepInstance.workflowInstanceId,
    stepInstanceId: stepInstance.id,
    stepId: stepInstance.stepId,
    status: stepInstance.status,
    previousStatus: change.previousStatus,
    subStatus: stepInstance.subStatus ?? null,
    previousSubStatus: change.previousSubStatus === undefined ? stepInstance.subStatus ?? null : change.previousSubStatus,
    branchInstanceId: stepInstance.branchInstanceId ?? null,
    occurredAt: now.toISOString(),
    tenantId: stepInstance.tenantId,
    organizationId: stepInstance.organizationId,
  }
}

/**
 * Publish `workflows.step.changed` for a step state transition or a progress
 * change. The payload is captured NOW (the executor can move the same row again
 * in the same transaction) and published after commit when the writer is inside
 * a transaction, so a browser never refetches state that is not visible yet.
 *
 * Best-effort by construction: a step that changed state HAS changed, and a bus
 * failure to announce it must never undo or fail the transition.
 */
export async function emitStepChanged(
  em: EntityManager,
  stepInstance: StepIdentity,
  change: { previousStatus: string | null; previousSubStatus?: string | null }
): Promise<void> {
  try {
    const payload = buildStepChangedPayload(stepInstance, change)
    const publish = async () => {
      try {
        await emitWorkflowsEvent(WORKFLOW_STEP_CHANGED_EVENT_ID, payload, {
          persistent: false,
          ...organizationEventScope(payload),
        })
      } catch (error) {
        logger.warn('failed to emit workflow step event', {
          instanceId: payload.instanceId,
          stepId: payload.stepId,
          error: error instanceof Error ? error.message : String(error),
        })
        reportErrorSafely(error, { module: 'workflows', code: 'workflows.step_changed.emit_failed' })
      }
    }
    if (em.isInTransaction?.()) {
      await deferAfterTransactionCommit(em as PostgreSqlEntityManager, publish)
    } else {
      await publish()
    }
  } catch (error) {
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.step_changed.emit_failed' })
  }
}
