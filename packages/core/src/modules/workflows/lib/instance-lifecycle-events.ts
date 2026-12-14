import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { emitWorkflowsEvent } from '../events'
import type { WorkflowInstance, WorkflowInstanceStatus } from '../data/entities'
import { reportErrorSafely } from './report-error-safely'

const logger = createLogger('workflows')

export type InstanceLifecycleEventId =
  | 'workflows.instance.created'
  | 'workflows.instance.started'
  | 'workflows.instance.completed'
  | 'workflows.instance.failed'
  | 'workflows.instance.cancelled'
  | 'workflows.instance.paused'
  | 'workflows.instance.resumed'

type InstanceLifecycleIdentity = Pick<
  WorkflowInstance,
  'id' | 'tenantId' | 'organizationId' | 'workflowId' | 'version' | 'status' | 'currentStepId'
>

/**
 * Publish a declared `workflows.instance.*` lifecycle event to the event bus,
 * alongside (never instead of) the internal `WorkflowEvent` audit row. Delivery
 * is at-least-once and consumers must be idempotent; a bus failure must never
 * break workflow execution, so this is strictly best-effort.
 */
export async function emitInstanceLifecycleEvent(
  instance: InstanceLifecycleIdentity,
  eventId: InstanceLifecycleEventId,
  extra?: Record<string, unknown>
): Promise<void> {
  try {
    await emitWorkflowsEvent(
      eventId,
      {
        id: instance.id,
        tenantId: instance.tenantId,
        organizationId: instance.organizationId,
        workflowId: instance.workflowId,
        version: instance.version,
        status: instance.status,
        stepId: instance.currentStepId ?? null,
        ...extra,
      },
      { persistent: true, ...organizationEventScope(instance) }
    )
  } catch (error) {
    logger.error('failed to emit workflow event', {
      eventId,
      instanceId: instance.id,
      error: error instanceof Error ? error.message : String(error),
    })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.instance_lifecycle.emit_failed' })
  }
}

/**
 * Emit `workflows.instance.paused` / `workflows.instance.resumed` for an
 * INSTANCE-level park transition, given the status the instance had before the
 * caller wrote it. Emits only on an actual `→ PAUSED` / `PAUSED → RUNNING`
 * change. Capture the identity at the transition before deferring publication
 * to commit, since the executor can move the instance again in the same transaction.
 */
export async function emitInstanceParkTransition(
  em: EntityManager,
  instance: WorkflowInstance,
  previousStatus: WorkflowInstanceStatus
): Promise<void> {
  let eventId: InstanceLifecycleEventId
  if (previousStatus !== 'PAUSED' && instance.status === 'PAUSED') eventId = 'workflows.instance.paused'
  else if (previousStatus === 'PAUSED' && instance.status === 'RUNNING') eventId = 'workflows.instance.resumed'
  else return

  const { id, tenantId, organizationId, workflowId, version, status, currentStepId } = instance
  const identity = { id, tenantId, organizationId, workflowId, version, status, currentStepId }
  const publish = () => emitInstanceLifecycleEvent(identity, eventId)
  if (em.isInTransaction?.()) {
    await deferAfterTransactionCommit(em as PostgreSqlEntityManager, publish)
  } else {
    await publish()
  }
}
