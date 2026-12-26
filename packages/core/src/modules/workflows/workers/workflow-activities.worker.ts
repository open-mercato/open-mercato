/**
 * Workflow Activity Worker
 *
 * Background worker that processes async activities from the workflow queue.
 * Executes activities with timeout, logs events, and triggers workflow resume.
 *
 * This worker is auto-discovered by the queue system and processes jobs from
 * the 'workflow-activities' queue.
 */

import type { QueuedJob, JobContext, WorkerMeta } from '@open-mercato/queue'
import type { WorkflowActivityJob } from '../lib/activity-queue-types'
import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { WorkflowInstance } from '../data/entities'
import { logWorkflowEvent } from '../lib/event-logger'
import { CallApiRefusalError } from '../lib/activity-executor'
import { executeRegistryActivity, reportCallApiRefusal } from '../lib/activity-worker-handler'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { handleInvokeAgentJob, resumeParentAfterSubWorkflow } from '../lib/activity-worker-handler'

const logger = createLogger('workflows').child({ component: 'activity-worker' })

// Worker metadata for auto-discovery.
// NOTE: `queue` MUST be a string literal (or locally-declared const) so the
// generator's AST-based extractor can resolve it when Node cannot import the
// .ts source file directly. Importing `WORKFLOW_ACTIVITIES_QUEUE_NAME` from
// another module breaks auto-discovery and silently drops the worker from
// `modules.generated.ts`.
const WORKFLOW_ACTIVITIES_QUEUE = 'workflow-activities'
const DEFAULT_CONCURRENCY = 1
const envConcurrency = process.env.WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY

export const metadata: WorkerMeta = {
  queue: WORKFLOW_ACTIVITIES_QUEUE,
  id: 'workflows:workflow-activities',
  concurrency: envConcurrency ? parseInt(envConcurrency, 10) : DEFAULT_CONCURRENCY,
}

type HandlerContext = { resolve: <T = unknown>(name: string) => T; container?: AwilixContainer }

/**
 * Process a workflow activity job.
 *
 * This handler:
 * 1. Fetches the workflow instance
 * 2. Executes the activity by type with timeout support
 * 3. Logs success/failure events to workflow event log
 * 4. Attempts to resume the workflow if all activities complete
 *
 * @param job - The queued job containing activity payload
 * @param ctx - Job context with DI container access
 */
export default async function handle(
  job: QueuedJob<WorkflowActivityJob>,
  ctx: JobContext & HandlerContext
): Promise<void> {
  const { payload } = job
  const startTime = Date.now()

  // Resolve services from DI container
  const em = ctx.resolve<EntityManager>('em')

  // Prefer the real per-job DI container when supplied by the worker runner so
  // downstream CommandBus admission sees exact registrations (hasRegistration).
  const container = (ctx.container ?? ctx) as unknown as AwilixContainer

  // Timer jobs (kind: 'timer') are a distinct flow — they resume a paused
  // workflow at a WAIT_FOR_TIMER step rather than running an activity.
  if (payload.kind === 'timer') {
    logger.debug('Firing timer for instance', { instanceId: payload.workflowInstanceId, jobId: ctx.jobId })
    const { fireTimer } = await import('../lib/timer-handler')
    await fireTimer(em, container, {
      instanceId: payload.workflowInstanceId,
      stepInstanceId: payload.stepInstanceId,
      branchInstanceId: payload.branchInstanceId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      userId: payload.userId,
    })
    return
  }

  // Condition jobs (kind: 'condition') are the durability backstop for
  // WAIT_FOR_CONDITION steps: they re-evaluate the predicate and enforce the
  // absolute deadline carried on the payload. A waiter already resumed by the
  // event-driven context-write path makes this a no-op.
  if (payload.kind === 'condition') {
    logger.debug('Evaluating wait condition', {
      instanceId: payload.workflowInstanceId,
      stepInstanceId: payload.stepInstanceId,
      attempt: payload.attempt,
      jobId: ctx.jobId,
    })
    const { evaluateWaitCondition } = await import('../lib/condition-handler')
    await evaluateWaitCondition(em, container, {
      instanceId: payload.workflowInstanceId,
      stepInstanceId: payload.stepInstanceId,
      branchInstanceId: payload.branchInstanceId,
      deadlineAt: payload.deadlineAt,
      attempt: payload.attempt,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      userId: payload.userId,
    })
    return
  }

  // Task SLA jobs (kind: 'task_sla') fire a reminder or the deadline breach for
  // a USER_TASK. The deadline travels absolute on the payload, and the handler
  // is idempotent, so an at-least-once delivery still breaches exactly once.
  if (payload.kind === 'task_sla') {
    logger.debug('Running task SLA job', {
      instanceId: payload.workflowInstanceId,
      userTaskId: payload.userTaskId,
      phase: payload.phase,
      jobId: ctx.jobId,
    })
    const { runTaskSlaJob } = await import('../lib/task-sla')
    await runTaskSlaJob(em, container, {
      userTaskId: payload.userTaskId,
      stepInstanceId: payload.stepInstanceId,
      workflowInstanceId: payload.workflowInstanceId,
      branchInstanceId: payload.branchInstanceId,
      phase: payload.phase,
      deadlineAt: payload.deadlineAt,
      fireAt: payload.fireAt,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      userId: payload.userId,
    })
    return
  }

  // Invoke-agent jobs (kind: 'invoke_agent') run an INVOKE_AGENT step's agent
  // OUTSIDE the workflow transaction (this worker has its own connection), then
  // resume the parked step via the proposal-ready signal. This is what keeps a
  // failing/cross-process agent run from aborting the workflow transaction.
  /**
   * @deprecated Drain bridge for the `workflow-invoke-agent` queue cutover.
   * `executeInvokeAgent` now enqueues to the dedicated 'workflow-invoke-agent'
   * queue; this branch only drains invoke_agent jobs enqueued before the
   * cutover deploy. Retained for >=1 minor version per BACKWARD_COMPATIBILITY.md;
   * removal is tracked in RELEASE_NOTES.md.
   */
  if (payload.kind === 'invoke_agent') {
    await handleInvokeAgentJob(em, container, payload)
    return
  }

  // Resume-parent jobs (kind: 'resume_subworkflow_parent') resume a parent
  // instance parked on a SUB_WORKFLOW step after its child terminated. The
  // resume runs on this worker's own connection, after the child txn committed.
  if (payload.kind === 'resume_subworkflow_parent') {
    await resumeParentAfterSubWorkflow(em, container, payload)
    return
  }

  // Workflow-level error handler jobs (kind: 'workflow_error_handler') start the
  // definition's catch-all handler workflow for a failed instance, on this
  // worker's own connection — never inside the transaction that failed.
  if (payload.kind === 'workflow_error_handler') {
    const { runWorkflowErrorHandler } = await import('../lib/error-handler')
    await runWorkflowErrorHandler(em, container, payload)
    return
  }

  logger.debug('Processing activity', {
    activityId: payload.activityId,
    activityType: payload.activityType,
    instanceId: payload.workflowInstanceId,
    jobId: ctx.jobId,
    attemptNumber: ctx.attemptNumber,
  })

  try {
    // Fetch workflow instance with tenant/org scoping
    const instance = await em.findOne(WorkflowInstance, {
      id: payload.workflowInstanceId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })

    if (!instance) {
      throw new Error(
        `Workflow instance ${payload.workflowInstanceId} not found (tenant: ${payload.tenantId}, org: ${payload.organizationId})`
      )
    }

    // Build activity execution context
    const activityContext = {
      workflowInstance: instance,
      workflowContext: payload.workflowContext,
      stepContext: payload.stepContext,
      stepInstanceId: payload.stepInstanceId,
      branchInstanceId: payload.branchInstanceId,
      userId: payload.userId,
    }

    // Execute the activity through the shared registry dispatch (lookup,
    // async-capability gate, executeAsync ?? execute preference).
    const executeActivityByType = async (signal?: AbortSignal) =>
      executeRegistryActivity(payload, activityContext, {
        em: em as PostgreSqlEntityManager,
        container,
        signal,
      })

    // Execute with optional timeout. AbortController aborts in-flight fetches
    // when the timeout wins the race, preventing phantom executions.
    let result: unknown
    if (payload.timeoutMs && payload.timeoutMs > 0) {
      const abortController = new AbortController()
      const timeoutId = setTimeout(() => {
        abortController.abort()
      }, payload.timeoutMs)

      try {
        result = await Promise.race([
          executeActivityByType(abortController.signal),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error(`Activity timeout after ${payload.timeoutMs}ms`)),
              payload.timeoutMs
            )
          ),
        ])
      } finally {
        clearTimeout(timeoutId)
      }
    } else {
      result = await executeActivityByType()
    }

    const executionTimeMs = Date.now() - startTime

    // Log success event to workflow event log
    await logWorkflowEvent(em, {
      workflowInstanceId: payload.workflowInstanceId,
      stepInstanceId: payload.stepInstanceId,
      branchInstanceId: payload.branchInstanceId,
      eventType: 'ACTIVITY_COMPLETED',
      eventData: {
        activityId: payload.activityId,
        activityName: payload.activityName,
        activityType: payload.activityType,
        async: true,
        jobId: ctx.jobId,
        attemptNumber: ctx.attemptNumber,
        executionTimeMs,
        output: result,
      },
      userId: payload.userId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })

    logger.debug('Activity completed', {
      activityId: payload.activityId,
      activityType: payload.activityType,
      instanceId: payload.workflowInstanceId,
      executionTimeMs,
    })

    // Attempt to resume workflow if all activities complete
    await checkAndResumeWorkflow(em, ctx, payload.workflowInstanceId, payload.branchInstanceId)
  } catch (error: any) {
    const executionTimeMs = Date.now() - startTime

    logger.error('Activity failed', {
      activityId: payload.activityId,
      activityType: payload.activityType,
      instanceId: payload.workflowInstanceId,
      attemptNumber: ctx.attemptNumber,
      err: error,
    })

    // Log failure event to workflow event log
    await logWorkflowEvent(em, {
      workflowInstanceId: payload.workflowInstanceId,
      stepInstanceId: payload.stepInstanceId,
      branchInstanceId: payload.branchInstanceId,
      eventType: 'ACTIVITY_FAILED',
      eventData: {
        activityId: payload.activityId,
        activityName: payload.activityName,
        activityType: payload.activityType,
        async: true,
        jobId: ctx.jobId,
        attemptNumber: ctx.attemptNumber,
        error: error.message,
        errorStack: error.stack,
        executionTimeMs,
      },
      userId: payload.userId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })

    if (error instanceof CallApiRefusalError) {
      reportCallApiRefusal(error)
      await checkAndResumeWorkflow(em, ctx, payload.workflowInstanceId, payload.branchInstanceId)
      return
    }

    // Check if this was final attempt (BullMQ handles retries automatically)
    const maxAttempts = payload.retryPolicy?.maxAttempts || 1
    if (ctx.attemptNumber >= maxAttempts) {
      logger.error('Activity failed after all attempts - triggering workflow failure handling', {
        activityId: payload.activityId,
        activityType: payload.activityType,
        maxAttempts,
        instanceId: payload.workflowInstanceId,
      })
      // Final failure - attempt to resume workflow (may transition to FAILED state)
      await checkAndResumeWorkflow(em, ctx, payload.workflowInstanceId, payload.branchInstanceId)
    }

    // Re-throw to let BullMQ handle retry logic
    throw error
  }
}

/**
 * Helper to check if workflow can resume after activities complete/fail.
 *
 * This function is called after each activity completes or fails.
 * It checks if all pending activities are done and resumes workflow execution.
 *
 * @param em - Entity manager
 * @param ctx - Handler context with resolve method for DI
 * @param workflowInstanceId - Workflow instance ID to resume
 */
async function checkAndResumeWorkflow(
  em: EntityManager,
  ctx: HandlerContext,
  workflowInstanceId: string,
  branchInstanceId?: string | null
): Promise<void> {
  // Import here to avoid circular dependency
  const { resumeWorkflowAfterActivities } = await import('../lib/workflow-executor')

  // Prefer the real per-job DI container when supplied by the worker runner
  const container = (ctx.container ?? ctx) as unknown as AwilixContainer

  try {
    await resumeWorkflowAfterActivities(em, container, workflowInstanceId, branchInstanceId)
  } catch (error: any) {
    // Ignore expected contention states (sibling still running or already resumed)
    if (error.message?.includes('Activities still pending')) {
      return
    }
    if (error.message?.includes('Workflow instance not waiting for activities')) {
      logger.debug('Workflow instance not waiting for activities during resume', { instanceId: workflowInstanceId })
      return
    }
    logger.error('Failed to resume workflow instance', { instanceId: workflowInstanceId, err: error })
  }
}
