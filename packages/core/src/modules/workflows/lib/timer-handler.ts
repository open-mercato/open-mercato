/**
 * Timer Handler Service
 *
 * Fires timers for WAIT_FOR_TIMER steps: resumes a paused workflow instance
 * when its scheduled timer job is processed by the activity worker.
 */

import { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { WorkflowInstance, WorkflowDefinition, StepInstance } from '../data/entities'
import type * as eventLoggerModule from './event-logger'
import type * as stepHandlerModule from './step-handler'
import type * as transitionHandlerModule from './transition-handler'
import type * as workflowExecutorModule from './workflow-executor'
import { resolveWorkflowDefinitionExecutionUserId } from './definition-grant'
import { resolveCodeDefinitionForInstance } from './find-definition'
import { emitInstanceParkTransition } from './instance-lifecycle-events'
import { observeInstanceWait, resumeObservedInstanceWait } from './instance-resume-claim'
import { excludeNonNormalTransitions } from './route-kinds'
import { normalizeWorkflowUserId } from './unattended-initiator'

export interface FireTimerOptions {
  instanceId: string
  stepInstanceId?: string
  branchInstanceId?: string | null
  userId?: string
  tenantId: string
  organizationId: string
}

export class TimerError extends Error {
  constructor(
    message: string,
    public code: string,
    public details?: any
  ) {
    super(message)
    this.name = 'TimerError'
  }
}

/**
 * Fire a timer and resume workflow execution.
 *
 * Mirrors `sendSignal` from signal-handler.ts — verifies the instance is
 * paused at a WAIT_FOR_TIMER step, logs TIMER_FIRED, exits the step, then
 * executes auto transitions and resumes the workflow.
 */
export async function fireTimer(
  em: EntityManager,
  container: AwilixContainer,
  options: FireTimerOptions
): Promise<void> {
  const { instanceId, stepInstanceId, branchInstanceId, userId, tenantId, organizationId } = options

  const eventLogger = container.resolve<typeof eventLoggerModule>('eventLogger')
  const stepHandler = container.resolve<typeof stepHandlerModule>('stepHandler')
  const transitionHandler = container.resolve<typeof transitionHandlerModule>('transitionHandler')
  const workflowExecutor = container.resolve<typeof workflowExecutorModule>('workflowExecutor')

  // Branch-scoped timer: the instance is FORKED and the branch is PAUSED at the
  // WAIT_FOR_TIMER step. Atomically claim and resume the branch plus record
  // TIMER_FIRED inside one transaction so duplicate deliveries write nothing,
  // then drive the parallel loop after commit.
  if (branchInstanceId) {
    const firedAt = new Date().toISOString()
    const { resumeBranch } = await import('./parallel-handler')
    const transactionalEm = em as EntityManager & {
      transactional?: <T>(cb: (trx: EntityManager) => Promise<T>) => Promise<T>
    }
    const runInTx = <T>(cb: (trx: EntityManager) => Promise<T>): Promise<T> =>
      typeof transactionalEm.transactional === 'function' ? transactionalEm.transactional(cb) : cb(em)

    const resumed = await runInTx(async (trx) => {
      const didResume = await resumeBranch(trx, {
        instanceId,
        branchInstanceId,
        tenantId,
        organizationId,
        exitStepInstanceId: stepInstanceId,
        exitOutput: { firedAt },
        requireActiveExitStep: Boolean(stepInstanceId),
        expectedStepType: 'WAIT_FOR_TIMER',
        expectedBranchStatuses: ['PAUSED'],
      })
      if (!didResume) return false

      await eventLogger.logWorkflowEvent(trx, {
        workflowInstanceId: instanceId,
        stepInstanceId,
        branchInstanceId,
        eventType: 'TIMER_FIRED',
        eventData: { firedAt, branch: true },
        userId,
        tenantId,
        organizationId,
      })
      return true
    })
    if (resumed) {
      await workflowExecutor.executeWorkflow(em, container, instanceId, { userId })
    }
    return
  }

  const instance = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowInstance,
    {
      id: instanceId,
      tenantId,
      organizationId,
    },
    undefined,
    { tenantId, organizationId },
  )

  if (!instance) {
    if (stepInstanceId) return
    throw new TimerError(
      'Workflow instance not found',
      'INSTANCE_NOT_FOUND',
      { instanceId }
    )
  }

  if (instance.status !== 'PAUSED') {
    // Queue-driven timer deliveries carry `stepInstanceId`: if the workflow was
    // cancelled, completed, failed, or already advanced past this timer, treat
    // the stale delayed job as a clean no-op instead of dead-lettering it.
    if (stepInstanceId) return
    throw new TimerError(
      'Workflow is not paused',
      'WORKFLOW_NOT_PAUSED',
      { instanceId, status: instance.status }
    )
  }

  const observedWait = observeInstanceWait(instance)

  // Preserve soft-deleted definitions for in-flight pinned instances (matching
  // findDefinitionForInstance) while keeping tenant/org scoping and decryption.
  const definition = (await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowDefinition,
    {
      id: instance.definitionId,
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    },
    undefined,
    { tenantId: instance.tenantId, organizationId: instance.organizationId },
  )) ?? resolveCodeDefinitionForInstance(instance)
  if (!definition) {
    throw new TimerError(
      'Workflow definition not found',
      'DEFINITION_NOT_FOUND',
      { definitionId: instance.definitionId }
    )
  }

  const currentStep = definition.definition.steps.find(
    (s: any) => s.stepId === instance.currentStepId
  )

  if (!currentStep || currentStep.stepType !== 'WAIT_FOR_TIMER') {
    if (stepInstanceId) return
    throw new TimerError(
      'Workflow is not waiting for timer',
      'NOT_WAITING_FOR_TIMER',
      { instanceId, currentStepId: instance.currentStepId }
    )
  }

  const instanceScope = { tenantId: instance.tenantId, organizationId: instance.organizationId }
  const stepInstance = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    StepInstance,
    {
      ...instanceScope,
      ...(stepInstanceId ? { id: stepInstanceId } : {}),
      workflowInstanceId: instance.id,
      branchInstanceId: null,
      stepId: currentStep.stepId,
      stepType: 'WAIT_FOR_TIMER',
      status: 'ACTIVE',
    },
    undefined,
    instanceScope,
  )
  if (stepInstanceId && !stepInstance) return

  // Two deliveries of one timer job both pass the PAUSED check above, so
  // leaving the wait is a claim on the observed wait, taken BEFORE anything is
  // written: only the winner records TIMER_FIRED, exits the step, drives the
  // transition and publishes `resumed`. The claim also has to precede the
  // transition — the executor's defense-in-depth PAUSED check would otherwise
  // stop the run at the very first step the timer traverses. A failure while
  // recording the fire rolls back the claim so a retry can still win it.
  const now = new Date()
  const resumed = await resumeObservedInstanceWait(em, instance, observedWait, async (trx) => {
    instance.updatedAt = now

    await eventLogger.logWorkflowEvent(trx, {
      workflowInstanceId: instance.id,
      stepInstanceId,
      eventType: 'TIMER_FIRED',
      eventData: {
        stepId: instance.currentStepId,
        firedAt: now.toISOString(),
      },
      userId,
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })

    if (stepInstance) {
      await stepHandler.exitStep(trx, stepInstance, {
        firedAt: now.toISOString(),
      })
    }
  })
  if (!resumed) return

  const fallbackActorUserId =
    normalizeWorkflowUserId(userId) ??
    normalizeWorkflowUserId(instance.metadata?.initiatedBy) ??
    undefined
  const actorUserId =
    (await resolveWorkflowDefinitionExecutionUserId(
      em as unknown as PostgreSqlEntityManager,
      definition,
      fallbackActorUserId,
    )) ?? undefined

  const outgoingNormal = excludeNonNormalTransitions<{ fromStepId: string; kind?: string; trigger: string }>(
    definition.definition.transitions || [],
  ).filter(transition => transition.fromStepId === instance.currentStepId)
  const autoTransitions = outgoingNormal.filter(transition => transition.trigger === 'auto')
  const hasManualTransition = outgoingNormal.some(transition => transition.trigger === 'manual')

  const parkNoValidTransition = async (reasonDetail: string): Promise<void> => {
    if (hasManualTransition) {
      await em.flush()
      return
    }
    const parkAt = new Date()
    const previousStatus = instance.status
    instance.status = 'PAUSED'
    instance.pausedAt = parkAt
    instance.errorMessage = reasonDetail
    instance.metadata = {
      ...(instance.metadata || {}),
      attention: {
        reason: 'NO_VALID_TRANSITION',
        stepId: instance.currentStepId,
        error: reasonDetail,
        at: parkAt.toISOString(),
      },
    }
    instance.updatedAt = parkAt
    await em.flush()
    await eventLogger.logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      stepInstanceId,
      eventType: 'ERROR_PARKED',
      eventData: {
        stepId: instance.currentStepId,
        reason: 'NO_VALID_TRANSITION',
        error: reasonDetail,
        source: 'timer',
      },
      userId: actorUserId,
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
    await emitInstanceParkTransition(em, instance, previousStatus)
  }

  if (autoTransitions.length === 0) {
    await parkNoValidTransition(`No outgoing automatic transition from WAIT_FOR_TIMER step "${instance.currentStepId}"`)
    return
  }

  const transitionContext = {
    container,
    workflowContext: instance.context,
    userId: actorUserId,
  }

  const validTransitions = await transitionHandler.findValidTransitions(
    em,
    instance,
    instance.currentStepId,
    transitionContext
  )

  const firstValidTransition = validTransitions.find((t) => t.isValid)

  if (!firstValidTransition || !firstValidTransition.transition) {
    await parkNoValidTransition(`No valid outgoing automatic transition from WAIT_FOR_TIMER step "${instance.currentStepId}"`)
    return
  }

  const transitionResult = await transitionHandler.executeTransition(
    em,
    container,
    instance,
    instance.currentStepId,
    firstValidTransition.transition.toStepId,
    { ...transitionContext, transitionId: firstValidTransition.transition.transitionId },
  )

  if (!transitionResult.success) {
    const { handleTransitionFailure } = await import('./workflow-executor')
    const failure = await handleTransitionFailure(em, container, instance, transitionResult, {
      evalContext: transitionContext,
      fromStepId: firstValidTransition.transition.fromStepId,
      toStepId: firstValidTransition.transition.toStepId,
      source: 'timer',
    })
    if (failure.kind === 'parked') return
    if (failure.kind === 'failed') {
      throw new TimerError(
        'Transition failed after timer fired',
        'TRANSITION_FAILED',
        { error: transitionResult.error }
      )
    }
  }

  await workflowExecutor.executeWorkflow(em, container, instance.id, { userId: actorUserId })
}
