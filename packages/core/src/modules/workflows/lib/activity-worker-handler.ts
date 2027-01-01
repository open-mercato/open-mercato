/**
 * Workflow Activity Worker Handler
 *
 * Background worker that processes async activities from the queue.
 * Executes activities with timeout, logs events, and triggers workflow resume.
 */

import { emitStepChanged } from './step-state-events'
import { callWebhookRuntimeConfigSchema, type InvokeAgentCallSettings } from '../data/activity-config-schemas'
import { findDefinitionForInstance } from './find-definition'
import { findHandTypedSecretHeaders, findLegacyTemplatedSecretHeaders } from './webhook-secret-refs'
import type { JobContext, JobHandler, QueuedJob } from '@open-mercato/queue'
import {
  WorkflowActivityJob,
  WorkflowActivityJobActivity,
  WorkflowActivityJobInvokeAgent,
  WorkflowActivityJobResumeSubWorkflowParent,
} from './activity-queue-types'
import { readPendingAsyncJobIds } from './async-activity-wait'
import { WorkflowExecutionPrincipalMissingError } from './definition-grant'
import { mapAgentResultToContext } from './agent-result-mapping'
import type { AgentDispositionReview } from './agent-disposition-task'
import {
  WORKFLOW_GUARDRAIL_BLOCK_CONTEXT_KEY,
  isGuardrailBlockedError,
  listWiredOutcomes,
  readGuardrailBlockEvidenceRef,
  type AgentOutcomeKind,
  type OutcomeRoutingDefinitionLike,
} from './outcome-routing'
import { WORKFLOW_ERROR_CONTEXT_KEY, buildErrorContextEntry } from './error-routing'
import { EntityManager, LockMode } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { WorkflowBranchInstance, WorkflowInstance, StepInstance, WorkflowEvent } from '../data/entities'
import type { StepInstanceStatus } from '../data/entities'
import type { WorkflowIoContract } from '../data/validators'
import { logWorkflowEvent } from './event-logger'
import './activity-registry-bootstrap'
import { createInvokeAgentTriggerGrantError, CallApiRefusalError, interpolateVariables, SUB_WORKFLOW_SIGNAL_NAME, type ActivityContext } from './activity-executor'
import { getActivityType, type ActivityExecuteDeps } from './activity-registry'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { runWithWorkerCacheTenant } from '@open-mercato/shared/lib/cache/worker-tenant'
import { currentDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

import { assertTrustedEventTriggerIdentity } from './event-trigger-identity'
import { isUnattendedWorkflowInitiator } from './unattended-initiator'
import { isSubWorkflowUuid } from './sub-workflow-labels'
import { isRunClosedToUserTasks } from './instance-status'
import { reportErrorSafely } from './report-error-safely'
import {
  ExternalRuntimeNotDeferrableError,
  canRecordDeferredEnvelope,
  markEnvelopePending,
  removeEnvelope,
  stripDeferredEnvelope,
  writeInvokingEnvelope,
} from './invoke-agent-deferred-envelope'

const logger = createLogger('workflows').child({ component: 'activity-worker' })
export const INVOKE_AGENT_QUEUE_MAX_ATTEMPTS = 3

function isActivityRefusalError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  return (error as { activityRefused?: unknown }).activityRefused === true
}

/**
 * Shared generic async activity execution used by BOTH the auto-discovered
 * `workers/workflow-activities.worker.ts` and `createActivityWorkerHandler`
 * so cancellation, idempotency, timeout cleanup, and final-failure tagging
 * stay identical across both workers.
 */
export async function executeQueuedActivityJob(
  em: EntityManager,
  container: AwilixContainer,
  job: QueuedJob<WorkflowActivityJobActivity>,
  ctx: Pick<JobContext, 'jobId' | 'attemptNumber'>,
): Promise<void> {
  const { payload } = job
  const startTime = Date.now()
  const effectiveJobId = ctx.jobId || job.id

  logger.debug('Processing activity', {
    activityId: payload.activityId,
    activityType: payload.activityType,
    instanceId: payload.workflowInstanceId,
    jobId: effectiveJobId,
    attemptNumber: ctx.attemptNumber,
  })

  try {
    // Wait for any enclosing parking transaction on the workflow instance to
    // commit before inspecting status and `_pendingAsyncActivities`.
    await awaitStepParkingCommit(em, payload.workflowInstanceId)

    // Fetch workflow instance with tenant/org scoping
    const instance = await findOneWithDecryption(
      em as PostgreSqlEntityManager,
      WorkflowInstance,
      {
        id: payload.workflowInstanceId,
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      },
      undefined,
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
    )

    if (!instance) {
      throw new Error(
        `Workflow instance ${payload.workflowInstanceId} not found (tenant: ${payload.tenantId}, org: ${payload.organizationId})`
      )
    }

    // Idempotency guard: if this jobId already completed (e.g. BullMQ redelivery
    // after a crash before job ack), skip re-executing the side effect and go
    // straight to workflow resume reconciliation.
    const existingCompleted = await em.findOne(WorkflowEvent, {
      workflowInstanceId: payload.workflowInstanceId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      eventType: 'ACTIVITY_COMPLETED',
      eventData: { jobId: effectiveJobId },
    })
    if (
      existingCompleted &&
      existingCompleted.eventType === 'ACTIVITY_COMPLETED' &&
      existingCompleted.eventData?.jobId === effectiveJobId
    ) {
      logger.debug('Async activity job already completed; skipping duplicate execution and resuming', {
        activityId: payload.activityId,
        instanceId: payload.workflowInstanceId,
        jobId: effectiveJobId,
      })
      await checkAndResumeWorkflow(em, container, payload.workflowInstanceId, payload.branchInstanceId)
      return
    }

    // Cancellation & active-wait guard: never execute side effects for a
    // cancelled/failed/completed workflow or a superseded jobId no longer listed
    // in the waiting token's `_pendingAsyncActivities`.
    if (payload.branchInstanceId) {
      if (instance.status !== 'FORKED') {
        logger.info('Async branch activity job skipped — workflow instance is no longer FORKED', {
          activityId: payload.activityId,
          instanceId: payload.workflowInstanceId,
          branchInstanceId: payload.branchInstanceId,
          instanceStatus: instance.status,
          jobId: effectiveJobId,
        })
        return
      }
      const branch = await em.findOne(WorkflowBranchInstance, {
        id: payload.branchInstanceId,
        workflowInstanceId: payload.workflowInstanceId,
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
      })
      if (!branch || branch.status !== 'WAITING_FOR_ACTIVITIES') {
        logger.info('Async branch activity job skipped — branch is not waiting for activities', {
          activityId: payload.activityId,
          instanceId: payload.workflowInstanceId,
          branchInstanceId: payload.branchInstanceId,
          branchStatus: branch?.status ?? null,
          jobId: effectiveJobId,
        })
        return
      }
      const pendingBranchJobs = readPendingAsyncJobIds(branch.contextNamespace?._pendingAsyncActivities)
      if (!pendingBranchJobs.includes(effectiveJobId)) {
        logger.info('Async branch activity job skipped — jobId is no longer pending on branch', {
          activityId: payload.activityId,
          instanceId: payload.workflowInstanceId,
          branchInstanceId: payload.branchInstanceId,
          jobId: effectiveJobId,
        })
        return
      }
    } else {
      if (instance.status !== 'WAITING_FOR_ACTIVITIES') {
        logger.info('Async activity job skipped — workflow instance is not waiting for activities', {
          activityId: payload.activityId,
          instanceId: payload.workflowInstanceId,
          status: instance.status,
          jobId: effectiveJobId,
        })
        return
      }
      const pendingJobs = readPendingAsyncJobIds(instance.context?._pendingAsyncActivities)
      if (!pendingJobs.includes(effectiveJobId)) {
        logger.info('Async activity job skipped — jobId is no longer pending on instance', {
          activityId: payload.activityId,
          instanceId: payload.workflowInstanceId,
          jobId: effectiveJobId,
        })
        return
      }
    }

    // Build activity execution context
    const activityContext: ActivityContext = {
      workflowInstance: instance,
      workflowContext: payload.workflowContext,
      stepContext: payload.stepContext,
      stepInstanceId: payload.stepInstanceId,
      branchInstanceId: payload.branchInstanceId,
      transitionId: payload.transitionId,
      userId: payload.userId,
    }

    const executeActivityByType = (signal?: AbortSignal) =>
      executeRegistryActivity(payload, activityContext, {
        em: em as PostgreSqlEntityManager,
        container,
        signal,
      })

    // Execute with a single cleared timeout handle (no leaked timer).
    let result: unknown
    if (payload.timeoutMs && payload.timeoutMs > 0) {
      const ac = new AbortController()
      let timerId: NodeJS.Timeout
      const timeoutPromise = new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          ac.abort()
          reject(new Error(`Activity timeout after ${payload.timeoutMs}ms`))
        }, payload.timeoutMs)
      })
      try {
        result = await Promise.race([executeActivityByType(ac.signal), timeoutPromise])
      } finally {
        clearTimeout(timerId!)
      }
    } else {
      result = await executeActivityByType()
    }

    const executionTimeMs = Date.now() - startTime

    // Log success event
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
        jobId: effectiveJobId,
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

    await checkAndResumeWorkflow(em, container, payload.workflowInstanceId, payload.branchInstanceId)
  } catch (error: any) {
    const executionTimeMs = Date.now() - startTime
    const maxAttempts = payload.retryPolicy?.maxAttempts || 1
    const isRefusal =
      error instanceof CallApiRefusalError ||
      isActivityRefusalError(error) ||
      error instanceof WorkflowExecutionPrincipalMissingError
    const isFinalFailure = isRefusal || ctx.attemptNumber >= maxAttempts

    logger.error('Activity failed', {
      activityId: payload.activityId,
      activityType: payload.activityType,
      instanceId: payload.workflowInstanceId,
      attemptNumber: ctx.attemptNumber,
      maxAttempts,
      final: isFinalFailure,
      err: error,
    })

    // Log failure event WITHOUT raw errorStack (keeps server internals out of
    // tenant-facing WorkflowEvent rows while preserving stacks in server logs).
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
        jobId: effectiveJobId,
        attemptNumber: ctx.attemptNumber,
        maxAttempts,
        final: isFinalFailure,
        error: error instanceof Error ? error.message : String(error),
        executionTimeMs,
      },
      userId: payload.userId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })

    if (error instanceof CallApiRefusalError) {
      reportCallApiRefusal(error)
      await checkAndResumeWorkflow(em, container, payload.workflowInstanceId, payload.branchInstanceId)
      return
    }

    if (isFinalFailure) {
      logger.error('Activity failed after all attempts - triggering workflow failure handling', {
        activityId: payload.activityId,
        activityType: payload.activityType,
        maxAttempts,
        instanceId: payload.workflowInstanceId,
      })
      reportErrorSafely(error, {
        module: 'workflows',
        code: 'workflows.async_activity_failed',
      })
      await checkAndResumeWorkflow(em, container, payload.workflowInstanceId, payload.branchInstanceId)
    }

    // Re-throw to let BullMQ handle retry/dead-letter
    throw error
  }
}

function readWebhookConfigRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

async function findLegacyQueuedWebhookHeaderTemplates(
  config: unknown,
  activityId: string | undefined,
  context: ActivityContext,
  deps: ActivityExecuteDeps,
): Promise<Record<string, string> | undefined> {
  const record = readWebhookConfigRecord(config)
  const rawHeaders = readWebhookConfigRecord(record?.headers)
  if (!record || !rawHeaders || !activityId) return undefined
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (typeof value !== 'string') return undefined
    headers[name] = value
  }
  const literalHeaders = findHandTypedSecretHeaders(headers, { allowLegacyTemplates: true })
  if (literalHeaders.length === 0) return undefined
  const scope = {
    tenantId: context.workflowInstance.tenantId,
    organizationId: context.workflowInstance.organizationId,
  }
  const definition = await findDefinitionForInstance(deps.em, context.workflowInstance, scope)
  const definitionRecord = readWebhookConfigRecord(definition?.definition)
  if (!definitionRecord) return undefined
  const candidates: unknown[] = Array.isArray(definitionRecord.activities)
    ? [...definitionRecord.activities]
    : []
  const branches: unknown[] = context.transitionId
    ? (Array.isArray(definitionRecord.transitions) ? definitionRecord.transitions : [])
    : (Array.isArray(definitionRecord.steps) ? definitionRecord.steps : [])
  let stepId = context.workflowInstance.currentStepId
  if (!context.transitionId && context.stepInstanceId) {
    const step = await findOneWithDecryption(
      deps.em,
      StepInstance,
      { id: context.stepInstanceId, workflowInstanceId: context.workflowInstance.id, ...scope },
      undefined,
      scope,
    )
    if (!step) return undefined
    stepId = step.stepId
  }
  for (const branch of branches) {
    const branchRecord = readWebhookConfigRecord(branch)
    if (!branchRecord) continue
    if (context.transitionId
      ? branchRecord.transitionId !== context.transitionId
      : branchRecord.stepId !== stepId) continue
    if (Array.isArray(branchRecord.activities)) candidates.push(...branchRecord.activities)
  }
  const matches = candidates
    .map(readWebhookConfigRecord)
    .filter((activity): activity is Record<string, unknown> => (
      activity !== null && activity.activityId === activityId && activity.activityType === 'CALL_WEBHOOK'
    ))
  if (matches.length !== 1) return undefined
  const authored = callWebhookRuntimeConfigSchema.safeParse(matches[0]?.config)
  if (!authored.success) return undefined
  const legacyHeaders = new Set(findLegacyTemplatedSecretHeaders(authored.data.headers))
  for (const headerName of literalHeaders) {
    const template = authored.data.headers?.[headerName]
    if (!template || !legacyHeaders.has(headerName)) return undefined
    const expected: unknown = interpolateVariables(template, context.workflowContext, context.workflowInstance)
    if (expected !== headers[headerName]) return undefined
  }
  return authored.data.headers
}

/**
 * Shared async dispatch through the Activity Registry — the single lookup
 * path for every queue consumer (this handler and the auto-discovered
 * workers/workflow-activities.worker.ts). Importing this module also
 * guarantees the registry bootstrap and the executor handler binding are in
 * place, so callers never need their own side-effect imports.
 */
export async function executeRegistryActivity(
  payload: Pick<WorkflowActivityJobActivity, 'activityType' | 'activityConfig' | 'timeoutMs'>
    & Partial<Pick<WorkflowActivityJobActivity, 'activityId'>>,
  activityContext: ActivityContext,
  deps: ActivityExecuteDeps
): Promise<unknown> {
  assertTrustedEventTriggerIdentity(activityContext.workflowInstance)
  const entry = getActivityType(payload.activityType)
  if (!entry) {
    throw new Error(`Unsupported activity type: ${payload.activityType}`)
  }
  if (entry.async.capable === false) {
    throw new Error(
      `[internal] Activity type ${payload.activityType} cannot run asynchronously (${entry.async.reason})`
    )
  }
  const runActivity = entry.executeAsync ?? entry.execute
  const webhookHeaderTemplates = payload.activityType === 'CALL_WEBHOOK'
    ? await findLegacyQueuedWebhookHeaderTemplates(payload.activityConfig, payload.activityId, activityContext, deps)
    : undefined
  return await runActivity(payload.activityConfig, activityContext, {
    ...deps,
    timeoutMs: payload.timeoutMs,
    ...(webhookHeaderTemplates ? { webhookHeaderTemplates } : {}),
  })
}

/**
 * Create activity worker handler for queue processing
 *
 * @param em - Entity manager
 * @param container - DI container
 * @returns JobHandler function
 */
export function createActivityWorkerHandler(
  em: EntityManager,
  container: AwilixContainer
): JobHandler<WorkflowActivityJob> {
  return async (job, ctx) => runWithWorkerCacheTenant(
    {
      databaseContext: currentDatabaseExecutionContext(),
      payload: job.payload,
      metadata: job.metadata,
    },
    async () => {
      const { payload } = job

    // Timer jobs (kind: 'timer') are a distinct flow — they resume a paused
    // workflow instance rather than executing an activity. Handle them first.
    if (payload.kind === 'timer') {
      logger.debug('Firing timer for instance', { instanceId: payload.workflowInstanceId, jobId: ctx.jobId })
      try {
        const { fireTimer } = await import('./timer-handler')
        await fireTimer(em, container, {
          instanceId: payload.workflowInstanceId,
          stepInstanceId: payload.stepInstanceId,
          branchInstanceId: payload.branchInstanceId,
          tenantId: payload.tenantId,
          organizationId: payload.organizationId,
          userId: payload.userId,
        })
      } catch (error: any) {
        reportErrorSafely(error, { module: 'workflows', code: 'workflows.fire_timer_failed' })
        logger.error('Failed to fire timer for instance', { instanceId: payload.workflowInstanceId, err: error })
        throw error
      }
      return
    }

    // Condition jobs are the durability backstop for WAIT_FOR_CONDITION steps:
    // they re-evaluate the predicate and enforce the absolute deadline. A job
    // whose waiter was already resumed by the event-driven path is a no-op.
    if (payload.kind === 'condition') {
      logger.debug('Evaluating wait condition', {
        instanceId: payload.workflowInstanceId,
        stepInstanceId: payload.stepInstanceId,
        attempt: payload.attempt,
        jobId: ctx.jobId,
      })
      try {
        const { evaluateWaitCondition } = await import('./condition-handler')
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
      } catch (error: unknown) {
        reportErrorSafely(error, { module: 'workflows', code: 'workflows.condition_evaluation_failed' })
        logger.error('Failed to evaluate wait condition', {
          instanceId: payload.workflowInstanceId,
          err: error,
        })
        throw error
      }
      return
    }

    // Task SLA jobs fire a reminder or the deadline breach for a USER_TASK. The
    // deadline is absolute on the payload and the handler is idempotent, so an
    // at-least-once delivery still breaches exactly once.
    if (payload.kind === 'task_sla') {
      logger.debug('Running task SLA job', {
        instanceId: payload.workflowInstanceId,
        userTaskId: payload.userTaskId,
        phase: payload.phase,
        jobId: ctx.jobId,
      })
      try {
        const { runTaskSlaJob } = await import('./task-sla')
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
      } catch (error: unknown) {
        reportErrorSafely(error, { module: 'workflows', code: 'workflows.task_sla_failed' })
        logger.error('Failed to run task SLA job', {
          instanceId: payload.workflowInstanceId,
          userTaskId: payload.userTaskId,
          err: error,
        })
        throw error
      }
      return
    }

    /**
     * @deprecated earliest-removal=0.14.0 Drain bridge for the `workflow-invoke-agent` queue cutover.
     * `executeInvokeAgent` now enqueues to the dedicated 'workflow-invoke-agent'
     * queue; this branch only drains invoke_agent jobs enqueued before the
     * cutover deploy. Retained for >=1 minor version per BACKWARD_COMPATIBILITY.md;
     * removal is tracked in RELEASE_NOTES.md.
     */
    if (payload.kind === 'invoke_agent') {
      await handleInvokeAgentJob(em, container, payload, {
        attemptNumber: ctx.attemptNumber,
        maxAttempts: INVOKE_AGENT_QUEUE_MAX_ATTEMPTS,
      })
      return
    }

    // Resume-parent jobs resume a parent instance parked on a SUB_WORKFLOW step
    // after its child reached a terminal state (see resumeParentAfterSubWorkflow).
    if (payload.kind === 'resume_subworkflow_parent') {
      await resumeParentAfterSubWorkflow(em, container, payload)
      return
    }

    // Workflow-level error handler jobs start the designated handler workflow
    // for a failed instance, outside the transaction that recorded the failure.
    if (payload.kind === 'workflow_error_handler') {
      logger.debug('Starting workflow error handler', {
        instanceId: payload.workflowInstanceId,
        handlerWorkflowId: payload.handlerWorkflowId,
        jobId: ctx.jobId,
      })
      const { runWorkflowErrorHandler } = await import('./error-handler')
      await runWorkflowErrorHandler(em, container, payload)
      return
    }

    await executeQueuedActivityJob(em, container, job as QueuedJob<WorkflowActivityJobActivity>, ctx)
    },
  )
}

/**
 * Structural retryable-error marker. The agent runtime raises transient
 * capacity rejections (e.g. `AgentCapacityError`) carrying `retryable: true`;
 * core cannot import enterprise error classes, so the contract is duck-typed on
 * that marker (mirrors how the bridge itself is resolved by DI key).
 */
function isRetryableError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { retryable?: unknown }).retryable === true
}

/**
 * Minimal surface of the optional agent_orchestrator bridge consumed here.
 * Resolved by DI key so @open-mercato/core does not import the enterprise module.
 */
type AgentWorkflowBridgeLike = {
  invokeAgentForWorkflow: (args: {
    agentId: string
    input: unknown
    onResult: { autoApproveThreshold: number; autoApproveMargin?: number } | { alwaysAsk: true }
    ctx: {
      tenantId: string
      organizationId: string
      userId?: string
      workflowInstanceId: string
      stepId: string
      /**
       * The step-attempt id. With the instance and the step it IS this
       * invocation's identity, so the run it produces can be correlated by name
       * rather than by "the newest run for this agent since now".
       */
      invocationId?: string
      // Optional interpolated business-record descriptor (invokeAgentConfigSchema.subject).
      subject?: unknown
      // Optional already-resolved Review section (spec 7.5); see the identical
      // declaration in `lib/activity-executor.ts`.
      review?: AgentDispositionReview
      callSettings?: InvokeAgentCallSettings
      /**
       * Set only when this caller can wait for a deferred outcome. A runtime
       * that would answer `pending` must refuse when it is absent.
       */
      deferrable?: boolean
    }
  }) => Promise<
    | { kind: 'research'; data: unknown }
    | { kind: 'auto_approved'; proposalId: string; payload: unknown }
    | { kind: 'user_task'; proposalId: string }
    // The agent proposed nothing: terminal like `research`, never parked.
    | { kind: 'none_proposed'; proposalId: string; payload: unknown }
    // The agent PRODUCED files. Terminal and non-mutating, so it routes onto the
    // same governance handle as a research result: the five outcome handles are a
    // vocabulary of DECISIONS, and "it made a document" is not one of them.
    | { kind: 'artifact'; artifacts: unknown[]; summary?: string }
    // An external runtime took the run and reports back later through the
    // deferred completion service; the step stays parked until then.
    | { kind: 'pending'; runId: string; expiresAt?: string }
  >
}

/**
 * Step-attempt statuses that mean THIS invocation is over. The step attempt
 * (`step_instances` row) is the invocation's identity — one row per entry into
 * the step — so a job addressed to a resolved attempt is a duplicate delivery
 * and must be dropped. That is the idempotency the invoke_agent guard exists
 * for, and unlike an equality check on `instance.currentStepId` it stays correct
 * when a loop re-enters the same step id under a NEW attempt.
 */
const RESOLVED_STEP_ATTEMPT_STATUSES: ReadonlySet<StepInstanceStatus> = new Set<StepInstanceStatus>([
  'COMPLETED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
])

/**
 * Block until the transaction that parks the step has committed.
 *
 * `executeInvokeAgent` enqueues this job from INSIDE the workflow execution
 * transaction, so the worker — reading on its own connection — can observe a
 * snapshot taken before the step was ever entered. The executor holds a
 * `PESSIMISTIC_WRITE` lock on the instance row for the whole of that
 * transaction (`getWorkflowInstanceForExecution`) and has already written the
 * advanced `current_step_id` to it before the step's activities run, so
 * requesting the SAME lock here waits for that transaction to finish and then
 * reads its committed result. No polling, no sleep, no timing window: the lock
 * IS the happens-before edge between "the step parked" and "the agent may run".
 *
 * The lock is released immediately (the transaction only reads), so the agent
 * run itself never holds it. A no-op when the entity manager cannot open a
 * transaction, or is already inside one — an outer transaction has a fixed
 * snapshot the barrier could not refresh anyway, and holding a row lock for the
 * length of an LLM run would be far worse than the race it guards.
 */
async function awaitStepParkingCommit(em: EntityManager, instanceId: string): Promise<void> {
  const scopedEm = em as EntityManager & {
    transactional?: <TResult>(callback: (trx: EntityManager) => Promise<TResult>) => Promise<TResult>
    isInTransaction?: () => boolean
  }
  if (typeof scopedEm.transactional !== 'function') return
  if (typeof scopedEm.isInTransaction === 'function' && scopedEm.isInTransaction()) return
  await scopedEm.transactional(async (trx) => {
    await findOneWithDecryption(
      trx as PostgreSqlEntityManager,
      WorkflowInstance,
      { id: instanceId },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
  })
}

/**
 * Run an INVOKE_AGENT step's agent OUTSIDE the workflow transaction, then resume
 * the parked step.
 *
 * The step parked on `agent_orchestrator.proposal.ready` (committing the workflow
 * transaction) before this job runs, so the agent — and all of its own
 * bookkeeping writes — execute on this worker's independent connection. That is
 * what stops a failing or long-running agent run from aborting or holding open
 * the workflow transaction.
 *
 * Idempotency: the agent must run exactly once and only after the step parks.
 * The guard below enforces both, keyed on the STEP ATTEMPT the job was enqueued
 * for (skip when that attempt already resolved; retry while it is not visible or
 * the instance is not parked yet) after `awaitStepParkingCommit` has made the
 * parking transaction's result observable. Once the agent has run, a resume
 * failure is logged rather than rethrown so the job is NOT retried — re-running
 * an auto_approved agent would re-execute its effector.
 */
export async function handleInvokeAgentJob(
  em: EntityManager,
  container: AwilixContainer,
  payload: WorkflowActivityJobInvokeAgent,
  attempt: { attemptNumber: number; maxAttempts: number } = {
    attemptNumber: 1,
    maxAttempts: INVOKE_AGENT_QUEUE_MAX_ATTEMPTS,
  },
): Promise<void> {
  await awaitStepParkingCommit(em, payload.workflowInstanceId)

  const instance = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowInstance,
    {
      id: payload.workflowInstanceId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    },
    undefined,
    { tenantId: payload.tenantId, organizationId: payload.organizationId },
  )
  if (!instance) {
    // The parking transaction may not be visible yet — retry.
    throw new Error(
      `Workflow instance ${payload.workflowInstanceId} not found for invoke_agent job`
    )
  }

  assertTrustedEventTriggerIdentity(instance)

  // The step attempt is this invocation's identity. Its ABSENCE means the
  // parking transaction is still not observable (the instance has not reached
  // the step yet) — a re-delivery, never a drop. `instance.currentStepId` cannot
  // make that distinction: it reads the same on "not arrived yet" as on "already
  // moved past", and dropping the job in the first case parks the instance
  // forever waiting for work that will never run (issue #5986).
  const stepAttempt = await em.findOne(StepInstance, {
    id: payload.stepInstanceId,
    workflowInstanceId: payload.workflowInstanceId,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  })
  if (!stepAttempt) {
    throw new Error(
      `invoke_agent: step attempt ${payload.stepInstanceId} for step ${payload.stepId} is not visible yet ` +
      `(parking transaction not committed); retrying`
    )
  }
  if (RESOLVED_STEP_ATTEMPT_STATUSES.has(stepAttempt.status)) {
    logger.info('invoke_agent job skipped — this step attempt already resolved', {
      workflowInstanceId: payload.workflowInstanceId,
      stepInstanceId: payload.stepInstanceId,
      stepId: payload.stepId,
      stepAttemptStatus: stepAttempt.status,
      currentStepId: instance.currentStepId,
    })
    return
  }
  if (instance.status === 'FORKED') {
    const { isAgentBranchParked } = await import('./parallel-handler')
    if (stepAttempt.stepId !== payload.stepId || !(await isAgentBranchParked(em, instance, stepAttempt))) {
      logger.info('invoke_agent job skipped because its branch is no longer waiting', {
        instanceId: instance.id, stepInstanceId: payload.stepInstanceId,
      })
      return
    }
  } else if (instance.status !== 'PAUSED') {
    // Parking transaction has not committed yet; retry before running the agent.
    throw new Error(
      `invoke_agent: instance ${payload.workflowInstanceId} not parked yet (status=${instance.status}); retrying`
    )
  }

  let bridge: AgentWorkflowBridgeLike
  try {
    bridge = container.resolve<AgentWorkflowBridgeLike>('agentWorkflowBridge')
  } catch {
    throw new Error('[internal] agent_orchestrator not installed (agentWorkflowBridge unavailable)')
  }

  const triggerPrincipal = isUnattendedWorkflowInitiator(payload.userId)
  const deferrable = !triggerPrincipal && canRecordDeferredEnvelope(em)
  if (deferrable) {
    const recorded = await writeInvokingEnvelope(em, payload)
    if (!recorded) {
      logger.info('invoke_agent job skipped — this step attempt resolved before the agent started', {
        workflowInstanceId: payload.workflowInstanceId,
        stepInstanceId: payload.stepInstanceId,
        stepId: payload.stepId,
      })
      return
    }
  }

  let outcome: InvokeAgentBridgeOutcome
  try {
    if (triggerPrincipal) throw await createInvokeAgentTriggerGrantError()
    outcome = await bridge.invokeAgentForWorkflow({
      agentId: payload.agentId,
      input: payload.input,
      onResult: payload.onResult,
      ctx: {
        tenantId: payload.tenantId,
        organizationId: payload.organizationId,
        userId: payload.userId,
        workflowInstanceId: instance.id,
        stepId: payload.stepId,
        // The step-attempt row the job was enqueued for — the invocation's own
        // identity, carried across the process boundary on the job itself.
        invocationId: payload.stepInstanceId,
        ...(payload.subject ? { subject: payload.subject } : {}),
        ...(payload.review ? { review: payload.review } : {}),
        ...(payload.callSettings ? { callSettings: payload.callSettings } : {}),
        ...(deferrable ? { deferrable: true } : {}),
      },
    })
  } catch (agentError: unknown) {
    // Transient capacity rejection (structural `retryable: true`, e.g. the
    // enterprise AgentCapacityError): the agent never ran, so rethrow and let
    // the queue's retry/backoff re-attempt instead of fail-stopping the step.
    // The terminal attempt becomes the declarative `error` outcome when this
    // step opted into outcome routing; legacy steps keep their fail-stop.
    if (isRetryableError(agentError) && attempt.attemptNumber < attempt.maxAttempts) {
      logger.warn('invoke_agent rejected by capacity; rethrowing for queue retry', {
        agentId: payload.agentId,
        workflowInstanceId: payload.workflowInstanceId,
        error: agentError instanceof Error ? agentError.message : String(agentError),
      })
      if (deferrable) await clearEnvelopeAfterOutcome(em, payload)
      throw agentError
    }
    if (deferrable && (await clearEnvelopeAfterOutcome(em, payload)) === 'absent') return
    await applyInvokeAgentOutcome(em, container, instance, payload, { ok: false, error: agentError })
    return
  }

  if (outcome.kind === 'pending') {
    if (!deferrable) {
      await applyInvokeAgentOutcome(em, container, instance, payload, {
        ok: false,
        error: new ExternalRuntimeNotDeferrableError(),
      })
      return
    }
    await recordPendingOutcome(em, payload, outcome)
    return
  }

  if (deferrable && (await clearEnvelopeAfterOutcome(em, payload)) === 'absent') return
  await applyInvokeAgentOutcome(em, container, instance, payload, { ok: true, outcome })
}

/**
 * The external run has started, so nothing past this point may make the queue
 * retry the job: a failed write is logged and reported, never rethrown. A
 * conditional update that matches nothing means a completion already resolved
 * the attempt while the bridge call was still returning.
 */
async function recordPendingOutcome(
  em: EntityManager,
  payload: WorkflowActivityJobInvokeAgent,
  outcome: { runId: string; expiresAt?: string },
): Promise<void> {
  try {
    const marked = await markEnvelopePending(
      em,
      { stepInstanceId: payload.stepInstanceId, tenantId: payload.tenantId, organizationId: payload.organizationId },
      { runId: outcome.runId, ...(outcome.expiresAt ? { expiresAt: outcome.expiresAt } : {}) },
    )
    logger.info(
      marked
        ? 'invoke_agent deferred to an external runtime; leaving instance parked'
        : 'invoke_agent deferred outcome already completed; pending update skipped',
      {
        agentId: payload.agentId,
        runId: outcome.runId,
        workflowInstanceId: payload.workflowInstanceId,
        stepInstanceId: payload.stepInstanceId,
      },
    )
  } catch (error: unknown) {
    logger.error('invoke_agent could not record the pending outcome; left parked', {
      agentId: payload.agentId,
      runId: outcome.runId,
      workflowInstanceId: payload.workflowInstanceId,
      err: error,
    })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.invoke_agent_pending_record_failed' })
  }
}

/**
 * Whoever removes the envelope owns the outcome. `absent` means a deferred
 * completion already claimed this attempt, so the worker must not apply a
 * second outcome to it; a failed clear keeps the worker's pre-deferral
 * behaviour and applies the outcome.
 */
async function clearEnvelopeAfterOutcome(
  em: EntityManager,
  payload: WorkflowActivityJobInvokeAgent,
): Promise<'removed' | 'absent' | 'unknown'> {
  try {
    const removed = await removeEnvelope(em, {
      stepInstanceId: payload.stepInstanceId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })
    if (!removed) {
      logger.info('invoke_agent outcome dropped — a deferred completion already resolved this attempt', {
        agentId: payload.agentId,
        workflowInstanceId: payload.workflowInstanceId,
        stepInstanceId: payload.stepInstanceId,
      })
      return 'absent'
    }
    return 'removed'
  } catch (error: unknown) {
    logger.error('invoke_agent could not clear the deferred envelope', {
      agentId: payload.agentId,
      workflowInstanceId: payload.workflowInstanceId,
      err: error,
    })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.invoke_agent_envelope_clear_failed' })
    return 'unknown'
  }
}

export type InvokeAgentBridgeOutcome = Awaited<ReturnType<AgentWorkflowBridgeLike['invokeAgentForWorkflow']>>

export type InvokeAgentTerminalOutcome = Exclude<InvokeAgentBridgeOutcome, { kind: 'pending' }>

export type InvokeAgentOutcomeOrError =
  | { ok: true; outcome: InvokeAgentTerminalOutcome }
  | { ok: false; error: unknown }

export type InvokeAgentOutcomeApplication = 'resumed' | 'parked' | 'failed'

/**
 * Everything an INVOKE_AGENT resolution does once the agent's outcome is known:
 * outcome routing, fail-stop, `user_task` parking and the mapped resume. Shared
 * by the activity worker and by any later completion of the same step attempt,
 * so both resolve a step through one code path.
 */
export async function applyInvokeAgentOutcome(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  payload: WorkflowActivityJobInvokeAgent,
  outcomeOrError: InvokeAgentOutcomeOrError,
): Promise<InvokeAgentOutcomeApplication> {
  if (!outcomeOrError.ok) {
    const agentError = outcomeOrError.error
    // Guardrail escalation (spec 7.3). A guardrail `block` is a GOVERNANCE
    // outcome, not an infra failure: when the step wired the `guardrailBlocked`
    // handle, resume it down that route (typically → a review task carrying the
    // guardrail evidence REFERENCE — never the evidence blob, which stays on the
    // AgentGuardrailCheck row). A step that wired no such route keeps the
    // fail-stop below byte-for-byte, so nothing changes until an author opts in.
    if (isGuardrailBlockedError(agentError)) {
      const routed = await resumeInvokeAgentWithGuardrailBlock(em, container, instance, payload, agentError)
      if (routed) return 'resumed'
    } else {
      const routed = await resumeInvokeAgentWithError(em, container, instance, payload, agentError)
      if (routed) return 'resumed'
    }

    // Fail-stop: an INVOKE_AGENT step whose agent cannot produce an outcome
    // (unknown agent id, run error, an unwired guardrail block) must HALT the
    // instance, not
    // silently retry the job forever while the step stays parked. Mark the parked
    // step + instance FAILED so progression stops and the failure is visible, and
    // do NOT rethrow — a retry would never succeed and would re-run any partial
    // agent work. (A genuine human-review pause is the `user_task` branch below,
    // which is unaffected.)
    await failInvokeAgentStep(em, container, instance, payload, agentError)
    return 'failed'
  }

  const { outcome } = outcomeOrError

  // user_task: leave the step parked — agent_orchestrator's human dispose path
  // fires the same proposal-ready signal to resume it (unchanged behavior).
  if (outcome.kind === 'user_task') {
    logger.info('invoke_agent routed to human; leaving instance parked', {
      agentId: payload.agentId,
      proposalId: outcome.proposalId,
      workflowInstanceId: payload.workflowInstanceId,
    })
    return 'parked'
  }

  // research / auto_approved: resume the parked step by firing the signal. The
  // payload is merged into workflow context (top-level), mirroring the prior
  // inline-resolution behavior so the outgoing transition can branch. When the
  // activity declared an outputMapping, route the result into the chosen keys;
  // otherwise fall back to the legacy fixed-key payload.
  // `auto_approved` and `none_proposed` both carry a proposal; `researcher`
  // carries agent data and `artifact` carries a file list. Narrowed explicitly
  // rather than through a boolean, which the discriminated union does not follow.
  const proposalOutcome =
    outcome.kind === 'auto_approved' || outcome.kind === 'none_proposed' ? outcome : null
  const mappedPayload = mapAgentResultToContext(
    {
      kind: outcome.kind,
      agentId: payload.agentId,
      proposalId: proposalOutcome?.proposalId,
      proposalPayload: proposalOutcome?.payload,
      data: outcome.kind === 'research' ? outcome.data : undefined,
      artifacts: outcome.kind === 'artifact' ? outcome.artifacts : undefined,
    },
    payload.outputMapping
  )
  const signalPayload =
    mappedPayload ??
    (proposalOutcome
      ? {
          disposition: proposalOutcome.kind,
          agentId: payload.agentId,
          agentProposalId: proposalOutcome.proposalId,
          proposalPayload: proposalOutcome.payload,
        }
      : {
          disposition: 'researcher',
          agentId: payload.agentId,
          [`${payload.stepId}_agent`]:
            outcome.kind === 'research'
              ? outcome.data
              : outcome.kind === 'artifact'
                ? { artifacts: outcome.artifacts, summary: outcome.summary }
                : undefined,
        })

  try {
    const { sendSignal } = await import('./signal-handler')
    await sendSignal(em, container, {
      instanceId: payload.workflowInstanceId,
      signalName: payload.signalName,
      ...(instance.status === 'FORKED' ? { expectedStepId: payload.stepId } : {}),
      payload: signalPayload,
      // `none_proposed` and `artifact` both take the researcher handle — the agent
      // reported something rather than deciding something, which is what that
      // route means.
      agentOutcome: outcome.kind === 'auto_approved' ? 'approved' : 'researcher',
      agentProposalId: proposalOutcome?.proposalId,
      userId: payload.userId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })
    return 'resumed'
  } catch (resumeError: unknown) {
    // The agent already ran (and, for auto_approved, its effector already
    // executed). Re-running on retry would double-execute, so do NOT rethrow:
    // log and leave the instance parked (resumable via a manual signal).
    logger.error('invoke_agent ran but resume failed; left parked', {
      agentId: payload.agentId,
      workflowInstanceId: payload.workflowInstanceId,
      error: resumeError instanceof Error ? resumeError.message : String(resumeError),
    })
    reportErrorSafely(resumeError, {
      module: 'workflows',
      code: 'workflows.invoke_agent_resume_failed',
    })
    return 'parked'
  }
}

/**
 * Resume a parent instance parked on a SUB_WORKFLOW step after its child reached
 * a terminal state. Modelled on `handleInvokeAgentJob`:
 *
 * Idempotency / ordering guards (mirror handleInvokeAgentJob):
 *   - parent not found → throw (parking txn may not be visible yet; retry)
 *   - parent.currentStepId !== parentStepId → already advanced or never parked
 *     here (synchronous fast path) → skip (no retry)
 *   - parent.status !== 'PAUSED' → not parked yet → throw (retry)
 *
 * A COMPLETED child maps its output (shared mapSubWorkflowOutput helper) and
 * resumes via `sendSignal`. A FAILED child fails the parent. Once the resume work
 * has run, a resume failure is logged rather than rethrown so a retry cannot
 * double-execute side effects.
 */
export async function resumeParentAfterSubWorkflow(
  em: EntityManager,
  container: AwilixContainer,
  payload: WorkflowActivityJobResumeSubWorkflowParent
): Promise<void> {
  const { parentInstanceId, parentStepId, parentStepInstanceId, childInstanceId, childStatus, tenantId, organizationId } =
    payload

  if (
    !isSubWorkflowUuid(parentInstanceId) ||
    !isSubWorkflowUuid(parentStepInstanceId) ||
    !isSubWorkflowUuid(childInstanceId) ||
    typeof parentStepId !== 'string' ||
    parentStepId.trim().length === 0
  ) {
    logger.warn('resume_subworkflow_parent skipped — malformed parent or child identifiers', {
      parentInstanceId,
      parentStepId,
      parentStepInstanceId,
      childInstanceId,
    })
    return
  }

  const parent = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowInstance,
    {
      id: parentInstanceId,
      tenantId,
      organizationId,
    },
    undefined,
    { tenantId, organizationId },
  )
  if (!parent) {
    // The parking transaction may not be visible yet — retry.
    throw new Error(`Parent workflow instance ${parentInstanceId} not found for resume_subworkflow_parent job`)
  }

  if (isRunClosedToUserTasks(parent.status)) {
    logger.info(
      'resume_subworkflow_parent skipped — parent is already in a terminal or compensating status',
      { parentInstanceId, status: parent.status, parentStepId, childInstanceId },
    )
    return
  }

  // Verify that the waiting parent step is an active SUB_WORKFLOW step instance
  // matching `parentStepInstanceId` and that it actually launched `childInstanceId`.
  // Check parent status / step alignment supporting BOTH single-token PAUSED
  // parents and FORKED parents whose parallel branch parked on SUB_WORKFLOW.
  if (parent.status !== 'FORKED') {
    if (parent.currentStepId !== parentStepId) {
      logger.info(
        'resume_subworkflow_parent skipped — parent is on a different step (already resolved or synchronous fast path)',
        { parentInstanceId, currentStepId: parent.currentStepId, parentStepId },
      )
      return
    }
    if (parent.status !== 'PAUSED') {
      // Parking transaction has not committed yet; retry before resuming.
      throw new Error(
        `resume_subworkflow_parent: parent ${parentInstanceId} not parked yet (status=${parent.status}); retrying`
      )
    }
  }

  const activeStep = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    StepInstance,
    {
      id: parentStepInstanceId,
      workflowInstanceId: parentInstanceId,
      stepId: parentStepId,
      stepType: 'SUB_WORKFLOW',
      status: 'ACTIVE',
      tenantId,
      organizationId,
    },
    undefined,
    { tenantId, organizationId },
  )
  if (!activeStep) {
    logger.warn(
      'resume_subworkflow_parent skipped — no matching active SUB_WORKFLOW step instance',
      { parentInstanceId, parentStepId, parentStepInstanceId, childInstanceId },
    )
    return
  }

  let parentBranch: WorkflowBranchInstance | null = null
  if (parent.status === 'FORKED') {
    if (!activeStep.branchInstanceId) {
      logger.warn('resume_subworkflow_parent skipped — FORKED parent step has no branchInstanceId', {
        parentInstanceId,
        parentStepId,
        parentStepInstanceId,
      })
      return
    }
    parentBranch = await em.findOne(WorkflowBranchInstance, {
      id: activeStep.branchInstanceId,
      workflowInstanceId: parentInstanceId,
      tenantId,
      organizationId,
    })
    if (!parentBranch || parentBranch.currentStepId !== parentStepId) {
      logger.info('resume_subworkflow_parent skipped — branch already moved off sub-workflow step', {
        parentInstanceId,
        branchInstanceId: activeStep.branchInstanceId,
        parentStepId,
      })
      return
    }
    if (parentBranch.status !== 'PAUSED') {
      throw new Error(
        `resume_subworkflow_parent: branch ${parentBranch.id} not parked yet (status=${parentBranch.status}); retrying`
      )
    }
  }

  const startedEvent = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowEvent,
    {
      workflowInstanceId: parentInstanceId,
      stepInstanceId: activeStep.id,
      eventType: 'SUB_WORKFLOW_STARTED',
      tenantId,
      organizationId,
    },
    { orderBy: { occurredAt: 'DESC', id: 'DESC' } },
    { tenantId, organizationId },
  )
  const expectedChildInstanceId =
    typeof startedEvent?.eventData?.childInstanceId === 'string'
      ? startedEvent.eventData.childInstanceId
      : null
  if (!expectedChildInstanceId || expectedChildInstanceId !== childInstanceId) {
    logger.warn(
      'resume_subworkflow_parent skipped — child instance does not match the sub-workflow started by this step',
      {
        parentInstanceId,
        parentStepId,
        parentStepInstanceId,
        childInstanceId,
        expectedChildInstanceId,
      },
    )
    return
  }

  const { completeWorkflow } = await import('./workflow-executor')

  const failParent = async (
    error: string,
    failureEventData: Record<string, unknown>,
  ): Promise<void> => {
    const transactionalEm = em as EntityManager & {
      isInTransaction?: () => boolean
      transactional?: <T>(cb: (trx: EntityManager) => Promise<T>) => Promise<T>
    }
    const run = async (trx: EntityManager): Promise<void> => {
      const lockedParent = await findOneWithDecryption(
        trx as PostgreSqlEntityManager,
        WorkflowInstance,
        { id: parentInstanceId, tenantId, organizationId },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        { tenantId, organizationId },
      )
      if (!lockedParent) {
        logger.info(
          'resume_subworkflow_parent fail skipped — parent instance not found',
          { parentInstanceId, parentStepId, childInstanceId },
        )
        return
      }
      if (parentBranch) {
        if (lockedParent.status !== 'FORKED') {
          logger.info(
            'resume_subworkflow_parent fail skipped — parent is no longer FORKED',
            { parentInstanceId, parentStepId, status: lockedParent.status, childInstanceId },
          )
          return
        }
      } else if (lockedParent.currentStepId !== parentStepId || lockedParent.status !== 'PAUSED') {
        logger.info(
          'resume_subworkflow_parent fail skipped — parent is no longer paused on the SUB_WORKFLOW step',
          {
            parentInstanceId,
            parentStepId,
            status: lockedParent.status,
            currentStepId: lockedParent.currentStepId,
            childInstanceId,
          },
        )
        return
      }

      let lockedBranch: WorkflowBranchInstance | null = null
      if (parentBranch) {
        lockedBranch = await trx.findOne(
          WorkflowBranchInstance,
          {
            id: parentBranch.id,
            workflowInstanceId: parentInstanceId,
            tenantId,
            organizationId,
          },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        )
        if (!lockedBranch || lockedBranch.currentStepId !== parentStepId || lockedBranch.status !== 'PAUSED') {
          logger.info(
            'resume_subworkflow_parent fail skipped — branch is no longer paused on the SUB_WORKFLOW step',
            {
              parentInstanceId,
              branchInstanceId: parentBranch.id,
              parentStepId,
              status: lockedBranch?.status ?? null,
              currentStepId: lockedBranch?.currentStepId ?? null,
              childInstanceId,
            },
          )
          return
        }
      }

      const lockedStep = await trx.findOne(
        StepInstance,
        {
          id: parentStepInstanceId,
          workflowInstanceId: parentInstanceId,
          stepId: parentStepId,
          stepType: 'SUB_WORKFLOW',
          status: 'ACTIVE',
          tenantId,
          organizationId,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      if (!lockedStep) {
        logger.info(
          'resume_subworkflow_parent fail skipped — SUB_WORKFLOW step instance is no longer active',
          { parentInstanceId, parentStepId, parentStepInstanceId, childInstanceId },
        )
        return
      }

      await logWorkflowEvent(trx, {
        workflowInstanceId: parentInstanceId,
        stepInstanceId: parentStepInstanceId,
        ...(lockedBranch ? { branchInstanceId: lockedBranch.id } : {}),
        eventType: 'SUB_WORKFLOW_FAILED',
        eventData: failureEventData,
        tenantId,
        organizationId,
      })

      const now = new Date()
      lockedStep.status = 'FAILED'
      lockedStep.errorData = { error }
      lockedStep.exitedAt = now
      lockedStep.updatedAt = now
      if (lockedBranch) {
        lockedBranch.status = 'FAILED'
        lockedBranch.errorMessage = error
        lockedBranch.updatedAt = now
      }
      await trx.flush()
      await emitStepChanged(trx, lockedStep, { previousStatus: 'ACTIVE' })

      if (lockedBranch) {
        const { cancelSiblings } = await import('./parallel-handler')
        if (typeof cancelSiblings === 'function') {
          await cancelSiblings(trx, lockedParent, lockedBranch)
        }
      }

      await completeWorkflow(trx, container, parentInstanceId, 'FAILED', { error })
    }

    if (typeof transactionalEm.isInTransaction === 'function' && transactionalEm.isInTransaction()) {
      await run(em)
      return
    }
    if (typeof transactionalEm.transactional === 'function') {
      await transactionalEm.transactional(run)
      return
    }
    await run(em)
  }

  if (childStatus === 'FAILED') {
    const message = `Sub-workflow child ${childInstanceId} failed`
    await failParent(message, { childInstanceId, error: message })
    return
  }

  // COMPLETED child: map its output against the SUB_WORKFLOW step's outputMapping
  // and the child's declared io output ports.
  const { findWorkflowDefinition, findDefinitionForInstance } = await import('./find-definition')
  const parentDefinition = await findDefinitionForInstance(em, parent)
  const stepDef = parentDefinition?.definition.steps.find((s: any) => s.stepId === parentStepId)
  const { subWorkflowId, outputMapping, version } = (stepDef?.config || {}) as {
    subWorkflowId?: string
    outputMapping?: Record<string, string>
    version?: number
  }

  const childInstance = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowInstance,
    {
      id: childInstanceId,
      tenantId,
      organizationId,
    },
    undefined,
    { tenantId, organizationId },
  )
  if (!childInstance) {
    throw new Error(`Child workflow instance ${childInstanceId} not found for resume_subworkflow_parent job`)
  }

  const childDefinition = subWorkflowId
    ? await findWorkflowDefinition(em, { workflowId: subWorkflowId, version, tenantId, organizationId })
    : null
  const ioContract = (childDefinition?.definition as { io?: WorkflowIoContract } | undefined)?.io

  const { mapSubWorkflowOutput } = await import('./step-handler')
  const mapped = mapSubWorkflowOutput(childInstance.context || {}, outputMapping || {}, ioContract)

  if (mapped.error) {
    await failParent(mapped.error, { childInstanceId, reason: 'OUTPUT_VALIDATION', error: mapped.error })
    return
  }

  const outputData = mapped.outputData

  await logWorkflowEvent(em, {
    workflowInstanceId: parentInstanceId,
    stepInstanceId: parentStepInstanceId,
    eventType: 'SUB_WORKFLOW_COMPLETED',
    eventData: { childInstanceId, outputData },
    tenantId,
    organizationId,
  })

  // Resume the parent via sendSignal: merges outputData into context, exits the
  // active SUB_WORKFLOW step, runs the auto transition out of it, and resumes
  // executeWorkflow(parent). After this side-effecting work, a failure is logged
  // rather than rethrown to avoid double-execution on retry.
  try {
    const { sendSignal } = await import('./signal-handler')
    await sendSignal(em, container, {
      instanceId: parentInstanceId,
      signalName: SUB_WORKFLOW_SIGNAL_NAME,
      ...(parentBranch ? { expectedStepId: parentStepId } : {}),
      payload: outputData,
      userId: payload.userId,
      tenantId,
      organizationId,
    })
  } catch (resumeError: unknown) {
    logger.error('resume_subworkflow_parent: child completed but resuming parent failed; left parked', {
      childInstanceId,
      parentInstanceId,
      error: resumeError instanceof Error ? resumeError.message : String(resumeError),
    })
    reportErrorSafely(resumeError, {
      module: 'workflows',
      code: 'workflows.sub_workflow_parent_resume_failed',
    })
  }
}

/**
 * Resume a parked agent step through declarative outcome handling.
 *
 * Returns false — leaving the caller's legacy fail-stop to run — when the step
 * declares no outcome routing at all. Once a step opts in, an unwired outcome
 * is still resumed so the executor can apply the inherited error directive.
 */
async function resumeInvokeAgentWithOutcome(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  payload: WorkflowActivityJobInvokeAgent,
  outcome: AgentOutcomeKind,
  contextPayload: Record<string, unknown>,
): Promise<boolean> {
  let definition: { definition?: OutcomeRoutingDefinitionLike } | null = null
  try {
    const { findDefinitionForInstance } = await import('./find-definition')
    definition = await findDefinitionForInstance(em, instance)
  } catch {
    return false
  }
  if (!definition?.definition) return false
  if (listWiredOutcomes(definition.definition, payload.stepId).length === 0) return false

  try {
    const { sendSignal } = await import('./signal-handler')
    await sendSignal(em, container, {
      instanceId: payload.workflowInstanceId,
      signalName: payload.signalName,
      ...(instance.status === 'FORKED' ? { expectedStepId: payload.stepId } : {}),
      payload: contextPayload,
      agentOutcome: outcome,
      userId: payload.userId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })
    return true
  } catch (resumeError: unknown) {
    reportErrorSafely(resumeError, { module: 'workflows', code: 'workflows.invoke_agent_outcome_routing_failed' })
    logger.error('invoke_agent outcome could not be routed; falling back to fail-stop', {
      agentId: payload.agentId,
      outcome,
      workflowInstanceId: payload.workflowInstanceId,
      error: resumeError instanceof Error ? resumeError.message : String(resumeError),
    })
    return false
  }
}

async function resumeInvokeAgentWithGuardrailBlock(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  payload: WorkflowActivityJobInvokeAgent,
  agentError: unknown,
): Promise<boolean> {
  const evidenceRef = readGuardrailBlockEvidenceRef(agentError)
  return resumeInvokeAgentWithOutcome(em, container, instance, payload, 'guardrailBlocked', {
    disposition: 'guardrail_blocked',
    agentId: payload.agentId,
    [WORKFLOW_GUARDRAIL_BLOCK_CONTEXT_KEY]: { stepId: payload.stepId, ...evidenceRef },
  })
}

async function resumeInvokeAgentWithError(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  payload: WorkflowActivityJobInvokeAgent,
  agentError: unknown,
): Promise<boolean> {
  const message = describeInvokeAgentError(agentError)
  return resumeInvokeAgentWithOutcome(em, container, instance, payload, 'error', {
    agentId: payload.agentId,
    [WORKFLOW_ERROR_CONTEXT_KEY]: buildErrorContextEntry(payload.stepId, message),
  })
}

const ATTACHMENT_STORAGE_ERROR_MARKER = Symbol.for('@open-mercato/AttachmentStorageConfigurationError')
const ATTACHMENT_STORAGE_ERROR_CODE = 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID'
const attachmentStorageErrorReasons = new Set([
  'invalid_policy',
  'partition_missing',
  'driver_missing',
  'unknown_driver',
  'invalid_config',
  'invalid_scope',
  'validator_missing',
  'validator_rejected',
  'enhancement_failed',
])

function isBrandedAttachmentStorageError(error: unknown): error is { code?: unknown; reason?: unknown } {
  // The optional agent runtime can relay this branded error without workflows loading attachments.
  return typeof error === 'object' && error !== null && ATTACHMENT_STORAGE_ERROR_MARKER in error
    && error[ATTACHMENT_STORAGE_ERROR_MARKER] === true
}

function describeInvokeAgentError(error: unknown): string {
  if (isBrandedAttachmentStorageError(error)) {
    const { code, reason } = error
    return code === ATTACHMENT_STORAGE_ERROR_CODE && typeof reason === 'string' && attachmentStorageErrorReasons.has(reason)
      ? `${code}: ${reason}`
      : ATTACHMENT_STORAGE_ERROR_CODE
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * The typed reason an agent failure carries (e.g. `agent_invoke_denied`), read
 * structurally because the agent runtime is an optional peer this module never
 * imports.
 */
function readAgentErrorCode(agentError: unknown): string | null {
  if (isBrandedAttachmentStorageError(agentError)) return ATTACHMENT_STORAGE_ERROR_CODE
  if (typeof agentError !== 'object' || agentError === null) return null
  const code = (agentError as { code?: unknown }).code
  return typeof code === 'string' && code.length > 0 ? code : null
}

async function failInvokeAgentStep(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  payload: WorkflowActivityJobInvokeAgent,
  agentError: unknown,
): Promise<void> {
  const message = describeInvokeAgentError(agentError)
  const code = readAgentErrorCode(agentError)
  logger.error('invoke_agent failed; failing instance', {
    agentId: payload.agentId,
    workflowInstanceId: payload.workflowInstanceId,
    error: message,
    ...(code ? { code } : {}),
  })
  try {
    const { StepInstance } = await import('../data/entities')
    const stepInstance = await em.findOne(StepInstance, {
      id: payload.stepInstanceId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })
    if (stepInstance && stepInstance.status === 'ACTIVE') {
      stepInstance.status = 'FAILED'
      stepInstance.errorData = { agentId: payload.agentId, error: message, ...(code ? { code } : {}) }
      stepInstance.exitedAt = new Date()
      stepInstance.outputData = stripDeferredEnvelope(stepInstance.outputData)
      await em.flush()
      await emitStepChanged(em, stepInstance, { previousStatus: 'ACTIVE' })
    }

    const { completeWorkflow } = await import('./workflow-executor')
    await completeWorkflow(em, container, payload.workflowInstanceId, 'FAILED', {
      error: `INVOKE_AGENT step ${payload.stepId} failed: ${message}`,
      details: { agentId: payload.agentId, stepId: payload.stepId, ...(code ? { code } : {}) },
    })
  } catch (failError: any) {
    logger.error('invoke_agent: could not mark instance FAILED', {
      agentId: payload.agentId,
      workflowInstanceId: payload.workflowInstanceId,
      error: failError?.message ?? String(failError),
    })
    reportErrorSafely(failError, {
      module: 'workflows',
      code: 'workflows.invoke_agent_fail_persist_failed',
    })
  }
}

/**
 * Helper to check if workflow can resume after activities complete/fail
 */
export function reportCallApiRefusal(error: CallApiRefusalError): void {
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'workflows',
      code: 'workflows.call_api_refused',
    })
  } catch (reportingError) {
    logger.warn('Failed to report CALL_API refusal', { err: reportingError })
  }
}

async function checkAndResumeWorkflow(
  em: EntityManager,
  container: AwilixContainer,
  workflowInstanceId: string,
  branchInstanceId?: string | null,
): Promise<void> {
  // Import here to avoid circular dependency
  const { resumeWorkflowAfterActivities } = await import('./workflow-executor')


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
    logger.error('Failed to resume workflow', { instanceId: workflowInstanceId, err: error })
    reportErrorSafely(error, {
      module: 'workflows',
      code: 'workflows.async_activity_resume_failed',
    })
  }
}
