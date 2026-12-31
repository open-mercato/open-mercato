/**
 * Workflows Module - Workflow Executor Service
 *
 * Main orchestrator for workflow execution. Handles workflow lifecycle:
 * - Starting workflow instances from definitions
 * - Executing workflow steps and transitions
 * - Completing workflows with final status
 * - Triggering compensation on failure
 *
 * Functional API (no classes) following Open Mercato conventions.
 */

import { EntityManager, LockMode, UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import {
  StepInstance,
  UserTask,
  WorkflowBranchInstance,
  WorkflowDefinition,
  WorkflowInstance,
  WorkflowEvent,
  type WorkflowInstanceStatus,
  type WorkflowInstanceErrorHandlerMetadata,
} from '../data/entities'
import { compensateWorkflow } from './compensation-handler'
import {
  ASYNC_ACTIVITY_OUTCOME_EVENT_TYPES,
  readPendingAsyncJobIds,
  resolveAsyncActivityWait,
} from './async-activity-wait'
import { WORKFLOW_ENGINE_VERSION, isEngineVersionSupported } from './engine-version'
import {
  hasAnySubWorkflowParentLabel,
  isSubWorkflowUuid,
  readSubWorkflowParentLinkage,
} from './sub-workflow-labels'
import {
  WORKFLOW_ERROR_CONTEXT_KEY,
  buildErrorContextEntry,
  resolveStepFailureHandling,
} from './error-routing'
import { mergeFailureDetails } from './workflow-failure-message'
import { excludeNonNormalTransitions } from './route-kinds'
import {
  WORKFLOW_AGENT_OUTCOME_CONTEXT_KEY,
  WORKFLOW_GUARDRAIL_BLOCK_CONTEXT_KEY,
  readAgentOutcomeMarker,
  resolveAgentOutcomeHandling,
  type OutcomeRoutingDefinitionLike,
  type WorkflowAgentOutcomeContextEntry,
} from './outcome-routing'
import { scheduleWorkflowErrorHandler } from './error-handler'
import { isRunClosedToUserTasks } from './instance-status'
import { resolveRunOutcome } from './run-outcome'
import { collectRunOutcomeEvidence } from './run-outcome-evidence'
import { findWorkflowDefinition, findDefinitionForInstance } from './find-definition'
import { normalizeWorkflowUserId } from './unattended-initiator'
import { resolveWorkflowDefinitionExecutionUserId } from './definition-grant'
import { reportErrorSafely } from './report-error-safely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { emitInstanceLifecycleEvent, emitInstanceParkTransition } from './instance-lifecycle-events'
import { DRY_RUN_EVENT_TYPES } from './dry-run'
import {
  DEFAULT_WORKFLOW_BUSINESS_KEY_REUSE_POLICY,
  canStartNewInstanceForBusinessKey,
  normalizeBusinessKey,
  type WorkflowBusinessKeyReusePolicy,
} from './business-key'
import { findBusinessKeyHolder } from './business-key-ownership'
import {
  STEP_THROUGH_EVENT_TYPE,
  consumeStepThroughRelease,
  isStepThroughArmed,
  shouldPauseForStepThrough,
} from './step-through'
import type {
  WorkflowActivityJobResumeSubWorkflowParent,
} from './activity-queue-types'
import type { TransitionEvaluationContext, TransitionExecutionResult } from './transition-handler'
import type { WorkflowRuleContainer } from './named-rules'

import { assertTrustedEventTriggerIdentity } from './event-trigger-identity'

const logger = createLogger('workflows')

/** Tracks EntityManagers currently inside an `executeWorkflow` transaction so nested `completeWorkflow` calls stay in-tx even on mock EMs lacking `isInTransaction()`. */
const activeExecutionTransactionDepth = new WeakMap<EntityManager, number>()

export type { WorkflowBusinessKeyReusePolicy }

// ============================================================================
// Types and Interfaces
// ============================================================================

export interface StartWorkflowOptions {
  workflowId: string
  version?: number // Default to latest enabled version
  initialContext?: Record<string, any>
  correlationKey?: string
  metadata?: {
    entityType?: string
    entityId?: string
    initiatedBy?: string
    labels?: Record<string, string>
    // Set by the workflow-level error handler when it starts a handler run, so
    // the depth guard travels with the child instance (spec 5.9).
    errorHandler?: WorkflowInstanceErrorHandlerMetadata | null
    subWorkflowAncestors?: readonly string[]
  }
  /**
   * Run this instance as a side-effect-free simulation (spec section 8.2).
   *
   * It is durable state on the row rather than a per-call argument because a
   * run outlives the call that started it: it parks on a signal, resumes from a
   * worker, is advanced by a task completion. Anything that only lived on this
   * options object would stop protecting the run the moment it suspended.
   */
  isDryRun?: boolean
  /**
   * Idempotency key: starts carrying the same key for the same `workflowId`
   * in one tenant/organization converge on one instance (#7182). Trimmed,
   * 1..255 characters, stored in plaintext — never put personal data in it.
   * Not allowed together with `isDryRun`. Absent means today's behaviour.
   */
  businessKey?: string | null
  /**
   * Whether a key may start a NEW instance after its previous run ended.
   * Defaults to `reject_duplicate`. Ignored without `businessKey`.
   */
  reusePolicy?: WorkflowBusinessKeyReusePolicy
  /** @internal Defer lifecycle publication when the caller also writes its projection in this transaction. */
  deferLifecycleEventsUntilCommit?: boolean
  tenantId: string
  organizationId: string
}

export interface StartWorkflowResult {
  instance: WorkflowInstance
  /**
   * `false` when an existing instance was returned for the business key. The
   * caller MUST NOT execute it again — it is already advancing, parked or done.
   */
  created: boolean
}

export interface ExecutionContext {
  userId?: string
  /** @internal Only advance a fresh instance during a replayable initial kickoff. */
  initialExecutionOnly?: boolean
  /**
   * @deprecated Never read, and never was. Dry-run state lives on
   * `WorkflowInstance.isDryRun` (spec section 8.2) because a per-execution flag
   * cannot survive the instance parking on a signal and resuming inside a
   * worker — which is exactly when a leak would happen. Kept as an inert field
   * for one minor per `BACKWARD_COMPATIBILITY.md`; pass `isDryRun` to
   * `startWorkflow` instead.
   */
  dryRun?: boolean
  timeout?: number
}

export interface ExecutionResult {
  status: WorkflowInstanceStatus
  currentStep: string
  context: Record<string, any>
  events: WorkflowEventSummary[]
  errors?: string[]
  /** A FAILED run's details, when the failure carries any. */
  errorDetails?: unknown
  executionTime: number
}

export interface WorkflowEventSummary {
  eventType: string
  occurredAt: Date
  data?: any
}

function resolveWorkflowExecutionUserId(
  context: ExecutionContext | undefined,
  instance: WorkflowInstance,
): string | undefined {
  return (
    normalizeWorkflowUserId(context?.userId) ??
    normalizeWorkflowUserId(instance.metadata?.initiatedBy) ??
    undefined
  )
}

/**
 * The identity this run advances under.
 *
 * A definition declaring `grantedFeatures` ALWAYS acts as its own least-
 * privilege principal, so a run started by an admin cannot silently gain the
 * admin's powers and an event-triggered run (which has no actor at all) gets a
 * real one. Everything else keeps the historic borrow-the-starting-user
 * behaviour, byte-for-byte.
 */
export async function resolveRunActorUserId(
  em: EntityManager,
  definition: WorkflowDefinition,
  context: ExecutionContext | undefined,
  instance: WorkflowInstance,
): Promise<string | undefined> {
  const fallback = resolveWorkflowExecutionUserId(context, instance)
  const actor = await resolveWorkflowDefinitionExecutionUserId(
    em as unknown as PostgreSqlEntityManager,
    definition,
    fallback,
  )
  return actor ?? undefined
}

export class WorkflowExecutionError extends Error {
  constructor(
    message: string,
    public code: string,
    public details?: any
  ) {
    super(message)
    this.name = 'WorkflowExecutionError'
  }
}

// ============================================================================
// Main Orchestration Functions
// ============================================================================

/**
 * Start a new workflow instance from a definition
 *
 * With a `businessKey` this may return an EXISTING instance; callers that need
 * to know (to avoid executing it twice) use {@link startOrReuseWorkflow}.
 *
 * @param em - Entity manager for database operations
 * @param options - Workflow start options
 * @returns Created (or, for a business key, existing) workflow instance
 * @throws WorkflowExecutionError if definition not found or validation fails
 */
export async function startWorkflow(
  em: EntityManager,
  options: StartWorkflowOptions,
  container?: WorkflowRuleContainer | null,
): Promise<WorkflowInstance> {
  const { instance } = await startOrReuseWorkflow(em, options, container)
  return instance
}

class BusinessKeyHeldByEndedInstance extends Error {
  constructor(readonly holder: WorkflowInstance) {
    super('[internal] business key held by an ended instance')
  }
}

/**
 * Start a workflow instance, or return the one that already owns `businessKey`.
 *
 * Without a key this is exactly the historic `startWorkflow`. With one, the
 * open instance holding the key is always returned; with none open, the latest
 * ended one is returned unless `reusePolicy` allows a new run after it ended.
 * Concurrent starts are arbitrated by the
 * `workflow_instances_business_key_open_uq` partial unique index, and the
 * losing start returns the winner with `created: false`.
 */
export async function startOrReuseWorkflow(
  em: EntityManager,
  options: StartWorkflowOptions,
  container?: WorkflowRuleContainer | null,
): Promise<StartWorkflowResult> {
  const {
    workflowId,
    version,
    initialContext = {},
    correlationKey,
    metadata,
    isDryRun = false,
    reusePolicy = DEFAULT_WORKFLOW_BUSINESS_KEY_REUSE_POLICY,
    tenantId,
    organizationId,
  } = options

  const normalizedKey = normalizeBusinessKey(options.businessKey)
  if (!normalizedKey.ok) {
    throw new WorkflowExecutionError(
      normalizedKey.reason === 'empty'
        ? 'Business key must not be empty'
        : 'Business key must be at most 255 characters',
      'INVALID_BUSINESS_KEY',
      { workflowId, reason: normalizedKey.reason }
    )
  }
  const businessKey = normalizedKey.businessKey
  if (businessKey && isDryRun) {
    throw new WorkflowExecutionError(
      'A dry run cannot carry a business key',
      'INVALID_BUSINESS_KEY',
      { workflowId, reason: 'dryRun' }
    )
  }

  const businessKeyScope = businessKey
    ? { tenantId, organizationId, workflowId, businessKey }
    : null

  // Idempotency comes before definition validation: a redelivered start must
  // get its instance back even if the definition was disabled since.
  if (businessKeyScope) {
    const existing = await findBusinessKeyHolder(em, businessKeyScope)
    if (existing && !canStartNewInstanceForBusinessKey(reusePolicy, existing.status)) {
      return { instance: existing, created: false }
    }
  }

  // Find workflow definition
  const definition = await findWorkflowDefinition(em, {
    workflowId,
    version,
    tenantId,
    organizationId,
  })

  if (!definition) {
    throw new WorkflowExecutionError(
      `Workflow definition not found: ${workflowId}${version ? ` v${version}` : ''}`,
      'DEFINITION_NOT_FOUND',
      { workflowId, version }
    )
  }

  if (!definition.enabled) {
    throw new WorkflowExecutionError(
      `Workflow definition is disabled: ${workflowId}`,
      'DEFINITION_DISABLED',
      { workflowId, version: definition.version }
    )
  }

  // Forward-compatibility guard: a definition authored against a newer engine
  // is refused outright rather than executed with unknown step types treated
  // as no-ops (spec section 5.8).
  const minEngineVersion = definition.metadata?.minEngineVersion
  if (!isEngineVersionSupported(minEngineVersion)) {
    throw new WorkflowExecutionError(
      `Workflow definition requires engine version ${minEngineVersion}, this engine is version ${WORKFLOW_ENGINE_VERSION}`,
      'ENGINE_VERSION_TOO_OLD',
      { workflowId, version: definition.version, minEngineVersion, engineVersion: WORKFLOW_ENGINE_VERSION }
    )
  }

  // Validate definition has required steps
  const { steps, transitions } = definition.definition
  if (!steps || steps.length < 2) {
    throw new WorkflowExecutionError(
      'Workflow definition must have at least START and END steps',
      'INVALID_DEFINITION',
      { workflowId, stepsCount: steps?.length || 0 }
    )
  }

  if (!transitions || transitions.length < 1) {
    throw new WorkflowExecutionError(
      'Workflow definition must have at least one transition',
      'INVALID_DEFINITION',
      { workflowId, transitionsCount: transitions?.length || 0 }
    )
  }

  // Find START step
  const startStep = steps.find((s: any) => s.stepType === 'START')
  if (!startStep) {
    throw new WorkflowExecutionError(
      'Workflow definition must have a START step',
      'INVALID_DEFINITION',
      { workflowId }
    )
  }

  // Validate START step pre-conditions if defined
  if (startStep.preConditions && startStep.preConditions.length > 0) {
    const { validateWorkflowStart } = await import('./start-validator')

    const validationResult = await validateWorkflowStart(em, {
      workflowId,
      version: definition.version,
      context: initialContext,
      tenantId,
      organizationId,
    }, { container, skipActions: isDryRun })

    if (!validationResult.canStart) {
      throw new WorkflowExecutionError(
        `Workflow start pre-conditions failed: ${validationResult.errors.map(e => e.message).join('; ')}`,
        'START_PRE_CONDITIONS_FAILED',
        {
          workflowId,
          errors: validationResult.errors,
          validatedRules: validationResult.validatedRules,
        }
      )
    }
  }

  // Create workflow instance
  const now = new Date()
  const instanceData = {
    definitionId: definition.id,
    workflowId: definition.workflowId,
    version: definition.version,
    status: 'RUNNING' as const,
    currentStepId: startStep.stepId,
    context: initialContext,
    correlationKey,
    ...(businessKey ? { businessKey } : {}),
    metadata,
    startedAt: now,
    retryCount: 0,
    isDryRun,
    tenantId,
    organizationId,
    createdAt: now,
    updatedAt: now,
  }

  let instance: WorkflowInstance
  if (!businessKeyScope) {
    instance = em.create(WorkflowInstance, instanceData)
    await em.persist(instance).flush()
  } else {
    // A nested transaction is a SAVEPOINT when the caller already holds one,
    // so the unique violation a concurrent winner causes rolls back only this
    // insert and never poisons the caller's transaction.
    //
    // The partial unique index only arbitrates OPEN holders. A concurrent start
    // that inserted and already ended between our pre-check and our insert is
    // caught by re-reading the key after the insert: under READ COMMITTED that
    // read sees every holder committed before our insert, so a holder the
    // policy refuses to start past rolls our row back and is returned instead.
    try {
      instance = await em.transactional(async (trx) => {
        const created = trx.create(WorkflowInstance, instanceData)
        await trx.persist(created).flush()
        const holder = await findBusinessKeyHolder(trx, businessKeyScope, created.id)
        if (holder && !canStartNewInstanceForBusinessKey(reusePolicy, holder.status)) {
          throw new BusinessKeyHeldByEndedInstance(holder)
        }
        return created
      })
    } catch (error) {
      if (error instanceof BusinessKeyHeldByEndedInstance) {
        return { instance: error.holder, created: false }
      }
      if (!(error instanceof UniqueConstraintViolationException)) throw error
      const winner = await findBusinessKeyHolder(em, businessKeyScope)
      if (!winner) throw error
      return { instance: winner, created: false }
    }
  }

  // Log WORKFLOW_STARTED event
  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: 'WORKFLOW_STARTED',
    eventData: {
      workflowId: instance.workflowId,
      version: instance.version,
      startStepId: startStep.stepId,
      initialContext,
      metadata,
    },
    userId: metadata?.initiatedBy,
    tenantId,
    organizationId,
  })

  if (isDryRun) {
    await logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      eventType: DRY_RUN_EVENT_TYPES.started,
      eventData: { workflowId: instance.workflowId, version: instance.version },
      userId: metadata?.initiatedBy,
      tenantId,
      organizationId,
    })
  }

  const emitStart = async () => {
    await emitInstanceLifecycleEvent(instance, 'workflows.instance.created')
    await emitInstanceLifecycleEvent(instance, 'workflows.instance.started')
  }
  if (options.deferLifecycleEventsUntilCommit) {
    await deferAfterTransactionCommit(em as PostgreSqlEntityManager, emitStart)
  } else {
    await emitStart()
  }

  return { instance, created: true }
}

/**
 * Execute a workflow instance
 *
 * Main execution loop that processes steps and transitions until:
 * - Workflow completes (reaches END step)
 * - Workflow waits (USER_TASK, SIGNAL, TIMER)
 * - Workflow fails (error occurs)
 * - Timeout is reached
 *
 * @param em - Entity manager
 * @param container - DI container (for activity execution and other services)
 * @param instanceId - Workflow instance ID
 * @param context - Execution context (userId, dryRun, timeout)
 * @returns Execution result with status and events
 */
export async function executeWorkflow(
  em: EntityManager,
  container: AwilixContainer,
  instanceId: string,
  context?: ExecutionContext
): Promise<ExecutionResult> {
  const startTime = Date.now()
  const transactionalEm = em as EntityManager & {
    transactional?: <TResult>(
      callback: (trx: EntityManager) => Promise<TResult>,
    ) => Promise<TResult>
  }

  const runExecution = async (trx: EntityManager): Promise<ExecutionResult> => {
    const events: WorkflowEventSummary[] = []
    const errors: string[] = []

    try {
      const instance = await getWorkflowInstanceForExecution(trx, instanceId, { refresh: true })
      if (!instance) {
        throw new WorkflowExecutionError(
          `Workflow instance not found: ${instanceId}`,
          'INSTANCE_NOT_FOUND',
          { instanceId }
        )
      }

      const skipInitialExecution = () => ({
        status: instance.status,
        currentStep: instance.currentStepId,
        context: instance.context,
        events,
        executionTime: Date.now() - startTime,
      })
      if (context?.initialExecutionOnly && (instance.status !== 'RUNNING' || instance.metadata?.initialExecutionStarted)) {
        return skipInitialExecution()
      }

      if (instance.status === 'COMPLETED' || instance.status === 'FAILED' || instance.status === 'COMPENSATED') {
        return {
          status: instance.status,
          currentStep: instance.currentStepId,
          context: instance.context,
          events: [],
          executionTime: 0,
        }
      }

      if (instance.status === 'CANCELLED') {
        throw new WorkflowExecutionError(
          'Cannot execute cancelled workflow',
          'WORKFLOW_CANCELLED',
          { instanceId, status: instance.status }
        )
      }

      assertTrustedEventTriggerIdentity(instance)

      const definition = await findDefinitionForInstance(trx, instance)

      if (!definition) {
        throw new WorkflowExecutionError(
          `Workflow definition not found: ${instance.definitionId}`,
          'DEFINITION_NOT_FOUND',
          { definitionId: instance.definitionId }
        )
      }

      if (context?.initialExecutionOnly) {
        const startStep = definition.definition.steps.find((step) => step.stepType === 'START')
        if (!startStep || instance.currentStepId !== startStep.stepId) return skipInitialExecution()
        instance.metadata = { ...instance.metadata, initialExecutionStarted: true }
        await trx.flush()
      }

      const maxIterations = 100
      let iterations = 0
      const executionUserId = await resolveRunActorUserId(trx, definition, context, instance)

      while (iterations < maxIterations) {
        iterations++

        const currentInstance = await getWorkflowInstanceForExecution(trx, instanceId, { refresh: iterations > 1 })
        if (!currentInstance) {
          throw new WorkflowExecutionError(
            'Instance not found during execution',
            'INSTANCE_NOT_FOUND',
            { instanceId }
          )
        }

        // Parallel execution: while the instance is FORKED, drive the branches.
        if (currentInstance.status === 'FORKED') {
          const { advanceBranches } = await import('./parallel-handler')
          const branchResult = await advanceBranches(trx, container, currentInstance, definition, {
            userId: executionUserId,
          })

          if (branchResult.outcome === 'joined') {
            // Instance resumed at the post-join step; continue single-token.
            continue
          }

          if (branchResult.outcome === 'failed') {
            errors.push(branchResult.error || 'Parallel branch failed')
            await completeWorkflow(trx, container, instanceId, 'FAILED', {
              error: branchResult.error || 'Parallel branch failed',
              details: branchResult.details,
            })
            return {
              status: 'FAILED',
              currentStep: currentInstance.currentStepId,
              context: currentInstance.context,
              events,
              errors,
              ...(branchResult.details !== undefined ? { errorDetails: branchResult.details } : {}),
              executionTime: Date.now() - startTime,
            }
          }

          // 'waiting' — all branches paused for external resume (task/signal/timer/async).
          return {
            status: 'RUNNING',
            currentStep: currentInstance.currentStepId,
            context: currentInstance.context,
            events,
            executionTime: Date.now() - startTime,
          }
        }

        // Defense in depth: a prior step parked the instance (e.g. an
        // INVOKE_AGENT AUTOMATED step set PAUSED, or a transition set
        // WAITING_FOR_ACTIVITIES). Every resume path (sendSignal,
        // resumeWorkflowAfterActivities) flips status back to RUNNING before
        // re-entering, so a PAUSED/WAITING_FOR_ACTIVITIES status here means an
        // external completion is still pending — stop advancing.
        if (currentInstance.status === 'PAUSED' || currentInstance.status === 'WAITING_FOR_ACTIVITIES') {
          return {
            status: 'RUNNING',
            currentStep: currentInstance.currentStepId,
            context: currentInstance.context,
            events,
            executionTime: Date.now() - startTime,
          }
        }

        const currentStep = definition.definition.steps.find(
          (s: any) => s.stepId === currentInstance.currentStepId
        )

        // Step-through (spec section 8.2). An instance-level PAUSED between
        // steps — no new instance status and no new step status, so the state
        // machines are untouched. The marker is a RELEASE TOKEN for exactly one
        // step id, so replaying this loop after a crash cannot run a step the
        // author never released, and a double Continue cannot run two.
        if (
          shouldPauseForStepThrough(
            currentInstance,
            currentInstance.currentStepId,
            currentStep?.stepType
          )
        ) {
          await pauseForStepThrough(trx, currentInstance)
          events.push({
            eventType: STEP_THROUGH_EVENT_TYPE,
            occurredAt: new Date(),
            data: { stepId: currentInstance.currentStepId },
          })
          return {
            status: 'RUNNING',
            currentStep: currentInstance.currentStepId,
            context: currentInstance.context,
            events,
            executionTime: Date.now() - startTime,
          }
        }

        if (isStepThroughArmed(currentInstance)) {
          // The released step is about to run: burn the token now so the cursor
          // landing on the NEXT step pauses, whatever route it takes.
          currentInstance.metadata = {
            ...(currentInstance.metadata || {}),
            stepThrough: consumeStepThroughRelease(),
          }
          currentInstance.updatedAt = new Date()
          await trx.flush()
        }

        if (currentStep?.stepType === 'END') {
          await completeWorkflow(trx, container, instanceId, 'COMPLETED')
          events.push({
            eventType: 'WORKFLOW_COMPLETED',
            occurredAt: new Date(),
          })

          return {
            status: 'COMPLETED',
            currentStep: currentInstance.currentStepId,
            context: currentInstance.context,
            events,
            executionTime: Date.now() - startTime,
          }
        }

        if (
          currentStep?.stepType === 'USER_TASK' ||
          currentStep?.stepType === 'WAIT_FOR_SIGNAL' ||
          currentStep?.stepType === 'WAIT_FOR_TIMER'
        ) {
          return {
            status: 'RUNNING',
            currentStep: currentInstance.currentStepId,
            context: currentInstance.context,
            events,
            executionTime: Date.now() - startTime,
          }
        }

        // Outcome routing (spec 7.2). An agent step that resolved a disposition
        // leaves an engine-owned marker; a wired outcome route is followed
        // declaratively instead of via a condition matching a context string.
        // `default` — the marker's absence, or a step that wired no outcome at
        // all — falls straight through to the normal routing below, which is the
        // whole of the backward-compatibility guarantee.
        const outcomeMarker = readAgentOutcomeMarker(
          currentInstance.context,
          currentInstance.currentStepId ?? '',
        )
        if (outcomeMarker) {
          const dispatched = await dispatchAgentOutcome(
            trx,
            container,
            currentInstance,
            definition.definition,
            outcomeMarker,
            { workflowContext: currentInstance.context, userId: executionUserId },
          )
          if (dispatched.kind === 'routed') {
            events.push({
              eventType: 'OUTCOME_ROUTED',
              occurredAt: new Date(),
              data: {
                stepId: outcomeMarker.stepId,
                outcome: outcomeMarker.outcome,
                toStepId: dispatched.toStepId,
                transitionId: dispatched.transitionId,
              },
            })
            continue
          }
          if (dispatched.kind === 'failed') {
            errors.push(dispatched.error)
            events.push({
              eventType: 'OUTCOME_UNHANDLED',
              occurredAt: new Date(),
              data: { stepId: outcomeMarker.stepId, outcome: outcomeMarker.outcome },
            })
            await completeWorkflow(trx, container, instanceId, 'FAILED', { error: dispatched.error })
            return {
              status: 'FAILED',
              currentStep: currentInstance.currentStepId,
              context: currentInstance.context,
              events,
              errors,
              executionTime: Date.now() - startTime,
            }
          }
          if (dispatched.kind === 'parked') {
            return {
              status: 'RUNNING',
              currentStep: currentInstance.currentStepId,
              context: currentInstance.context,
              events,
              executionTime: Date.now() - startTime,
            }
          }
        }

        const transitions = excludeNonNormalTransitions(definition.definition.transitions).filter(
          (t: any) =>
            t.fromStepId === currentInstance.currentStepId &&
            t.trigger === 'auto'
        )

        if (transitions.length === 0) {
          return {
            status: 'RUNNING',
            currentStep: currentInstance.currentStepId,
            context: currentInstance.context,
            events,
            executionTime: Date.now() - startTime,
          }
        }

        const transitionHandler = await import('./transition-handler')
        const evalContext: TransitionEvaluationContext = {
          container,
          workflowContext: currentInstance.context,
          userId: executionUserId,
        }

        const validTransitions = await transitionHandler.findValidTransitions(
          trx,
          currentInstance,
          currentInstance.currentStepId!,
          evalContext
        )

        const validAutoTransitions = validTransitions.filter(
          (vt) => vt.isValid && vt.transition?.trigger === 'auto'
        )

        if (validAutoTransitions.length === 0) {
          return {
            status: 'RUNNING',
            currentStep: currentInstance.currentStepId,
            context: currentInstance.context,
            events,
            executionTime: Date.now() - startTime,
          }
        }

        const selectedTransition = validAutoTransitions[0].transition

        try {
          const transitionResult = await transitionHandler.executeTransition(
            trx,
            container,
            currentInstance,
            selectedTransition.fromStepId,
            selectedTransition.toStepId,
            { ...evalContext, transitionId: selectedTransition.transitionId },
          )

          if (!transitionResult.success) {
            // Error routing (spec 5.9): a wired error route is followed instead
            // of failing the instance; a failure-queue directive parks it. Both
            // are absent unless the definition opts in, so the legacy failure
            // path is byte-identical for every existing definition.
            const failure = await handleTransitionFailure(
              trx,
              container,
              currentInstance,
              transitionResult,
              {
                evalContext,
                fromStepId: selectedTransition.fromStepId,
                toStepId: selectedTransition.toStepId,
                source: 'executor',
              }
            )
            errors.push(...failure.notes)

            if (failure.kind === 'errorRouted') {
              events.push({
                eventType: 'ERROR_ROUTED',
                occurredAt: new Date(),
                data: {
                  failedStepId: failure.failedStepId,
                  toStepId: failure.toStepId,
                  transitionId: failure.transitionId,
                },
              })
              continue
            }

            if (failure.kind === 'errorHandlerStarted') {
              events.push({
                eventType: 'ERROR_HANDLER_STARTED',
                occurredAt: new Date(),
                data: {
                  failedStepId: failure.failedStepId,
                  handlerStepId: failure.handlerStepId,
                },
              })
              continue
            }

            if (failure.kind === 'parked') {
              events.push({
                eventType: 'ERROR_PARKED',
                occurredAt: new Date(),
                data: { failedStepId: failure.failedStepId },
              })
              return {
                status: 'RUNNING',
                currentStep: currentInstance.currentStepId,
                context: currentInstance.context,
                events,
                executionTime: Date.now() - startTime,
              }
            }

            errors.push(failure.error)
            events.push({
              eventType: 'WORKFLOW_FAILED',
              occurredAt: new Date(),
            })
            const errorDetails = mergeFailureDetails(transitionResult.details, transitionResult.errorCode)

            return {
              status: 'FAILED',
              currentStep: currentInstance.currentStepId,
              context: currentInstance.context,
              events,
              errors,
              ...(errorDetails !== undefined ? { errorDetails } : {}),
              executionTime: Date.now() - startTime,
            }
          }

          events.push({
            eventType: 'TRANSITION_EXECUTED',
            occurredAt: new Date(),
            data: {
              fromStepId: selectedTransition.fromStepId,
              toStepId: selectedTransition.toStepId,
              transitionId: selectedTransition.transitionId,
            },
          })

          // Spec 2026-06-26: step/stage advances re-emit `started` with the
          // destination stepId so projections can track stage transitions.
          await emitInstanceLifecycleEvent(currentInstance, 'workflows.instance.started', {
            stepId: selectedTransition.toStepId,
            fromStepId: selectedTransition.fromStepId,
          })

          if (transitionResult.pausedForActivities) {
            await logWorkflowEvent(trx, {
              workflowInstanceId: currentInstance.id,
              eventType: 'WORKFLOW_WAITING_FOR_ACTIVITIES',
              eventData: {
                pendingActivities: transitionResult.activitiesExecuted?.filter(a => a.async),
                pausedAtTransition: {
                  fromStepId: selectedTransition.fromStepId,
                  toStepId: selectedTransition.toStepId,
                },
              },
              tenantId: currentInstance.tenantId,
              organizationId: currentInstance.organizationId,
            })

            events.push({
              eventType: 'WORKFLOW_WAITING_FOR_ACTIVITIES',
              occurredAt: new Date(),
              data: {
                pendingActivities: transitionResult.activitiesExecuted?.filter(a => a.async),
              },
            })

            return {
              status: 'WAITING_FOR_ACTIVITIES',
              currentStep: currentInstance.currentStepId,
              context: currentInstance.context,
              events,
              executionTime: Date.now() - startTime,
            }
          }

          // The transition succeeded but the destination step parked the
          // instance (e.g. an INVOKE_AGENT AUTOMATED step enqueued an async
          // agent job and set PAUSED). The token cursor has already advanced to
          // that parked step, so currentInstance.currentStepId is the parked
          // step. Stop advancing until an external signal resumes it.
          if (transitionResult.paused) {
            return {
              status: 'RUNNING',
              currentStep: currentInstance.currentStepId,
              context: currentInstance.context,
              events,
              executionTime: Date.now() - startTime,
            }
          }

          await trx.flush()
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error)
          logger.error('Transition execution failed', {
            instanceId: currentInstance.id,
            workflowId: currentInstance.workflowId,
            fromStepId: currentInstance.currentStepId,
            toStepId: selectedTransition.toStepId,
            err: error,
          })
          errors.push(errorMessage)

          events.push({
            eventType: 'TRANSITION_FAILED',
            occurredAt: new Date(),
            data: {
              transitionId: selectedTransition.transitionId,
              error: errorMessage,
            },
          })

          await completeWorkflow(trx, container, instanceId, 'FAILED', {
            error: errorMessage,
            details: error instanceof WorkflowExecutionError ? error.details : undefined,
          })
          events.push({
            eventType: 'WORKFLOW_FAILED',
            occurredAt: new Date(),
          })

          return {
            status: 'FAILED',
            currentStep: currentInstance.currentStepId,
            context: currentInstance.context,
            events,
            errors,
            executionTime: Date.now() - startTime,
          }
        }
      }

      errors.push('Maximum execution iterations reached - possible infinite loop')
      return {
        status: 'RUNNING',
        currentStep: instance.currentStepId,
        context: instance.context,
        events,
        errors,
        executionTime: Date.now() - startTime,
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error('Execution failed', { instanceId, err: error })
      errors.push(errorMessage)

      try {
        const instance = await getWorkflowInstanceForExecution(trx, instanceId, { refresh: true })
        if (instance && instance.status === 'RUNNING') {
          instance.status = 'FAILED'
          instance.errorMessage = errorMessage
          instance.errorDetails = error instanceof WorkflowExecutionError ? error.details ?? null : null
          instance.updatedAt = new Date()
          await writeRunOutcome(trx, instance, 'FAILED')
          await trx.flush()

          await logWorkflowEvent(trx, {
            workflowInstanceId: instanceId,
            eventType: 'WORKFLOW_FAILED',
            eventData: { error: errorMessage },
            tenantId: instance.tenantId,
            organizationId: instance.organizationId,
          })
        }
      } catch (updateError) {
        logger.error('Failed to update instance with error state', { instanceId, err: updateError })
      }

      throw error
    }
  }

  if (typeof transactionalEm.transactional !== 'function') {
    return runExecution(em)
  }

  try {
    return await transactionalEm.transactional(async (trx) => {
      const depth = activeExecutionTransactionDepth.get(trx) ?? 0
      activeExecutionTransactionDepth.set(trx, depth + 1)
      try {
        return await runExecution(trx)
      } finally {
        if (depth === 0) activeExecutionTransactionDepth.delete(trx)
        else activeExecutionTransactionDepth.set(trx, depth)
      }
    })
  } catch (error) {
    // The throw has rolled back the execution transaction, discarding the
    // in-transaction FAILED write (and every step/bookkeeping advance) — which
    // would otherwise leave the instance silently stuck at RUNNING/start (#3632).
    // The in-transaction FAILED write is also futile when the underlying error
    // aborted the Postgres transaction (e.g. an effector issuing bad SQL): every
    // subsequent write on that connection fails. Now that the transaction — and
    // its PESSIMISTIC_WRITE lock on the instance row — has been released, durably
    // persist FAILED on an independent fork so the failure is visible and
    // retryable. Restores the #2593 "persist FAILED" guarantee even when the
    // whole transaction is discarded. Best-effort: never masks the original error.
    await persistFailedStatusAfterRollback(em, instanceId, error)
    throw error
  }
}

export type AgentOutcomeDispatch =
  | { kind: 'routed'; toStepId: string; transitionId?: string; paused?: boolean }
  | { kind: 'parked' }
  | { kind: 'failed'; error: string }
  | { kind: 'default' }

/**
 * Dispatch a resolved agent disposition for whatever step the instance is
 * currently on, or return null when there is no marker to act on.
 *
 * Exported because `sendSignal` advances a resumed instance ITSELF — it picks
 * the next transition and executes it before handing back to the executor — so
 * an outcome route wired on a parked agent step has to be honoured there too.
 * Routing it in only one of the two places is how a disposition silently takes
 * the happy path on the human-dispose path while working on the inline one.
 */
export async function dispatchAgentOutcomeForCurrentStep(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  definition: OutcomeRoutingDefinitionLike,
  evalContext: { workflowContext: Record<string, unknown>; userId?: string }
): Promise<AgentOutcomeDispatch | null> {
  const marker = readAgentOutcomeMarker(instance.context, instance.currentStepId ?? '')
  if (!marker) return null
  return await dispatchAgentOutcome(em, container, instance, definition, marker, evalContext)
}

/**
 * Act on a resolved agent disposition (spec 7.2).
 *
 * The engine-owned marker is consumed here — cleared before anything else runs —
 * so a route that loops back through the same step cannot re-fire on the old
 * disposition, and so a `default` outcome leaves no residue in the run context.
 *
 * `default` means "route exactly as this instance always would have": the step
 * wired no outcome at all, or the outcome is `approved`, which §7.2 renders as
 * the node's ordinary output. Only a step that opted into outcome routing can
 * reach the inheritance branch, which is what keeps this additive.
 */
async function dispatchAgentOutcome(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  definition: OutcomeRoutingDefinitionLike,
  marker: WorkflowAgentOutcomeContextEntry,
  evalContext: { workflowContext: Record<string, unknown>; userId?: string }
): Promise<AgentOutcomeDispatch> {
  const { [WORKFLOW_AGENT_OUTCOME_CONTEXT_KEY]: _consumed, ...remainingContext } =
    (instance.context || {}) as Record<string, unknown>
  instance.context = remainingContext
  instance.updatedAt = new Date()
  await em.flush()

  const clearedEvalContext = {
    ...evalContext,
    workflowContext: remainingContext,
  }

  const failUnhandled = async (error: string): Promise<AgentOutcomeDispatch> => {
    await logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      eventType: 'OUTCOME_UNHANDLED',
      eventData: { stepId: marker.stepId, outcome: marker.outcome, error },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
    return { kind: 'failed', error }
  }

  const handling = resolveAgentOutcomeHandling(definition, marker.stepId, marker.outcome)
  if (handling.kind === 'default') return { kind: 'default' }

  if (handling.kind === 'route') {
    const toStepId = handling.transition.toStepId
    if (!toStepId) return { kind: 'default' }

    await logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      eventType: 'OUTCOME_ROUTED',
      eventData: {
        stepId: marker.stepId,
        outcome: marker.outcome,
        toStepId,
        transitionId: handling.transition.transitionId,
        proposalId: marker.proposalId,
      },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })

    const transitionHandler = await import('./transition-handler')
    const routed = await transitionHandler.executeTransition(
      em,
      container,
      instance,
      marker.stepId,
      toStepId,
      { ...clearedEvalContext, transitionId: handling.transition.transitionId },
    )
    if (routed.success) {
      return {
        kind: 'routed',
        toStepId,
        transitionId: handling.transition.transitionId,
        paused: routed.paused,
      }
    }
    return await failUnhandled(`Outcome route for "${marker.outcome}" could not be followed`)
  }

  // `inherit`: an unwired non-approved outcome follows the complete step-error
  // handling contract, including continuation, failure-queue parking and the
  // definition-level handler step.
  const unhandled = `Agent step ${marker.stepId} resolved outcome "${marker.outcome}", which is not wired`
  if (handling.handling.kind === 'route') {
    const errorRoute = handling.handling.transition
    if (errorRoute.toStepId) {
      const routed = await followErrorRoute(
        em,
        container,
        instance,
        marker.stepId,
        { transitionId: errorRoute.transitionId, toStepId: errorRoute.toStepId },
        unhandled,
        clearedEvalContext
      )
      if (routed) {
        return {
          kind: 'routed',
          toStepId: errorRoute.toStepId,
          transitionId: errorRoute.transitionId,
          paused: instance.status === 'PAUSED',
        }
      }
    }
  }

  if (handling.handling.kind === 'continue') {
    await logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      eventType: 'ERROR_DIRECTIVE_APPLIED',
      eventData: {
        stepId: marker.stepId,
        directive: 'continueWithFallback',
        source: 'agentOutcome',
        hasFallbackValue: handling.handling.fallbackValue !== undefined,
      },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
    if (handling.handling.fallbackValue !== undefined) {
      instance.context = {
        ...(instance.context || {}),
        [marker.stepId]: handling.handling.fallbackValue,
      }
      instance.updatedAt = new Date()
      await em.flush()
    }
    return { kind: 'default' }
  }

  if (handling.handling.kind === 'park') {
    await parkInstanceForAttention(em, instance, marker.stepId, unhandled)
    return { kind: 'parked' }
  }

  if (handling.handling.kind === 'handlerStep') {
    const entered = await enterErrorHandlerStep(
      em,
      container,
      instance,
      marker.stepId,
      handling.handling.stepId,
      unhandled,
      clearedEvalContext.userId,
    )
    if (entered) {
      return {
        kind: 'routed',
        toStepId: handling.handling.stepId,
        paused: instance.status === 'PAUSED',
      }
    }
  }

  return await failUnhandled(unhandled)
}

export type TransitionFailureInput = Pick<
  TransitionExecutionResult,
  'error' | 'errorCode' | 'failedStepId' | 'errorRoute' | 'errorHandlerStepId' | 'parkForAttention' | 'details'
>

export type TransitionFailureOutcome =
  | { kind: 'errorRouted'; failedStepId: string; toStepId: string; transitionId?: string; notes: string[] }
  | { kind: 'errorHandlerStarted'; failedStepId: string; handlerStepId: string; notes: string[] }
  | { kind: 'parked'; failedStepId: string; notes: string[] }
  | { kind: 'failed'; error: string; notes: string[] }

export interface TransitionFailureOptions {
  evalContext: { workflowContext: Record<string, any>; userId?: string }
  fromStepId?: string | null
  toStepId?: string | null
  source: string
}

/**
 * Apply the engine's failure contract to a rejected transition (spec 5.9): a
 * wired error route is followed, then the definition-level handler step is
 * entered, then a failure-queue directive parks the run, and otherwise the
 * instance completes FAILED with the step's error.
 *
 * The executor loop is not the only place a step gets entered — task
 * completion, signal/timer/condition resumes, SLA-breach routes and the async
 * activity resume all execute transitions out of band. Every one of them MUST
 * route a `{ success: false }` through here, or the step instance ends FAILED
 * while the run sits non-terminal with no error to act on (#8791).
 *
 * Recovery evaluates against the instance's LATEST context, never the
 * caller's `evalContext.workflowContext`: callers build that before the
 * transition ran, and the rejected transition may already have stored its
 * activity outputs (a SET_VARIABLE overwrite included). Routing on the snapshot
 * would let the error route write the old values back. The caller's user and
 * trigger data are kept.
 *
 * `errorRouted` / `errorHandlerStarted` mean the run moved on and the caller
 * continues executing it; `parked` and `failed` are terminal for the call.
 * `notes` carries the routing attempts that could not be completed.
 */
export async function handleTransitionFailure(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  transitionResult: TransitionFailureInput,
  options: TransitionFailureOptions
): Promise<TransitionFailureOutcome> {
  const rejectionMessage = transitionResult.error || 'Transition failed'
  const notes: string[] = []
  const failedStepId = transitionResult.failedStepId
  const failureDetails = mergeFailureDetails(transitionResult.details, transitionResult.errorCode)
  const recoveryContext = { ...options.evalContext, workflowContext: instance.context || {} }

  if (transitionResult.errorRoute && failedStepId) {
    const routed = await followErrorRoute(
      em,
      container,
      instance,
      failedStepId,
      transitionResult.errorRoute,
      rejectionMessage,
      recoveryContext
    )
    if (routed) {
      return {
        kind: 'errorRouted',
        failedStepId,
        toStepId: transitionResult.errorRoute.toStepId,
        transitionId: transitionResult.errorRoute.transitionId,
        notes,
      }
    }
    notes.push(`Error route from ${failedStepId} could not be followed`)
  }

  if (transitionResult.errorHandlerStepId && failedStepId) {
    const entered = await enterErrorHandlerStep(
      em,
      container,
      instance,
      failedStepId,
      transitionResult.errorHandlerStepId,
      rejectionMessage,
      options.evalContext.userId
    )
    if (entered) {
      return {
        kind: 'errorHandlerStarted',
        failedStepId,
        handlerStepId: transitionResult.errorHandlerStepId,
        notes,
      }
    }
    notes.push(`Error handler step ${transitionResult.errorHandlerStepId} could not be entered`)
  }

  if (transitionResult.parkForAttention && failedStepId) {
    await parkInstanceForAttention(em, instance, failedStepId, rejectionMessage, failureDetails)
    return { kind: 'parked', failedStepId, notes }
  }

  logger.error('Transition rejected', {
    instanceId: instance.id,
    workflowId: instance.workflowId,
    source: options.source,
    fromStepId: options.fromStepId ?? instance.currentStepId,
    toStepId: options.toStepId,
    err: rejectionMessage,
  })

  await completeWorkflow(em, container, instance.id, 'FAILED', {
    error: rejectionMessage,
    details: failureDetails,
  })

  return { kind: 'failed', error: rejectionMessage, notes }
}

/**
 * Follow a wired error route out of a failed step (spec 5.9). The failure is
 * published into the run context under `__error` so the handling branch can act
 * on it, then the error transition executes through the normal machinery — it
 * creates its step instance, runs its activities and logs its events like any
 * other route. Returns false when the route could not be taken, so the caller
 * falls back to the untouched failure path.
 */
async function followErrorRoute(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  failedStepId: string,
  errorRoute: { transitionId?: string; toStepId: string },
  error: string,
  evalContext: { workflowContext: Record<string, any>; userId?: string }
): Promise<boolean> {
  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: 'ERROR_ROUTED',
    eventData: {
      failedStepId,
      toStepId: errorRoute.toStepId,
      transitionId: errorRoute.transitionId,
      error,
    },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })

  const errorEntry = buildErrorContextEntry(failedStepId, error)
  instance.context = {
    ...(instance.context || {}),
    [WORKFLOW_ERROR_CONTEXT_KEY]: errorEntry,
  }
  instance.updatedAt = new Date()
  await em.flush()

  const transitionHandler = await import('./transition-handler')
  const routedResult = await transitionHandler.executeTransition(
    em,
    container,
    instance,
    failedStepId,
    errorRoute.toStepId,
    {
      ...evalContext,
      workflowContext: {
        ...evalContext.workflowContext,
        [WORKFLOW_ERROR_CONTEXT_KEY]: errorEntry,
      },
      transitionId: errorRoute.transitionId,
    },
  )

  return routedResult.success === true
}

/**
 * Enter the definition-level handler STEP (spec 5.9, `errorHandler.stepId`) for
 * a failure no route and no directive handled. The token jumps to the handler
 * step and executes it — the same cursor-move-plus-`executeStep` shape the
 * branch/timer/signal resumes already use, so no transition record is invented.
 * A failure of the handler step itself resolves to `fail` (the resolver never
 * jumps a step to itself), which is this form's recursion guard.
 */
async function enterErrorHandlerStep(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  failedStepId: string,
  handlerStepId: string,
  error: string,
  userId?: string
): Promise<boolean> {
  const errorEntry = buildErrorContextEntry(failedStepId, error)

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: 'ERROR_HANDLER_STARTED',
    eventData: { failedStepId, handlerStepId, error },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })

  instance.context = {
    ...(instance.context || {}),
    [WORKFLOW_ERROR_CONTEXT_KEY]: errorEntry,
  }
  instance.currentStepId = handlerStepId
  instance.updatedAt = new Date()
  await em.flush()

  const { executeStep } = await import('./step-handler')
  const result = await executeStep(
    em,
    instance,
    handlerStepId,
    {
      workflowContext: {
        ...(instance.context || {}),
        [WORKFLOW_ERROR_CONTEXT_KEY]: errorEntry,
      },
      userId,
    },
    container
  )

  return result.status !== 'FAILED'
}

/**
 * Park a step-through run before the step the author has not released yet.
 *
 * Reuses PAUSED exactly as the failure queue does, and deliberately writes NO
 * `attention` marker: the run is waiting for the author, not for triage, so it
 * must not appear in the failure queue.
 */
async function pauseForStepThrough(
  em: EntityManager,
  instance: WorkflowInstance
): Promise<void> {
  const now = new Date()
  const previousStatus = instance.status
  instance.status = 'PAUSED'
  instance.pausedAt = now
  instance.updatedAt = now
  await em.flush()

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: STEP_THROUGH_EVENT_TYPE,
    eventData: { stepId: instance.currentStepId },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })
  await emitInstanceParkTransition(em, instance, previousStatus)
}

/**
 * Park an instance for triage instead of failing it — the `failureQueue` error
 * directive (spec 5.9 "Send to failure queue"). Uses the existing PAUSED state
 * plus an engine-owned `metadata.attention` marker; no new instance status and
 * no compensation, because the run is suspended rather than terminated.
 */
async function parkInstanceForAttention(
  em: EntityManager,
  instance: WorkflowInstance,
  failedStepId: string,
  error: string,
  details?: unknown
): Promise<void> {
  const now = new Date()
  const previousStatus = instance.status
  instance.status = 'PAUSED'
  instance.pausedAt = now
  instance.errorMessage = error
  instance.errorDetails = details ?? null
  instance.metadata = {
    ...(instance.metadata || {}),
    attention: {
      reason: 'ERROR_DIRECTIVE',
      stepId: failedStepId,
      error,
      at: now.toISOString(),
    },
  }
  instance.updatedAt = now
  await em.flush()

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: 'ERROR_PARKED',
    eventData: { failedStepId, error, directive: 'failureQueue' },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })
  await emitInstanceParkTransition(em, instance, previousStatus)
}

/**
 * Durably mark a workflow instance FAILED after its execution transaction has
 * rolled back. MUST run on a fresh fork (a clean connection): the rolled-back
 * transaction may be aborted/poisoned, and its PESSIMISTIC_WRITE lock on the
 * instance row is released only once the transactional callback unwinds, so an
 * in-transaction write here would be discarded or deadlock. Only transitions a
 * still-`RUNNING` instance (leaves CANCELLED/COMPLETED/PAUSED untouched).
 */
async function persistFailedStatusAfterRollback(
  em: EntityManager,
  instanceId: string,
  error: unknown,
): Promise<void> {
  const errorMessage = error instanceof Error ? error.message : String(error)
  const errorDetails = error instanceof WorkflowExecutionError ? error.details : undefined
  const markFailed = async (trx: EntityManager): Promise<void> => {
    const instance = await findOneWithDecryption(
      trx as PostgreSqlEntityManager,
      WorkflowInstance,
      { id: instanceId },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    if (!instance || instance.status !== 'RUNNING') return
    instance.status = 'FAILED'
    instance.errorMessage = errorMessage
    instance.errorDetails = errorDetails ?? null
    instance.updatedAt = new Date()
    await writeRunOutcome(trx, instance, 'FAILED')
    await trx.flush()
    await logWorkflowEvent(trx, {
      workflowInstanceId: instanceId,
      eventType: 'WORKFLOW_FAILED',
      eventData: { error: errorMessage },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
    await emitInstanceLifecycleEvent(instance, 'workflows.instance.failed')
  }
  try {
    if (typeof (em as { fork?: unknown }).fork !== 'function') return
    const fork = em.fork() as EntityManager & {
      transactional?: <TResult>(callback: (trx: EntityManager) => Promise<TResult>) => Promise<TResult>
    }
    if (typeof fork.transactional === 'function') {
      await fork.transactional((trx) => markFailed(trx))
    } else {
      await markFailed(fork)
    }
  } catch (persistError) {
    logger.error('failed to durably persist FAILED status after rollback', {
      instanceId,
      error: persistError instanceof Error ? persistError.message : String(persistError),
    })
    reportErrorSafely(persistError, {
      module: 'workflows',
      code: 'workflows.rollback_failed_status_persist_failed',
    })
  }
}

/**
 * Write the run's terminal VERDICT onto the instance, and guarantee it has a
 * terminal timestamp.
 *
 * The ONE write site, so `outcome` cannot be assembled ad hoc per exit point:
 * every caller hands over the terminal status and the pure
 * `resolveRunOutcome` decides from the evidence the run recorded. Called before
 * the flush that persists the terminal status, so status and verdict land in the
 * same UPDATE and no reader can observe one without the other.
 *
 * The timestamp backstop closes a real gap. `compensation-handler` flips the
 * status to COMPENSATED (or back to FAILED on a partial compensation) and
 * `completeWorkflow` RETURNS before its own `completedAt` assignment on that
 * path, so a compensated run had no terminal instant at all — it could be
 * attributed to no KPI window and its duration was unmeasurable. Every other
 * path already assigns one, so this only ever fills a hole; it never moves an
 * instant that was already recorded, and CANCELLED is excluded because
 * `cancelledAt` is its terminal instant.
 */
async function writeRunOutcome(
  em: EntityManager,
  instance: WorkflowInstance,
  terminalStatus: string,
): Promise<void> {
  const evidence = await collectRunOutcomeEvidence(em, instance, terminalStatus)
  instance.outcome = resolveRunOutcome(evidence)

  if (terminalStatus !== 'CANCELLED' && !instance.completedAt) {
    instance.completedAt = new Date()
  }
}

/**
 * Complete a workflow instance with final status
 *
 * @param em - Entity manager
 * @param container
 * @param instanceId - Workflow instance ID
 * @param status - Final status (COMPLETED, FAILED, CANCELLED)
 * @param result - Optional result data
 */
export async function completeWorkflow(
  em: EntityManager,
  container: AwilixContainer,
  instanceId: string,
  status: 'COMPLETED' | 'FAILED' | 'CANCELLED',
  result?: any
): Promise<void> {
  if (status === 'CANCELLED') {
    const instance = await getWorkflowInstance(em, instanceId)
    if (!instance) {
      throw new WorkflowExecutionError(
        `Workflow instance not found: ${instanceId}`,
        'INSTANCE_NOT_FOUND',
        { instanceId }
      )
    }

    const cancelledInstance = await em.transactional(async (transactionEm) => {
      const scope = { tenantId: instance.tenantId, organizationId: instance.organizationId }
      const current = await findOneWithDecryption(
        transactionEm as PostgreSqlEntityManager,
        WorkflowInstance,
        { id: instanceId, ...scope },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        scope,
      )
      if (!current || isRunClosedToUserTasks(current.status)) {
        throw new WorkflowExecutionError(
          '[internal] Workflow is no longer cancellable',
          'INVALID_INSTANCE_STATUS',
          { instanceId, status: current?.status },
        )
      }
      await completeWorkflowInstance(transactionEm, container, current, status, result)
      return current
    })
    await emitInstanceLifecycleEvent(cancelledInstance, 'workflows.instance.cancelled')
    return
  }

  const run = async (trx: EntityManager): Promise<void> => {
    const current = await getWorkflowInstanceForExecution(trx, instanceId, { refresh: true })
    if (!current) {
      throw new WorkflowExecutionError(
        `Workflow instance not found: ${instanceId}`,
        'INSTANCE_NOT_FOUND',
        { instanceId }
      )
    }
    if (isRunClosedToUserTasks(current.status)) {
      logger.info('completeWorkflow skipped — instance is already in a terminal or compensating status', {
        instanceId,
        currentStatus: current.status,
        requestedStatus: status,
      })
      return
    }
    await completeWorkflowInstance(trx, container, current, status, result)
  }

  const transactionalEm = em as EntityManager & {
    isInTransaction?: () => boolean
    transactional?: <T>(cb: (trx: EntityManager) => Promise<T>) => Promise<T>
  }
  if (
    (activeExecutionTransactionDepth.get(em) ?? 0) > 0 ||
    (typeof transactionalEm.isInTransaction === 'function' && transactionalEm.isInTransaction())
  ) {
    await run(em)
    return
  }
  if (typeof transactionalEm.transactional === 'function') {
    await transactionalEm.transactional(run)
    return
  }
  await run(em)
}

async function completeWorkflowInstance(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  status: 'COMPLETED' | 'FAILED' | 'CANCELLED',
  result: Parameters<typeof completeWorkflow>[4],
): Promise<void> {
  const instanceId = instance.id
  // Workflow-level error handler (spec 5.9) — scheduled BEFORE compensation so
  // the handler observes the state that failed rather than the rolled-back one,
  // and so it still runs when compensation throws (that block swallows errors
  // and returns early). Executed out of band by the worker; the
  // ERROR_HANDLER_SCHEDULED event is written here, inside this transaction.
  if (status === 'FAILED') {
    await scheduleWorkflowErrorHandler(em, instance, {
      failedStepId: result?.failedStepId ?? instance.currentStepId,
      error: result?.error,
      details: result?.details,
    })
  }

  // Trigger compensation if workflow failed and has compensatable activities (Phase 8.2)
  if (status === 'FAILED') {
    const definition = await findDefinitionForInstance(em, instance)

    if (definition && checkIfCompensationNeeded(definition)) {
      try {

        // Set error message before compensation
        if (result?.error) {
          instance.errorMessage = result.error
          instance.errorDetails = result.details ?? null
          await em.flush()
        }

        const compensationActorUserId = await resolveRunActorUserId(
          em,
          definition,
          typeof result?.userId === 'string' ? { userId: result.userId } : undefined,
          instance,
        )

        const compensationResult = await compensateWorkflow(
          em,
          container,
          instance,
          definition,
          {
            continueOnError: true, // Best-effort compensation
            userId: compensationActorUserId,
          }
        )

        logger.info('Compensation finished', {
          status: compensationResult.status,
          compensatedActivities: compensationResult.compensatedActivities,
          totalActivities: compensationResult.totalActivities,
        })

        // Note: instance status already updated by compensateWorkflow
        // It will be COMPENSATED or remain FAILED. This branch RETURNS, so the
        // verdict is written here rather than at the shared tail below — same
        // resolver, same evidence, one more call site than the ideal one.
        await writeRunOutcome(em, instance, instance.status)
        await em.flush()

        // A compensated/failed child must still resume its parent SUB_WORKFLOW
        // step — otherwise a parent parked on this child stays PAUSED forever.
        // From the parent's perspective the sub-workflow did not succeed, so this
        // mirrors the normal-path enqueue below but always signals FAILED.
        await enqueueSubWorkflowParentResume(em, instance, 'FAILED')
        // Terminal signal for external projections: the run did not succeed,
        // regardless of whether compensation left it COMPENSATED or FAILED
        // (payload `status` carries the actual post-compensation status).
        await emitInstanceLifecycleEvent(instance, 'workflows.instance.failed')
        return
      } catch (error: any) {
        logger.error('Compensation failed with exception', { err: error })
        reportErrorSafely(error, {
          module: 'workflows',
          code: 'workflows.compensation_failed',
        })
        // Continue to mark workflow as failed
      }
    }
  }

  // Original completion logic (no compensation needed or status is COMPLETED/CANCELLED)

  // A cancelled run has no recovery path, so its open tasks can never become
  // actionable again: close them in the same transaction as the status. CANCELLED
  // only — a FAILED run parked on a task is retried against that same task.
  // Loaded before the run is mutated so no read sits between a scalar change
  // and the flush that persists it.
  const cancelledTasks =
    status === 'CANCELLED'
      ? await findWithDecryption(
          em as PostgreSqlEntityManager,
          UserTask,
          {
            workflowInstanceId: instance.id,
            tenantId: instance.tenantId,
            organizationId: instance.organizationId,
            status: { $in: ['PENDING', 'IN_PROGRESS'] },
          },
          { disableIdentityMap: true },
          { tenantId: instance.tenantId, organizationId: instance.organizationId }
        )
      : []

  const cancelledBranches =
    status === 'CANCELLED' &&
    (instance.status === 'FORKED' || instance.activeForkStepId) &&
    typeof em.find === 'function'
      ? (
          await em.find(WorkflowBranchInstance, {
            workflowInstanceId: instance.id,
            tenantId: instance.tenantId,
            organizationId: instance.organizationId,
            status: { $in: ['ACTIVE', 'PAUSED', 'WAITING_FOR_ACTIVITIES'] },
          })
        ).filter(
          (candidate): candidate is WorkflowBranchInstance =>
            Boolean(candidate && typeof candidate === 'object' && 'branchKey' in candidate && 'forkStepId' in candidate),
        )
      : []

  const now = new Date()
  instance.status = status
  instance.updatedAt = now

  switch (status) {
    case 'COMPLETED':
      instance.completedAt = now
      if (result) {
        instance.context = { ...instance.context, __result: result }
      }
      break

    case 'FAILED':
      instance.completedAt = now
      if (result?.error) {
        instance.errorMessage = result.error
        instance.errorDetails = result.details ?? null
      }
      break

    case 'CANCELLED':
      instance.cancelledAt = now
      instance.activeForkStepId = null
      for (const branch of cancelledBranches) {
        branch.status = 'CANCELLED'
        branch.pendingTransition = null
        branch.updatedAt = now
      }
      break
  }

  await writeRunOutcome(em, instance, status)

  let closedTasks: UserTask[] = []
  if (cancelledTasks.length > 0) {
    await em.flush()
    const closedIds = await (em as PostgreSqlEntityManager).createQueryBuilder(UserTask)
      .update({ status: 'CANCELLED', updatedAt: now })
      .where({
        id: { $in: cancelledTasks.map((task) => task.id) },
        workflowInstanceId: instance.id,
        tenantId: instance.tenantId,
        organizationId: instance.organizationId,
        status: { $in: ['PENDING', 'IN_PROGRESS'] },
      })
      .returning('id')
      .execute<Array<Pick<UserTask, 'id'>>>('all')
    const closedIdSet = new Set(closedIds.map((task) => task.id))
    closedTasks = cancelledTasks.filter((task) => closedIdSet.has(task.id))
  } else {
    await em.flush()
  }

  for (const branch of cancelledBranches) {
    await logWorkflowEvent(em, {
      workflowInstanceId: instanceId,
      branchInstanceId: branch.id,
      eventType: 'PARALLEL_BRANCH_CANCELLED',
      eventData: { branchKey: branch.branchKey, reason: 'workflow-cancelled' },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
  }

  // Logged before the terminal event so WORKFLOW_CANCELLED stays last in the
  // run's timeline.
  for (const task of closedTasks) {
    await logWorkflowEvent(em, {
      workflowInstanceId: instanceId,
      stepInstanceId: task.stepInstanceId,
      ...(task.branchInstanceId ? { branchInstanceId: task.branchInstanceId } : {}),
      eventType: 'USER_TASK_CANCELLED',
      eventData: { taskId: task.id, taskName: task.taskName, reason: 'workflow-cancelled' },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
  }

  // Log completion event
  const eventType =
    status === 'COMPLETED'
      ? 'WORKFLOW_COMPLETED'
      : status === 'FAILED'
        ? 'WORKFLOW_FAILED'
        : 'WORKFLOW_CANCELLED'

  await logWorkflowEvent(em, {
    workflowInstanceId: instanceId,
    eventType,
    eventData: result || {},
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })

  if (status !== 'CANCELLED') {
    await emitInstanceLifecycleEvent(
      instance,
      status === 'COMPLETED' ? 'workflows.instance.completed' : 'workflows.instance.failed',
    )

    // If this instance is a child of a parked SUB_WORKFLOW step, enqueue a job to
    // resume the parent on the worker's own connection (never inline inside the
    // child's transaction — lock-ordering hazard). The worker guard skips the job
    // when the parent never parked (fully-synchronous fast path).
    await enqueueSubWorkflowParentResume(em, instance, status)
  }
}

/**
 * Enqueue a `resume_subworkflow_parent` job when a terminating instance carries a
 * verified parent linkage. Best-effort: a queue hiccup must not undo the
 * just-persisted terminal status, so failures are logged rather than thrown.
 * The small delay lets the parent's PAUSED flush become visible before the worker runs.
 */
async function enqueueSubWorkflowParentResume(
  em: EntityManager,
  instance: WorkflowInstance,
  childStatus: 'COMPLETED' | 'FAILED'
): Promise<void> {
  const labels = instance.metadata?.labels
  const linkage = readSubWorkflowParentLinkage(labels)
  if (!linkage) {
    if (hasAnySubWorkflowParentLabel(labels)) {
      logger.warn('skipping parent-resume enqueue — incomplete or malformed sub-workflow parent labels', {
        childInstanceId: instance.id,
      })
    }
    return
  }
  const { parentInstanceId, parentStepId, parentStepInstanceId } = linkage

  if (!isSubWorkflowUuid(instance.id)) {
    logger.warn('skipping parent-resume enqueue — invalid child instance id', {
      childInstanceId: instance.id,
      parentInstanceId,
    })
    return
  }

  try {
    // Verify that the claimed parent step actually launched this child instance
    // (defense in depth against forged or stale parent linkage labels).
    const startedEvent = await findOneWithDecryption(
      em as PostgreSqlEntityManager,
      WorkflowEvent,
      {
        workflowInstanceId: parentInstanceId,
        stepInstanceId: parentStepInstanceId,
        eventType: 'SUB_WORKFLOW_STARTED',
        tenantId: instance.tenantId,
        organizationId: instance.organizationId,
      },
      { orderBy: { occurredAt: 'DESC', id: 'DESC' } },
      { tenantId: instance.tenantId, organizationId: instance.organizationId },
    )
    const expectedChildInstanceId =
      typeof startedEvent?.eventData?.childInstanceId === 'string'
        ? startedEvent.eventData.childInstanceId
        : null
    if (!expectedChildInstanceId || expectedChildInstanceId !== instance.id) {
      logger.warn('skipping parent-resume enqueue — child instance does not match parent SUB_WORKFLOW_STARTED event', {
        childInstanceId: instance.id,
        parentInstanceId,
        parentStepId,
        parentStepInstanceId,
        expectedChildInstanceId,
      })
      return
    }

    const { getActivityQueue, INVOKE_AGENT_ENQUEUE_DELAY_MS } = await import('./activity-executor')
    const queue = getActivityQueue()

    const job: WorkflowActivityJobResumeSubWorkflowParent = {
      kind: 'resume_subworkflow_parent',
      workflowInstanceId: parentInstanceId,
      parentInstanceId,
      parentStepId,
      parentStepInstanceId,
      childInstanceId: instance.id,
      childStatus,
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    }
    await queue.enqueue(job, { delayMs: INVOKE_AGENT_ENQUEUE_DELAY_MS })
  } catch (error) {
    logger.error('failed to enqueue parent-resume job', {
      childInstanceId: instance.id,
      parentInstanceId,
      error: error instanceof Error ? error.message : String(error),
    })
    reportErrorSafely(error, {
      module: 'workflows',
      code: 'workflows.sub_workflow_parent_resume_enqueue_failed',
    })
  }
}

/**
 * Resume workflow after async activities complete
 *
 * Called by the activity worker after all async activities finish execution.
 * Checks if all activities are done, merges outputs into context, and resumes execution.
 *
 * @param em - Entity manager
 * @param container - DI container
 * @param instanceId - Workflow instance ID
 */
export type AsyncActivityReconcileOutcome = 'resumed' | 'failed' | 'pending' | 'not_waiting' | 'error'

export interface AsyncActivityReconcileResult {
  outcome: AsyncActivityReconcileOutcome
  waitCleared: boolean
  error?: unknown
}

/**
 * Reconcile a WAITING_FOR_ACTIVITIES instance or branch after its async jobs
 * may have finished without throwing on expected pending/not-waiting states.
 * Tracks `waitCleared` before invoking `executeWorkflow` so callers can tell
 * a post-commit execution error apart from a pre-commit failure.
 */
export async function reconcileWorkflowAfterActivities(
  em: EntityManager,
  container: AwilixContainer,
  instanceId: string,
  branchInstanceId?: string | null,
): Promise<AsyncActivityReconcileResult> {
  const transactionalEm = em as EntityManager & {
    transactional?: <TResult>(callback: (trx: EntityManager) => Promise<TResult>) => Promise<TResult>
  }

  // Branch-scoped async resume: the instance is FORKED and the branch (not the
  // instance) is WAITING_FOR_ACTIVITIES. Resume just that branch, then let the
  // interleaved loop continue. Missing branchInstanceId → legacy instance path.
  if (branchInstanceId) {
    let waitCleared = false
    try {
      const { resumeBranchAfterActivities } = await import('./parallel-handler')
      const branchResume = typeof transactionalEm.transactional === 'function'
        ? await transactionalEm.transactional((trx) => resumeBranchAfterActivities(trx, container, instanceId, branchInstanceId))
        : await resumeBranchAfterActivities(em, container, instanceId, branchInstanceId)
      if (!branchResume.continueExecution) {
        return { outcome: 'pending', waitCleared: false }
      }
      waitCleared = true
      await executeWorkflow(em, container, instanceId)
      return { outcome: 'resumed', waitCleared: true }
    } catch (error) {
      return { outcome: waitCleared ? 'resumed' : 'error', waitCleared, error }
    }
  }

  const runResume = async (trx: EntityManager): Promise<{
    outcome: 'resumed' | 'failed' | 'pending' | 'not_waiting'
    waitCleared: boolean
    continueExecution: boolean
  }> => {
    // Lock by id without filtering on status: under PostgreSQL READ COMMITTED,
    // `WHERE id = $1 AND status = 'WAITING_FOR_ACTIVITIES' FOR UPDATE` skips
    // waiting on a writer holding the lock on the pre-commit RUNNING row and
    // returns null immediately, dropping the resume if the last async job
    // finishes before the transition transaction commits.
    const instance = await findOneWithDecryption(
      trx as PostgreSqlEntityManager,
      WorkflowInstance,
      { id: instanceId },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    )

    if (!instance || instance.status !== 'WAITING_FOR_ACTIVITIES') {
      return { outcome: 'not_waiting', waitCleared: false, continueExecution: false }
    }

    const pendingJobIds = readPendingAsyncJobIds(instance.context._pendingAsyncActivities)

    const outcomeEvents = pendingJobIds.length === 0
      ? []
      : await trx.find(
        WorkflowEvent,
        {
          workflowInstanceId: instanceId,
          eventType: { $in: [...ASYNC_ACTIVITY_OUTCOME_EVENT_TYPES] },
          eventData: { async: true, jobId: { $in: pendingJobIds } },
        },
        { orderBy: { occurredAt: 'asc', id: 'asc' } },
      )
    const wait = resolveAsyncActivityWait(pendingJobIds, outcomeEvents)

    if (!wait.settled) {
      return { outcome: 'pending', waitCleared: false, continueExecution: false }
    }

    const completedEvents = wait.completed
    const failedEvents = wait.failed
    const completedActivities = completedEvents.length
    const failedActivities = failedEvents.length

    if (failedActivities > 0) {
      const errorMessage = `${failedActivities} async activities failed`
      const errorDetails = {
        failedActivities: failedEvents.map(e => ({
          activityId: e.eventData.activityId,
          error: e.eventData.error,
          jobId: e.eventData.jobId,
        })),
      }
      const failedPendingTransition = instance.pendingTransition
      delete instance.context._pendingAsyncActivities
      instance.pendingTransition = null
      instance.updatedAt = new Date()

      // For step-level async activities (no pendingTransition), mark the
      // active AUTOMATED step instance FAILED before applying failure routing.
      if (!failedPendingTransition && typeof trx.findOne === 'function') {
        const activeAutomatedStep = await trx.findOne(StepInstance, {
          workflowInstanceId: instance.id,
          branchInstanceId: null,
          stepId: instance.currentStepId,
          stepType: 'AUTOMATED',
          status: 'ACTIVE',
          tenantId: instance.tenantId,
          organizationId: instance.organizationId,
        })
        if (
          activeAutomatedStep &&
          activeAutomatedStep.status === 'ACTIVE' &&
          activeAutomatedStep.stepType === 'AUTOMATED'
        ) {
          const { markStepInstanceFailed } = await import('./step-handler')
          if (typeof markStepInstanceFailed === 'function') {
            await markStepInstanceFailed(trx, activeAutomatedStep, {
              error: errorMessage,
              details: errorDetails,
            })
          }
        }
      }

      const failDefinition = await findDefinitionForInstance(trx, instance)
      const failUserId = failDefinition
        ? await resolveRunActorUserId(trx, failDefinition, undefined, instance)
        : resolveWorkflowExecutionUserId(undefined, instance)

      if (failDefinition) {
        const handling = resolveStepFailureHandling(failDefinition.definition, instance.currentStepId)
        if (handling.kind === 'continue') {
          instance.status = 'RUNNING'
          if (handling.fallbackValue !== undefined) {
            instance.context = {
              ...(instance.context || {}),
              [instance.currentStepId]: handling.fallbackValue,
            }
          }
          await trx.flush()
          await logWorkflowEvent(trx, {
            workflowInstanceId: instance.id,
            eventType: 'ERROR_DIRECTIVE_APPLIED',
            eventData: {
              stepId: instance.currentStepId,
              directive: 'continueWithFallback',
              source: 'asyncActivity',
              error: errorMessage,
              hasFallbackValue: handling.fallbackValue !== undefined,
            },
            tenantId: instance.tenantId,
            organizationId: instance.organizationId,
          })
          return { outcome: 'resumed', waitCleared: true, continueExecution: true }
        }

        const failureOutcome = await handleTransitionFailure(
          trx,
          container,
          instance,
          {
            error: errorMessage,
            details: errorDetails,
            ...buildStepFailureRouting(handling, instance.currentStepId),
          },
          {
            evalContext: { workflowContext: instance.context || {}, userId: failUserId },
            fromStepId: instance.currentStepId,
            toStepId: failedPendingTransition?.toStepId ?? null,
            source: 'asyncActivity',
          },
        )
        const continueAfterRoute =
          failureOutcome.kind === 'errorRouted' || failureOutcome.kind === 'errorHandlerStarted'
        return {
          outcome: continueAfterRoute ? 'resumed' : 'failed',
          waitCleared: true,
          continueExecution: continueAfterRoute,
        }
      }

      await completeWorkflow(trx, container, instanceId, 'FAILED', {
        error: errorMessage,
        details: errorDetails,
      })

      return { outcome: 'failed', waitCleared: true, continueExecution: false }
    }

    for (const event of completedEvents) {
      if (event.eventData.output) {
        instance.context = {
          ...instance.context,
          [`${event.eventData.activityId}_result`]: event.eventData.output,
        }
      }
    }

    delete instance.context._pendingAsyncActivities

    const pendingTransition = instance.pendingTransition

    if (!pendingTransition) {
      logger.warn('No pending transition found during resume')
      instance.status = 'RUNNING'
      await trx.flush()

      // Close an active AUTOMATED StepInstance when resuming step-level async activities
      if (typeof trx.findOne === 'function') {
        const activeAutomatedStep = await trx.findOne(StepInstance, {
          workflowInstanceId: instance.id,
          branchInstanceId: null,
          stepId: instance.currentStepId,
          stepType: 'AUTOMATED',
          status: 'ACTIVE',
          tenantId: instance.tenantId,
          organizationId: instance.organizationId,
        })
        if (
          activeAutomatedStep &&
          activeAutomatedStep.status === 'ACTIVE' &&
          activeAutomatedStep.stepType === 'AUTOMATED'
        ) {
          const { exitStep } = await import('./step-handler')
          if (typeof exitStep === 'function') {
            await exitStep(trx, activeAutomatedStep, {
              stepType: 'AUTOMATED',
              completedActivities,
            })
          }
        }
      }

      await logWorkflowEvent(trx, {
        workflowInstanceId: instanceId,
        eventType: 'WORKFLOW_RESUMED',
        eventData: {
          reason: 'All async activities completed',
          completedActivities: completedActivities,
        },
        tenantId: instance.tenantId,
        organizationId: instance.organizationId,
      })

      return { outcome: 'resumed', waitCleared: true, continueExecution: true }
    }

    logger.debug('Completing pending transition', {
      toStepId: pendingTransition.toStepId,
      fromStepId: instance.currentStepId,
    })

    const definition = await findDefinitionForInstance(trx, instance)
    if (!definition) {
      throw new WorkflowExecutionError(
        `Workflow definition not found: ${instance.definitionId}`,
        'DEFINITION_NOT_FOUND',
        { definitionId: instance.definitionId }
      )
    }

    const step = definition.definition.steps.find(s => s.stepId === pendingTransition.toStepId)
    const resumedFromStepId = instance.currentStepId

    instance.currentStepId = pendingTransition.toStepId
    instance.status = 'RUNNING'
    instance.pendingTransition = null
    instance.updatedAt = new Date()
    await trx.flush()

    await logWorkflowEvent(trx, {
      workflowInstanceId: instance.id,
      eventType: 'STEP_ENTERED',
      eventData: {
        stepId: pendingTransition.toStepId,
        stepName: step?.stepName,
        stepType: step?.stepType,
      },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })

    await logWorkflowEvent(trx, {
      workflowInstanceId: instanceId,
      eventType: 'WORKFLOW_RESUMED',
      eventData: {
        reason: 'Async activities completed, resuming pending transition',
        completedActivities: completedActivities,
        completedTransitionTo: pendingTransition.toStepId,
      },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })

    // The async-resume path runs inside a worker, so it re-resolves the actor
    // from the definition exactly as the main loop does — otherwise a granted
    // workflow would revert to the starting user's identity the moment one of
    // its activities went async.
    const resumeDefinition = await findDefinitionForInstance(trx, instance)
    const resumeUserId = resumeDefinition
      ? await resolveRunActorUserId(trx, resumeDefinition, undefined, instance)
      : resolveWorkflowExecutionUserId(undefined, instance)
    const { executeStep } = await import('./step-handler')
    const stepResult = await executeStep(
      trx,
      instance,
      pendingTransition.toStepId,
      {
        workflowContext: instance.context || {},
        userId: resumeUserId,
      },
      container
    )

    if (stepResult.status === 'FAILED') {
      const handled = await handleExecutedStepFailure(trx, container, instance, {
        failedStepId: pendingTransition.toStepId,
        fromStepId: resumedFromStepId,
        error: stepResult.error,
        details: stepResult.details,
        errorCode: stepResult.errorCode,
        userId: resumeUserId,
        definition,
      })
      return {
        outcome: handled.continueExecution ? 'resumed' : 'failed',
        waitCleared: true,
        continueExecution: handled.continueExecution,
      }
    }

    return { outcome: 'resumed', waitCleared: true, continueExecution: true }
  }

  let waitCleared = false
  let resumeOutcome: AsyncActivityReconcileOutcome = 'error'
  try {
    const resumeResult = typeof transactionalEm.transactional === 'function'
      ? await transactionalEm.transactional((trx) => runResume(trx))
      : await runResume(em)

    waitCleared = resumeResult.waitCleared
    resumeOutcome = resumeResult.outcome

    if (resumeResult.continueExecution) {
      await executeWorkflow(em, container, instanceId)
    }
    return { outcome: resumeResult.outcome, waitCleared: resumeResult.waitCleared }
  } catch (error) {
    return { outcome: waitCleared ? resumeOutcome : 'error', waitCleared, error }
  }
}

export async function resumeWorkflowAfterActivities(
  em: EntityManager,
  container: AwilixContainer,
  instanceId: string,
  branchInstanceId?: string | null
): Promise<void> {
  const result = await reconcileWorkflowAfterActivities(em, container, instanceId, branchInstanceId)
  if (result.error !== undefined) throw result.error
  if (!branchInstanceId) {
    if (result.outcome === 'not_waiting') {
      throw new Error('Workflow instance not waiting for activities')
    }
    if (result.outcome === 'pending') {
      throw new Error('Activities still pending')
    }
  }
}

/**
 * A step entered OUTSIDE `executeTransition` (the async resume, a rerun from
 * step) gets none of the step-failure handling the transition handler applies
 * to a FAILED step, so it has to be applied here: `continueWithFallback`
 * advances with the fallback in context, every other directive goes through
 * `handleTransitionFailure`. The step's `details` travel with the failure so the
 * run keeps its localizable diagnostic.
 */
export async function handleExecutedStepFailure(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  failure: {
    failedStepId: string
    fromStepId: string | null
    error?: string
    details?: unknown
    errorCode?: TransitionExecutionResult['errorCode']
    userId?: string
    definition: WorkflowDefinition
    source?: string
  }
): Promise<{ continueExecution: boolean }> {
  const error = failure.error || 'Step execution failed'
  const source = failure.source ?? 'asyncResume'
  const handling = resolveStepFailureHandling(failure.definition.definition, failure.failedStepId)

  if (handling.kind === 'continue') {
    await logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      eventType: 'ERROR_DIRECTIVE_APPLIED',
      eventData: {
        stepId: failure.failedStepId,
        directive: 'continueWithFallback',
        source,
        error,
        hasFallbackValue: handling.fallbackValue !== undefined,
      },
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
    if (handling.fallbackValue !== undefined) {
      instance.context = {
        ...(instance.context || {}),
        [failure.failedStepId]: handling.fallbackValue,
      }
      instance.updatedAt = new Date()
      await em.flush()
    }
    return { continueExecution: true }
  }

  const { buildFailureRouting } = await import('./transition-handler')
  const outcome = await handleTransitionFailure(
    em,
    container,
    instance,
    {
      error,
      errorCode: failure.errorCode,
      ...(failure.details !== undefined ? { details: failure.details } : {}),
      ...buildFailureRouting(handling, failure.failedStepId),
    },
    {
      evalContext: { workflowContext: instance.context || {}, userId: failure.userId },
      fromStepId: failure.fromStepId,
      toStepId: failure.failedStepId,
      source,
    }
  )
  return {
    continueExecution: outcome.kind === 'errorRouted' || outcome.kind === 'errorHandlerStarted',
  }
}

function buildStepFailureRouting(
  handling: ReturnType<typeof resolveStepFailureHandling>,
  failedStepId: string,
): Pick<
  TransitionExecutionResult,
  'failedStepId' | 'errorRoute' | 'parkForAttention' | 'errorHandlerStepId'
> {
  if (handling.kind === 'route' && typeof handling.transition.toStepId === 'string') {
    return {
      failedStepId,
      errorRoute: {
        transitionId: handling.transition.transitionId,
        toStepId: handling.transition.toStepId,
      },
    }
  }
  if (handling.kind === 'park') return { failedStepId, parkForAttention: true }
  if (handling.kind === 'handlerStep') return { failedStepId, errorHandlerStepId: handling.stepId }
  return {}
}

/**
 * Check if workflow definition has any compensatable activities
 */
function checkIfCompensationNeeded(definition: WorkflowDefinition): boolean {
  // Check if any transition activities have compensation defined
  for (const transition of definition.definition.transitions || []) {
    if (transition.activities) {
      for (const activity of transition.activities) {
        if (activity.compensation?.activityId) {
          return true
        }
      }
    }
  }

  // Check if any AUTOMATED step activities have compensation defined
  for (const step of definition.definition.steps || []) {
    if (step.activities) {
      for (const activity of step.activities) {
        if (activity.compensation?.activityId) {
          return true
        }
      }
    }
  }

  // Check root-level activities (legacy)
  if (definition.definition.activities) {
    for (const activity of definition.definition.activities) {
      if (activity.compensation?.activityId) {
        return true
      }
    }
  }

  return false
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Get workflow instance by ID.
 *
 * SECURITY: this helper is NOT tenant-scoped. It is an internal lookup whose
 * callers are expected to have resolved and enforced the scope already. Never
 * reach it directly from an HTTP handler — use a scoped query (see
 * `updateWorkflowContextScoped`) so a cross-tenant id cannot resolve.
 *
 * @param em - Entity manager
 * @param instanceId - Workflow instance ID
 * @returns Workflow instance or null if not found
 */
export async function getWorkflowInstance(
  em: EntityManager,
  instanceId: string
): Promise<WorkflowInstance | null> {
  return findOneWithDecryption(em as PostgreSqlEntityManager, WorkflowInstance, { id: instanceId })
}

const workflowStepInstanceIdSchema = z.string().uuid()

/** Verify that the exact step occurrence belongs to the named live workflow instance and scope. */
export async function hasWorkflowStepReference(
  em: PostgreSqlEntityManager,
  scope: { tenantId: string; organizationId: string },
  workflowInstanceId: string,
  stepId: string,
  stepInstanceId: string,
): Promise<boolean> {
  if (!workflowStepInstanceIdSchema.safeParse(stepInstanceId).success) return false
  const workflow = await findOneWithDecryption(
    em, WorkflowInstance, { id: workflowInstanceId, ...scope, deletedAt: null }, { fields: ['id'] }, scope,
  )
  if (!workflow) return false
  const step = await findOneWithDecryption(
    em, StepInstance, { id: stepInstanceId, workflowInstanceId, stepId, ...scope }, { fields: ['id'] }, scope,
  )
  return step != null
}

async function getWorkflowInstanceForExecution(
  em: EntityManager,
  instanceId: string,
  options?: { refresh?: boolean }
): Promise<WorkflowInstance | null> {
  return findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowInstance,
    { id: instanceId },
    {
      lockMode: LockMode.PESSIMISTIC_WRITE,
      ...(options?.refresh ? { refresh: true } : {}),
    }
  )
}

/**
 * Update workflow context with new data.
 *
 * SECURITY: builds on the UNSCOPED {@link getWorkflowInstance} and therefore
 * performs no tenant/organization filtering of its own. It is preserved as-is
 * for backward compatibility (it is a DI-exposed surface). HTTP handlers MUST
 * use {@link updateWorkflowContextScoped} instead.
 *
 * @param em - Entity manager
 * @param instanceId - Workflow instance ID
 * @param updates - Context updates (merged with existing context)
 */
export async function updateWorkflowContext(
  em: EntityManager,
  instanceId: string,
  updates: Record<string, any>
): Promise<void> {
  const instance = await getWorkflowInstance(em, instanceId)
  if (!instance) {
    throw new WorkflowExecutionError(
      `Workflow instance not found: ${instanceId}`,
      'INSTANCE_NOT_FOUND',
      { instanceId }
    )
  }

  instance.context = {
    ...instance.context,
    ...updates,
  }
  instance.updatedAt = new Date()

  await em.flush()
}

/**
 * Context keys the engine owns. A caller-supplied patch may never write them:
 * `__result` carries the terminal workflow result, `_pendingAsyncActivities`
 * tracks in-flight async activity jobs, `__park` marks a parked agent step, and
 * `__agentOutcome` / `__guardrailBlock` drive agent outcome routing (#10609).
 * Overwriting any of them would corrupt a running instance, so they are
 * rejected rather than silently dropped.
 */
export const RESERVED_WORKFLOW_CONTEXT_KEYS: readonly string[] = [
  '__result',
  '__proto__',
  '__trigger',
  'prototype',
  'constructor',
  '_pendingAsyncActivities',
  '__park',
  WORKFLOW_ERROR_CONTEXT_KEY,
  WORKFLOW_AGENT_OUTCOME_CONTEXT_KEY,
  WORKFLOW_GUARDRAIL_BLOCK_CONTEXT_KEY,
]

export function findReservedContextKeys(updates: Record<string, unknown>): string[] {
  return Object.keys(updates).filter((key) => RESERVED_WORKFLOW_CONTEXT_KEYS.includes(key))
}

export interface UpdateWorkflowContextScopedOptions {
  instanceId: string
  tenantId: string
  organizationId: string
  updates: Record<string, unknown>
  /**
   * Optional version check, awaited with the freshly loaded row's `updatedAt`
   * before the patch is applied. HTTP callers pass
   * `enforceCommandOptimisticLockWithGuards` here so a stale write 409s instead
   * of silently clobbering a concurrent context change.
   */
  assertVersion?: (current: Date | null | undefined) => void | Promise<void>
}

/**
 * Tenant/organization-scoped sibling of {@link updateWorkflowContext}: the
 * scope is part of the lookup, so a cross-tenant instance id resolves to
 * nothing and the caller returns a 404 rather than reading or writing another
 * tenant's run. Shallow merge, consistent with the legacy helper.
 */
export async function updateWorkflowContextScoped(
  em: EntityManager,
  options: UpdateWorkflowContextScopedOptions
): Promise<WorkflowInstance> {
  const { instanceId, tenantId, organizationId, updates, assertVersion } = options

  const reserved = findReservedContextKeys(updates)
  if (reserved.length > 0) {
    throw new WorkflowExecutionError(
      `Reserved workflow context keys cannot be written: ${reserved.join(', ')}`,
      'RESERVED_CONTEXT_KEY',
      { instanceId, reserved }
    )
  }

  const instance = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowInstance,
    { id: instanceId, tenantId, organizationId, deletedAt: null },
    undefined,
    { tenantId, organizationId }
  )
  if (!instance) {
    throw new WorkflowExecutionError(
      `Workflow instance not found: ${instanceId}`,
      'INSTANCE_NOT_FOUND',
      { instanceId }
    )
  }

  if (instance.status !== 'RUNNING' && instance.status !== 'PAUSED' && instance.status !== 'FORKED') {
    throw new WorkflowExecutionError(
      `Workflow instance is not accepting context updates: ${instance.status}`,
      'INSTANCE_NOT_UPDATABLE',
      { instanceId, status: instance.status }
    )
  }

  if (assertVersion) await assertVersion(instance.updatedAt)

  instance.context = {
    ...instance.context,
    ...updates,
  }
  instance.updatedAt = new Date()

  await em.flush()

  return instance
}

// findWorkflowDefinition is imported from ./find-definition

/**
 * Log workflow event to event sourcing table
 *
 * @param em - Entity manager
 * @param event - Event data
 */
async function logWorkflowEvent(
  em: EntityManager,
  event: {
    workflowInstanceId: string
    stepInstanceId?: string
    branchInstanceId?: string
    eventType: string
    eventData: any
    userId?: string
    tenantId: string
    organizationId: string
  }
): Promise<WorkflowEvent> {
  const workflowEvent = em.create(WorkflowEvent, {
    ...event,
    occurredAt: new Date(),
  })

  await em.persist(workflowEvent).flush()
  return workflowEvent
}
