/**
 * Workflows Module - Workflow-level Error Handler
 *
 * The definition-level catch-all of spec 5.9, implemented as an ENGINE
 * CONSTRUCT: `completeWorkflow`'s FAILED branch schedules the designated handler
 * before compensation runs, and a queue worker starts it as a sub-workflow with
 * `{ failedStepId, error, contextSnapshot }` as its initial context. It is
 * deliberately NOT an event trigger — the trigger subscriber excludes
 * `workflows.*` events.
 *
 * Durability: `ERROR_HANDLER_SCHEDULED` is written inside the failing
 * transaction, so the intent survives even if the enqueue is lost; the queue
 * carries the execution. Running the handler out of band keeps a handler failure
 * from poisoning the transaction that is recording the original failure, and
 * releases the instance row lock first.
 *
 * Recursion guard: handler instances carry `metadata.errorHandler.depth`, which
 * is engine-owned (unlike context, which the context PATCH API exposes). A
 * handler that fails cannot schedule another handler.
 */

import { LockMode, type EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { WorkflowInstance } from '../data/entities'
import { isDryRunInstance } from './dry-run'
import { logWorkflowEvent } from './event-logger'
import { readWorkflowErrorHandler } from './error-routing'
import { findDefinitionForInstance } from './find-definition'
import { reportErrorSafely } from './report-error-safely'
import { resolveErrorHandlerInitiatedBy } from './unattended-initiator'
import { assertTrustedEventTriggerIdentity } from './event-trigger-identity'
import type { WorkflowActivityJobErrorHandler } from './activity-queue-types'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('workflows').child({ component: 'error-handler' })

/** One level of handling: a handler that fails is never handled by a handler. */
export const WORKFLOW_MAX_ERROR_HANDLER_DEPTH = 1

export interface WorkflowErrorHandlerFailure {
  failedStepId?: string | null
  error?: string | null
  details?: unknown
}

export function readErrorHandlerDepth(instance: WorkflowInstance): number {
  const depth = instance.metadata?.errorHandler?.depth
  return typeof depth === 'number' && Number.isFinite(depth) ? depth : 0
}

/**
 * Schedule the definition-level handler sub-workflow for a failing instance.
 * Best-effort like `enqueueSubWorkflowParentResume`: a queue hiccup must never
 * undo the failure that is being recorded. Called BEFORE compensation so the
 * snapshot describes the state that actually failed.
 */
export async function scheduleWorkflowErrorHandler(
  em: EntityManager,
  instance: WorkflowInstance,
  failure: WorkflowErrorHandlerFailure
): Promise<boolean> {
  const definition = await findDefinitionForInstance(em, instance)
  const handler = readWorkflowErrorHandler(definition?.definition)
  if (!handler || !('workflowId' in handler)) return false

  const failedStepId = failure.failedStepId || instance.currentStepId || null

  // Dry-run isolation (spec section 8.2): a failing dry run must never enqueue
  // a real workflow-level error handler that would execute real effectors.
  if (isDryRunInstance(instance)) {
    await logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      eventType: 'ERROR_HANDLER_SKIPPED',
      eventData: {
        reason: 'DRY_RUN',
        handlerWorkflowId: handler.workflowId,
        failedStepId,
      },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
    return false
  }

  const depth = readErrorHandlerDepth(instance)

  if (depth >= WORKFLOW_MAX_ERROR_HANDLER_DEPTH) {
    await logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      eventType: 'ERROR_HANDLER_SKIPPED',
      eventData: {
        reason: 'MAX_DEPTH',
        depth,
        maxDepth: WORKFLOW_MAX_ERROR_HANDLER_DEPTH,
        handlerWorkflowId: handler.workflowId,
        failedStepId,
      },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
    return false
  }

  const contextSnapshot = { ...(instance.context || {}) }

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: 'ERROR_HANDLER_SCHEDULED',
    eventData: {
      handlerWorkflowId: handler.workflowId,
      handlerVersion: handler.version,
      failedStepId,
      error: failure.error ?? null,
      depth: depth + 1,
    },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })

  const job: WorkflowActivityJobErrorHandler = {
    kind: 'workflow_error_handler',
    workflowInstanceId: instance.id,
    handlerWorkflowId: handler.workflowId,
    handlerVersion: handler.version,
    failedStepId,
    error: failure.error ?? null,
    contextSnapshot,
    depth: depth + 1,
    retryCount: instance.retryCount ?? 0,
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  }

  try {
    const { getActivityQueue } = await import('./activity-executor')
    const queue = getActivityQueue()
    await queue.enqueue(job)
  } catch (error) {
    logger.error('Failed to enqueue workflow error handler', {
      instanceId: instance.id,
      handlerWorkflowId: handler.workflowId,
      err: error,
    })
    reportErrorSafely(error, {
      module: 'workflows',
      code: 'workflows.error_handler_enqueue_failed',
    })
    return false
  }

  return true
}

/**
 * Worker side: start the handler workflow with the failure triple as its input
 * context, on the worker's own EntityManager. The depth marker rides the child's
 * metadata so a failing handler cannot schedule another one.
 */
export async function runWorkflowErrorHandler(
  em: EntityManager,
  container: AwilixContainer,
  payload: WorkflowActivityJobErrorHandler
): Promise<string | null> {
  const transactionalEm = em as EntityManager & {
    transactional?: <T>(cb: (trx: EntityManager) => Promise<T>) => Promise<T>
  }
  const runInTx = <T>(cb: (trx: EntityManager) => Promise<T>): Promise<T> =>
    typeof transactionalEm.transactional === 'function' ? transactionalEm.transactional(cb) : cb(em)

  const { startWorkflow, executeWorkflow } = await import('./workflow-executor')

  const startResult = await runInTx(async (trx) => {
    const failedInstance = await findOneWithDecryption(
      trx as PostgreSqlEntityManager,
      WorkflowInstance,
      {
        id: payload.workflowInstanceId,
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
    )
    if (!failedInstance) {
      logger.warn('Error handler job references an unknown instance', {
        instanceId: payload.workflowInstanceId,
      })
      return null
    }

    if (isDryRunInstance(failedInstance)) {
      logger.warn('Skipping workflow error handler for dry-run instance', {
        instanceId: payload.workflowInstanceId,
        handlerWorkflowId: payload.handlerWorkflowId,
      })
      return null
    }

    assertTrustedEventTriggerIdentity(failedInstance)

    const attemptKey = String(
      typeof payload.retryCount === 'number' && Number.isFinite(payload.retryCount)
        ? payload.retryCount
        : (failedInstance.retryCount ?? 0),
    )
    const existingRuns = failedInstance.metadata?.errorHandlerRuns ?? {}
    const existingHandlerId = existingRuns[attemptKey]
    if (typeof existingHandlerId === 'string' && existingHandlerId.length > 0) {
      logger.info('Workflow error handler already started for this failure attempt; reusing existing handler', {
        instanceId: payload.workflowInstanceId,
        attemptKey,
        handlerInstanceId: existingHandlerId,
      })
      return { handlerInstanceId: existingHandlerId, created: false }
    }

    const canDeferLifecycleEvents =
      typeof (trx as { getContext?: unknown }).getContext === 'function'

    const handlerInstance = await startWorkflow(trx, {
      workflowId: payload.handlerWorkflowId,
      version: payload.handlerVersion,
      initialContext: {
        failedStepId: payload.failedStepId,
        error: payload.error,
        contextSnapshot: payload.contextSnapshot,
      },
      metadata: {
        initiatedBy: resolveErrorHandlerInitiatedBy(
          failedInstance.metadata?.initiatedBy,
          payload.workflowInstanceId,
        ),
        labels: {
          errorHandlerForInstanceId: payload.workflowInstanceId,
        },
        errorHandler: {
          depth: payload.depth,
          forInstanceId: payload.workflowInstanceId,
          forStepId: payload.failedStepId ?? undefined,
        },
      },
      ...(canDeferLifecycleEvents ? { deferLifecycleEventsUntilCommit: true } : {}),
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    }, container)

    failedInstance.metadata = {
      ...(failedInstance.metadata || {}),
      errorHandlerRuns: {
        ...existingRuns,
        [attemptKey]: handlerInstance.id,
      },
    }
    failedInstance.updatedAt = new Date()
    await trx.flush()

    await logWorkflowEvent(trx, {
      workflowInstanceId: payload.workflowInstanceId,
      eventType: 'ERROR_HANDLER_STARTED',
      eventData: {
        handlerInstanceId: handlerInstance.id,
        handlerWorkflowId: payload.handlerWorkflowId,
        failedStepId: payload.failedStepId,
        depth: payload.depth,
      },
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })

    return { handlerInstanceId: handlerInstance.id, created: true }
  })

  if (!startResult) return null

  try {
    await executeWorkflow(em, container, startResult.handlerInstanceId, { initialExecutionOnly: true })
  } catch (error) {
    if (!startResult.created && (error as { code?: string })?.code === 'INSTANCE_NOT_FOUND') {
      logger.info('Existing workflow error handler instance no longer exists; skipping stale replay', {
        instanceId: payload.workflowInstanceId,
        handlerInstanceId: startResult.handlerInstanceId,
      })
      return startResult.handlerInstanceId
    }
    throw error
  }

  return startResult.handlerInstanceId
}
