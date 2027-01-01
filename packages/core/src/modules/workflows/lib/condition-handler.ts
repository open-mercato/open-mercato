/**
 * Condition Handler Service
 *
 * Drives WAIT_FOR_CONDITION steps: a step that pauses a workflow (or a single
 * parallel branch) until a boolean predicate over the run context holds.
 *
 * Two paths resume a waiter:
 *  - `wakeConditionWaiters` — the event-driven fast path, called by the scoped
 *    context-write endpoint right after a patch is merged.
 *  - `evaluateWaitCondition` — the durability backstop, dispatched by the
 *    activity worker from a delayed `kind: 'condition'` queue job. It also
 *    owns timeout enforcement, so a wait can never hang forever.
 *
 * The predicate reuses the business_rules ConditionExpression language and
 * `ruleEvaluator.evaluateConditions` — the same evaluator that backs transition
 * conditions — so there is no second expression dialect.
 */

import { emitStepChanged } from './step-state-events'
import { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import * as ruleEvaluator from '../../business_rules/lib/rule-evaluator'
import {
  WorkflowInstance,
  WorkflowDefinition,
  WorkflowBranchInstance,
  StepInstance,
} from '../data/entities'
import { resolveWorkflowDefinitionExecutionUserId } from './definition-grant'
import { parseDuration } from './duration'
import { resolveCodeDefinitionForInstance } from './find-definition'
import { branchToken, rootToken, tokenReadContext } from './execution-token'
import { excludeNonNormalTransitions } from './route-kinds'
import { normalizeWorkflowUserId } from './unattended-initiator'
import type * as eventLoggerModule from './event-logger'
import type * as stepHandlerModule from './step-handler'
import type * as transitionHandlerModule from './transition-handler'
import type * as workflowExecutorModule from './workflow-executor'
import { emitInstanceParkTransition } from './instance-lifecycle-events'

export const CONDITION_STEP_TYPE = 'WAIT_FOR_CONDITION'

const CLAIMED_BY_CONCURRENT_DELIVERY = 'CLAIMED_BY_CONCURRENT_DELIVERY'

export const DEFAULT_CONDITION_POLL_INTERVAL_MS = 30_000
export const MIN_CONDITION_POLL_INTERVAL_MS = 5_000
export const MAX_CONDITION_POLL_INTERVAL_MS = 3_600_000
export const DEFAULT_MAX_CONDITION_ATTEMPTS = 1000

export class ConditionWaitError extends Error {
  constructor(
    message: string,
    public code: string,
    public details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'ConditionWaitError'
  }
}

export type ConditionTimeoutBehaviour = 'FAIL' | 'CONTINUE'

export interface WaitForConditionConfig {
  condition: unknown
  timeout: string
  timeoutMs: number
  onTimeout: ConditionTimeoutBehaviour
  pollIntervalMs: number
}

export type ConditionWokenBy = 'immediate' | 'poll' | 'context-write'

export interface EvaluateWaitConditionOptions {
  instanceId: string
  stepInstanceId: string
  branchInstanceId?: string | null
  deadlineAt: string
  attempt: number
  userId?: string
  tenantId: string
  organizationId: string
}

export type WaitConditionOutcome = 'met' | 'pending' | 'timed_out' | 'noop'

export interface WaitConditionEvaluationResult {
  outcome: WaitConditionOutcome
  reason?: string
}

export interface WakeConditionWaitersOptions {
  instanceId: string
  tenantId: string
  organizationId: string
  userId?: string
}

export interface WakeConditionWaitersResult {
  woken: string[]
}

/**
 * Hard cap on poll re-enqueues, so a never-satisfiable predicate cannot
 * saturate the queue even if the deadline arithmetic is somehow skewed.
 */
export function resolveMaxConditionAttempts(): number {
  const raw = process.env.OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS
  if (!raw) return DEFAULT_MAX_CONDITION_ATTEMPTS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_CONDITION_ATTEMPTS
  return parsed
}

/**
 * The attempt cap one waiter actually gets: the configured floor, raised to the
 * number of polls its own timeout needs (`timeoutMs / pollIntervalMs`, plus
 * the entry poll). A fixed 1000 would force a 90-day wait polled hourly to
 * time out after ~42 days. The deadline still ends the wait first; this only
 * bounds a loop whose deadline arithmetic went wrong.
 */
export function resolveConditionAttemptCap(
  config: Pick<WaitForConditionConfig, 'timeoutMs' | 'pollIntervalMs'>
): number {
  const floor = resolveMaxConditionAttempts()
  if (!(config.timeoutMs > 0) || !(config.pollIntervalMs > 0)) return floor
  return Math.max(floor, Math.ceil(config.timeoutMs / config.pollIntervalMs) + 1)
}

/**
 * Read and normalise a WAIT_FOR_CONDITION step's config. Fails closed: the
 * predicate and the timeout are both mandatory, and the poll interval is
 * clamped into its supported range and never allowed past the deadline.
 */
export function readWaitForConditionConfig(stepDef: unknown): WaitForConditionConfig {
  const step = (stepDef ?? {}) as { stepId?: string; config?: Record<string, unknown> | null }
  const config = (step.config ?? {}) as Record<string, unknown>

  const condition = config.condition
  if (condition == null) {
    throw new ConditionWaitError(
      'WAIT_FOR_CONDITION requires a "condition" expression',
      'CONDITION_CONFIG_MISSING',
      { stepId: step.stepId }
    )
  }

  const timeout = config.timeout
  if (typeof timeout !== 'string' || timeout.length === 0) {
    throw new ConditionWaitError(
      'WAIT_FOR_CONDITION requires a "timeout" ISO 8601 duration',
      'CONDITION_TIMEOUT_MISSING',
      { stepId: step.stepId }
    )
  }

  let timeoutMs: number
  try {
    timeoutMs = parseDuration(timeout)
  } catch {
    throw new ConditionWaitError(
      `WAIT_FOR_CONDITION invalid "timeout" duration: ${timeout}`,
      'CONDITION_TIMEOUT_INVALID',
      { stepId: step.stepId, timeout }
    )
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ConditionWaitError(
      `WAIT_FOR_CONDITION "timeout" must be a positive duration: ${timeout}`,
      'CONDITION_TIMEOUT_INVALID',
      { stepId: step.stepId, timeout }
    )
  }

  const onTimeout: ConditionTimeoutBehaviour = config.onTimeout === 'CONTINUE' ? 'CONTINUE' : 'FAIL'

  const rawPollInterval =
    typeof config.pollIntervalMs === 'number' && Number.isFinite(config.pollIntervalMs)
      ? config.pollIntervalMs
      : DEFAULT_CONDITION_POLL_INTERVAL_MS
  const clampedPollInterval = Math.min(
    Math.max(rawPollInterval, MIN_CONDITION_POLL_INTERVAL_MS),
    MAX_CONDITION_POLL_INTERVAL_MS
  )

  return {
    condition,
    timeout,
    timeoutMs,
    onTimeout,
    pollIntervalMs: Math.min(clampedPollInterval, timeoutMs),
  }
}

/**
 * Evaluate a wait predicate against a read context. Shared by the step handler
 * (entry evaluation) and both resume paths, so all three agree on semantics.
 */
export async function evaluateConditionExpression(params: {
  condition: unknown
  data: Record<string, unknown>
  instanceId: string
  userId?: string
}): Promise<boolean> {
  const evaluationContext: ruleEvaluator.RuleEvaluationContext = {
    entityType: 'workflow:wait_condition',
    entityId: params.instanceId,
    user: params.userId ? { id: params.userId } : undefined,
  }
  return await ruleEvaluator.evaluateConditions(params.condition, params.data, evaluationContext)
}

/** Read context a waiter's predicate sees — instance context, branch overlay included. */
export function conditionReadContext(
  instance: WorkflowInstance,
  branch: WorkflowBranchInstance | null
): Record<string, unknown> {
  const token = branch ? branchToken(instance, branch) : rootToken(instance)
  return tokenReadContext(token)
}

async function loadDefinitionForInstance(
  em: EntityManager,
  instance: WorkflowInstance
): Promise<WorkflowDefinition | null> {
  // Preserve soft-deleted definitions for in-flight pinned instances (matching
  // findDefinitionForInstance) while keeping tenant/org scoping and decryption.
  const stored = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowDefinition,
    {
      id: instance.definitionId,
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    },
    undefined,
    { tenantId: instance.tenantId, organizationId: instance.organizationId }
  )
  return stored ?? resolveCodeDefinitionForInstance(instance)
}

function findStepDefinition(definition: WorkflowDefinition, stepId: string): Record<string, unknown> | null {
  const steps = (definition.definition?.steps ?? []) as Array<Record<string, unknown>>
  return steps.find((step) => step.stepId === stepId) ?? null
}

function waitedMsSince(stepInstance: StepInstance, now: number): number {
  const enteredAt = stepInstance.enteredAt ? stepInstance.enteredAt.getTime() : now
  return Math.max(0, now - enteredAt)
}

interface ResolvedWaiter {
  stepInstance: StepInstance
  branch: WorkflowBranchInstance | null
  stepDef: Record<string, unknown>
  config: WaitForConditionConfig
}

async function loadBranch(
  em: EntityManager,
  instance: WorkflowInstance,
  branchInstanceId: string
): Promise<WorkflowBranchInstance | null> {
  return await em.findOne(WorkflowBranchInstance, {
    id: branchInstanceId,
    workflowInstanceId: instance.id,
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })
}

const ACTIVE_WAIT_OCCURRENCE_SQL = `exists (
  select 1 from step_instances
  where id = ? and workflow_instance_id = ? and tenant_id = ? and organization_id = ?
    and step_type = '${CONDITION_STEP_TYPE}' and status = 'ACTIVE'
)`

function waitOccurrenceParams(instance: WorkflowInstance, stepInstance: StepInstance): unknown[] {
  return [stepInstance.id, instance.id, instance.tenantId, instance.organizationId]
}

async function executeConditionalUpdate(em: EntityManager, sql: string, params: unknown[]): Promise<number> {
  const result = (await (em as unknown as PostgreSqlEntityManager).execute(sql, params, 'run')) as
    | { affectedRows?: number; rowCount?: number }
    | undefined
  return result?.affectedRows ?? result?.rowCount ?? 0
}

/**
 * Take the instance row lock the executor takes (`getWorkflowInstanceForExecution`
 * selects it FOR UPDATE). Holding it for the claim and the step outcome
 * serializes ending a wait with every executor pass over the same run: a
 * sibling branch resumed meanwhile cannot run the fork loop until the waiter
 * is either fully exited or still fully parked.
 */
async function lockInstanceRow(em: EntityManager, instance: WorkflowInstance): Promise<void> {
  await (em as unknown as PostgreSqlEntityManager).execute(
    `select id from workflow_instances where id = ? and tenant_id = ? and organization_id = ? for update`,
    [instance.id, instance.tenantId, instance.organizationId],
    'all'
  )
}

/**
 * Claim ONE occurrence of a condition wait before any side effect of resuming
 * it. The poll backstop and the event-driven wake can both reach the same
 * waiter, and a run can be cancelled between the load and the resume, so the
 * claim is a single conditional UPDATE: the parked row (the instance for a root
 * waiter, the branch for a branch waiter) leaves PAUSED only while the very
 * step instance this delivery resolved is still the ACTIVE wait. A stale
 * delivery addressed to an earlier occurrence of the same step therefore
 * cannot consume a later one, and a cancelled run is never resurrected.
 */
async function claimConditionWait(
  em: EntityManager,
  instance: WorkflowInstance,
  stepInstance: StepInstance,
  branch: WorkflowBranchInstance | null,
  resumeInstance: boolean,
): Promise<boolean> {
  const claimedAt = new Date()
  if (branch) {
    const claimed = await executeConditionalUpdate(
      em,
      `update workflow_branch_instances
         set status = 'ACTIVE', pending_transition = null, updated_at = ?
       where id = ? and workflow_instance_id = ? and tenant_id = ? and organization_id = ?
         and status = 'PAUSED'
         and exists (
           select 1 from workflow_instances
           where id = ? and tenant_id = ? and organization_id = ?
             and status in ('RUNNING', 'PAUSED', 'FORKED')
         )
         and ${ACTIVE_WAIT_OCCURRENCE_SQL}`,
      [
        claimedAt,
        branch.id,
        instance.id,
        instance.tenantId,
        instance.organizationId,
        instance.id,
        instance.tenantId,
        instance.organizationId,
        ...waitOccurrenceParams(instance, stepInstance),
      ]
    )
    if (claimed === 0) return false
    branch.status = 'ACTIVE'
    branch.pendingTransition = null
    branch.updatedAt = claimedAt
    return true
  }

  const nextStatus = resumeInstance ? 'RUNNING' : 'PAUSED'
  const claimed = await executeConditionalUpdate(
    em,
    `update workflow_instances
       set status = '${nextStatus}', updated_at = ?, wait_version = wait_version + 1
     where id = ? and tenant_id = ? and organization_id = ?
       and status = 'PAUSED' and current_step_id = ?
       and ${ACTIVE_WAIT_OCCURRENCE_SQL}`,
    [
      claimedAt,
      instance.id,
      instance.tenantId,
      instance.organizationId,
      stepInstance.stepId,
      ...waitOccurrenceParams(instance, stepInstance),
    ]
  )
  if (claimed === 0) return false
  // Mirror the claimed row onto the identity-mapped entity so later flushes
  // cannot write the pre-claim status back.
  instance.status = nextStatus
  instance.updatedAt = claimedAt
  return true
}

type TransactionalEntityManager = EntityManager & {
  transactional?: <TResult>(callback: (trx: EntityManager) => Promise<TResult>) => Promise<TResult>
}

/**
 * End one occurrence of a wait atomically. The instance lock, the claim and
 * `endWait` — every write that takes the step out of ACTIVE (its events, the
 * exit or failure, the branch outcome) — commit as ONE transaction, so no
 * other connection ever observes a claimed wait whose step is still ACTIVE:
 *  - the fork loop never sees a branch ACTIVE while its wait is unfinished
 *    (it runs under the same instance lock, and the claim is invisible until
 *    the step outcome commits with it);
 *  - a failure before the commit rolls the claim back with everything else,
 *    so the wait is parked exactly as before and the concurrent poll — which
 *    waited on the lock instead of reading a transient claim — still owns it.
 * A delivery that loses the claim does nothing at all and reports `false`.
 * Driving the run on happens after the commit, under the executor's own lock.
 */
async function endClaimedConditionWait(
  em: EntityManager,
  waiter: { instance: WorkflowInstance; stepInstance: StepInstance; branch: WorkflowBranchInstance | null },
  endWait: (trx: EntityManager) => Promise<void>,
  resumeInstance = true,
): Promise<boolean> {
  const { instance, stepInstance, branch } = waiter
  const run = async (trx: EntityManager): Promise<boolean> => {
    await lockInstanceRow(trx, instance)
    if (!(await claimConditionWait(trx, instance, stepInstance, branch, resumeInstance))) return false
    await endWait(trx)
    if (!branch && resumeInstance) await emitInstanceParkTransition(trx, instance, 'PAUSED')
    return true
  }
  const transactionalEm = em as TransactionalEntityManager
  if (typeof transactionalEm.transactional !== 'function') return await run(em)
  return await transactionalEm.transactional((trx) => run(trx))
}

/**
 * Log CONDITION_MET (unless this is a CONTINUE-on-timeout) and exit the step.
 * Runs inside `endClaimedConditionWait`'s transaction.
 */
async function exitConditionWait(
  em: EntityManager,
  container: AwilixContainer,
  params: {
    instance: WorkflowInstance
    stepInstance: StepInstance
    branch: WorkflowBranchInstance | null
    attempts: number
    waitedMs: number
    wokenBy: ConditionWokenBy
    timedOut: boolean
    userId?: string
  }
): Promise<void> {
  const { instance, stepInstance, branch, attempts, waitedMs, wokenBy, timedOut, userId } = params

  const eventLogger = container.resolve<typeof eventLoggerModule>('eventLogger')
  const stepHandler = container.resolve<typeof stepHandlerModule>('stepHandler')

  const outputData: Record<string, unknown> = {
    stepType: CONDITION_STEP_TYPE,
    conditionMet: !timedOut,
    attempts,
    waitedMs,
    wokenBy,
  }
  if (timedOut) outputData.timedOut = true

  if (!timedOut) {
    await eventLogger.logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      stepInstanceId: stepInstance.id,
      ...(branch ? { branchInstanceId: branch.id } : {}),
      eventType: 'CONDITION_MET',
      eventData: { stepId: stepInstance.stepId, attempts, waitedMs, wokenBy },
      userId,
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
  }

  await stepHandler.exitStep(em, stepInstance, outputData)
}

/**
 * Drive the workflow on from an exited waiter, after the claim committed.
 * Branch waiters resume only their own branch, so sibling branches are
 * untouched.
 */
async function continueAfterConditionWait(
  em: EntityManager,
  container: AwilixContainer,
  params: {
    instance: WorkflowInstance
    definition: WorkflowDefinition
    stepInstance: StepInstance
    branch: WorkflowBranchInstance | null
    userId?: string
  }
): Promise<void> {
  const { instance, definition, stepInstance, branch, userId } = params

  const eventLogger = container.resolve<typeof eventLoggerModule>('eventLogger')
  const transitionHandler = container.resolve<typeof transitionHandlerModule>('transitionHandler')
  const workflowExecutor = container.resolve<typeof workflowExecutorModule>('workflowExecutor')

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

  if (branch) {
    await workflowExecutor.executeWorkflow(em, container, instance.id, { userId: actorUserId })
    return
  }

  const outgoingNormal = excludeNonNormalTransitions(
    (definition.definition?.transitions ?? []) as Array<Record<string, unknown>>,
  ).filter((transition) => transition.fromStepId === stepInstance.stepId)
  const autoTransitions = outgoingNormal.filter((transition) => transition.trigger === 'auto')
  const hasManualTransition = outgoingNormal.some((transition) => transition.trigger === 'manual')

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
        stepId: stepInstance.stepId,
        error: reasonDetail,
        at: parkAt.toISOString(),
      },
    }
    instance.updatedAt = parkAt
    await em.flush()
    await eventLogger.logWorkflowEvent(em, {
      workflowInstanceId: instance.id,
      stepInstanceId: stepInstance.id,
      eventType: 'ERROR_PARKED',
      eventData: {
        stepId: stepInstance.stepId,
        reason: 'NO_VALID_TRANSITION',
        error: reasonDetail,
        source: 'condition',
      },
      userId: actorUserId,
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
    })
    await emitInstanceParkTransition(em, instance, previousStatus)
  }

  if (autoTransitions.length === 0) {
    await parkNoValidTransition(`No outgoing automatic transition from WAIT_FOR_CONDITION step "${stepInstance.stepId}"`)
    return
  }

  const transitionContext = { container, workflowContext: instance.context, userId: actorUserId }

  const validTransitions = await transitionHandler.findValidTransitions(
    em,
    instance,
    stepInstance.stepId,
    transitionContext
  )
  const firstValidTransition = validTransitions.find((candidate) => candidate.isValid)

  if (!firstValidTransition || !firstValidTransition.transition) {
    await parkNoValidTransition(`No valid outgoing automatic transition from WAIT_FOR_CONDITION step "${stepInstance.stepId}"`)
    return
  }

  // The claim already flipped the instance PAUSED -> RUNNING (#9296): the
  // executor treats a PAUSED instance as parked and would stop the run right
  // after the traversed step.
  const transitionResult = await transitionHandler.executeTransition(
    em,
    container,
    instance,
    stepInstance.stepId,
    firstValidTransition.transition.toStepId,
    { ...transitionContext, transitionId: firstValidTransition.transition.transitionId },
  )

  if (!transitionResult.success) {
    const { handleTransitionFailure } = await import('./workflow-executor')
    const failure = await handleTransitionFailure(em, container, instance, transitionResult, {
      evalContext: transitionContext,
      fromStepId: stepInstance.stepId,
      toStepId: firstValidTransition.transition.toStepId,
      source: 'condition',
    })
    if (failure.kind === 'parked') return
    if (failure.kind === 'failed') {
      throw new ConditionWaitError(
        'Transition failed after condition was met',
        'TRANSITION_FAILED',
        { error: transitionResult.error }
      )
    }
  }

  await workflowExecutor.executeWorkflow(em, container, instance.id, { userId: actorUserId })
}

/**
 * Timeout with `onTimeout: 'FAIL'` — fail the step (and its branch). Runs
 * inside `endClaimedConditionWait`'s transaction; the caller fails the run
 * once it committed.
 */
async function failConditionWait(
  em: EntityManager,
  container: AwilixContainer,
  params: {
    instance: WorkflowInstance
    stepInstance: StepInstance
    branch: WorkflowBranchInstance | null
    attempts: number
    waitedMs: number
    userId?: string
  }
): Promise<string> {
  const { instance, stepInstance, branch, attempts, waitedMs, userId } = params

  const eventLogger = container.resolve<typeof eventLoggerModule>('eventLogger')

  const errorMessage = `WAIT_FOR_CONDITION timed out after ${waitedMs}ms without the condition becoming true`
  const now = new Date()
  const previousStatus = stepInstance.status

  stepInstance.status = 'FAILED'
  stepInstance.errorData = { error: errorMessage, attempts, waitedMs }
  stepInstance.exitedAt = now
  stepInstance.updatedAt = now
  if (branch) {
    branch.status = 'FAILED'
    branch.updatedAt = now
  }
  await em.flush()

  await eventLogger.logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    stepInstanceId: stepInstance.id,
    ...(branch ? { branchInstanceId: branch.id } : {}),
    eventType: 'STEP_FAILED',
    eventData: { stepId: stepInstance.stepId, error: errorMessage },
    userId,
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })

  await emitStepChanged(em, stepInstance, { previousStatus })

  return errorMessage
}

async function resolveWaiter(
  em: EntityManager,
  instance: WorkflowInstance,
  definition: WorkflowDefinition,
  stepInstance: StepInstance
): Promise<ResolvedWaiter | null> {
  if (stepInstance.status !== 'ACTIVE') return null
  if (stepInstance.stepType !== CONDITION_STEP_TYPE) return null

  const branch = stepInstance.branchInstanceId
    ? await loadBranch(em, instance, stepInstance.branchInstanceId)
    : null

  if (stepInstance.branchInstanceId) {
    if (!branch || branch.status !== 'PAUSED') return null
  } else if (instance.status !== 'PAUSED') {
    return null
  }

  const stepDef = findStepDefinition(definition, stepInstance.stepId)
  if (!stepDef || stepDef.stepType !== CONDITION_STEP_TYPE) return null

  return { stepInstance, branch, stepDef, config: readWaitForConditionConfig(stepDef) }
}

/**
 * Backstop poll tick for one parked waiter. Mirrors `timerHandler.fireTimer`,
 * but is a no-op (never an error) when the event-driven path already resumed
 * the instance — a redelivered or superseded job must not fail the queue.
 */
export async function evaluateWaitCondition(
  em: EntityManager,
  container: AwilixContainer,
  options: EvaluateWaitConditionOptions
): Promise<WaitConditionEvaluationResult> {
  const { instanceId, stepInstanceId, tenantId, organizationId, userId } = options

  const instance = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowInstance,
    { id: instanceId, tenantId, organizationId },
    undefined,
    { tenantId, organizationId }
  )
  if (!instance) return { outcome: 'noop', reason: 'INSTANCE_NOT_FOUND' }

  const stepInstance = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    StepInstance,
    { id: stepInstanceId, workflowInstanceId: instance.id, tenantId, organizationId },
    undefined,
    { tenantId, organizationId }
  )
  if (!stepInstance) return { outcome: 'noop', reason: 'STEP_INSTANCE_NOT_FOUND' }

  const definition = await loadDefinitionForInstance(em, instance)
  if (!definition) {
    throw new ConditionWaitError('Workflow definition not found', 'DEFINITION_NOT_FOUND', {
      definitionId: instance.definitionId,
    })
  }

  const waiter = await resolveWaiter(em, instance, definition, stepInstance)
  if (!waiter) return { outcome: 'noop', reason: 'NOT_WAITING_FOR_CONDITION' }

  const nowMs = Date.now()
  const waitedMs = waitedMsSince(stepInstance, nowMs)
  const attempts = Math.max(1, options.attempt)

  const met = await evaluateConditionExpression({
    condition: waiter.config.condition,
    data: conditionReadContext(instance, waiter.branch),
    instanceId: instance.id,
    userId,
  })

  const claimTarget = { instance, stepInstance, branch: waiter.branch }

  if (met) {
    const claimed = await endClaimedConditionWait(em, claimTarget, (trx) =>
      exitConditionWait(trx, container, {
        instance,
        stepInstance,
        branch: waiter.branch,
        attempts,
        waitedMs,
        wokenBy: 'poll',
        timedOut: false,
        userId,
      })
    )
    if (!claimed) return { outcome: 'noop', reason: CLAIMED_BY_CONCURRENT_DELIVERY }
    await continueAfterConditionWait(em, container, {
      instance,
      definition,
      stepInstance,
      branch: waiter.branch,
      userId,
    })
    return { outcome: 'met' }
  }

  const deadlineMs = Date.parse(options.deadlineAt)
  const deadlinePassed = Number.isFinite(deadlineMs) ? nowMs >= deadlineMs : true
  const attemptCapReached = attempts >= resolveConditionAttemptCap(waiter.config)

  if (deadlinePassed || attemptCapReached) {
    let failureMessage: string | null = null
    const claimed = await endClaimedConditionWait(em, claimTarget, async (trx) => {
      const eventLogger = container.resolve<typeof eventLoggerModule>('eventLogger')
      await eventLogger.logWorkflowEvent(trx, {
        workflowInstanceId: instance.id,
        stepInstanceId: stepInstance.id,
        ...(waiter.branch ? { branchInstanceId: waiter.branch.id } : {}),
        eventType: 'CONDITION_TIMED_OUT',
        eventData: {
          stepId: stepInstance.stepId,
          attempts,
          waitedMs,
          onTimeout: waiter.config.onTimeout,
          attemptCapReached,
        },
        userId,
        tenantId: instance.tenantId,
        organizationId: instance.organizationId,
      })

      if (waiter.config.onTimeout === 'CONTINUE') {
        await exitConditionWait(trx, container, {
          instance,
          stepInstance,
          branch: waiter.branch,
          attempts,
          waitedMs,
          wokenBy: 'poll',
          timedOut: true,
          userId,
        })
      } else {
        failureMessage = await failConditionWait(trx, container, {
          instance,
          stepInstance,
          branch: waiter.branch,
          attempts,
          waitedMs,
          userId,
        })
      }
    }, waiter.config.onTimeout === 'CONTINUE')
    if (!claimed) return { outcome: 'noop', reason: CLAIMED_BY_CONCURRENT_DELIVERY }

    if (failureMessage !== null) {
      if (waiter.branch) {
        const { cancelSiblings } = await import('./parallel-handler')
        if (typeof cancelSiblings === 'function') {
          await cancelSiblings(em, instance, waiter.branch)
        }
      }
      const workflowExecutor = container.resolve<typeof workflowExecutorModule>('workflowExecutor')
      await workflowExecutor.completeWorkflow(em, container, instance.id, 'FAILED', { error: failureMessage })
    } else {
      await continueAfterConditionWait(em, container, {
        instance,
        definition,
        stepInstance,
        branch: waiter.branch,
        userId,
      })
    }
    return { outcome: 'timed_out' }
  }

  // Re-enqueue at min(pollInterval, remaining). `deadlineAt` is forwarded
  // verbatim, so a slow queue cannot extend the configured wait.
  const delayMs = Math.max(1, Math.min(waiter.config.pollIntervalMs, deadlineMs - nowMs))
  const { enqueueConditionCheckJob } = await import('./activity-executor')
  const jobId = await enqueueConditionCheckJob({
    workflowInstanceId: instance.id,
    stepInstanceId: stepInstance.id,
    branchInstanceId: waiter.branch ? waiter.branch.id : undefined,
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
    userId,
    deadlineAt: options.deadlineAt,
    attempt: attempts + 1,
    delayMs,
  })

  const eventLogger = container.resolve<typeof eventLoggerModule>('eventLogger')
  await eventLogger.logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    stepInstanceId: stepInstance.id,
    ...(waiter.branch ? { branchInstanceId: waiter.branch.id } : {}),
    eventType: 'CONDITION_EVALUATED',
    eventData: {
      stepId: stepInstance.stepId,
      met: false,
      attempt: attempts,
      nextCheckAt: new Date(nowMs + delayMs).toISOString(),
      jobId,
    },
    userId,
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })

  return { outcome: 'pending' }
}

/**
 * Event-driven wake: re-evaluate every waiter parked in this instance and
 * resume the ones whose predicate now holds. A miss is a silent no-op — the
 * pending poll job still stands, and logging misses here would flood the
 * timeline with one row per unrelated context write.
 */
export async function wakeConditionWaiters(
  em: EntityManager,
  container: AwilixContainer,
  options: WakeConditionWaitersOptions
): Promise<WakeConditionWaitersResult> {
  const { instanceId, tenantId, organizationId, userId } = options

  const instance = await findOneWithDecryption(
    em as PostgreSqlEntityManager,
    WorkflowInstance,
    { id: instanceId, tenantId, organizationId },
    undefined,
    { tenantId, organizationId }
  )
  if (!instance) return { woken: [] }
  if (instance.status !== 'RUNNING' && instance.status !== 'PAUSED' && instance.status !== 'FORKED') {
    return { woken: [] }
  }

  const stepInstances = await findWithDecryption(
    em as PostgreSqlEntityManager,
    StepInstance,
    {
      workflowInstanceId: instance.id,
      stepType: CONDITION_STEP_TYPE,
      status: 'ACTIVE',
      tenantId,
      organizationId,
    },
    undefined,
    { tenantId, organizationId }
  )
  if (stepInstances.length === 0) return { woken: [] }

  const definition = await loadDefinitionForInstance(em, instance)
  if (!definition) return { woken: [] }

  const woken: string[] = []

  for (const stepInstance of stepInstances) {
    const waiter = await resolveWaiter(em, instance, definition, stepInstance)
    if (!waiter) continue

    const met = await evaluateConditionExpression({
      condition: waiter.config.condition,
      data: conditionReadContext(instance, waiter.branch),
      instanceId: instance.id,
      userId,
    })
    if (!met) continue

    const nowMs = Date.now()
    const claimed = await endClaimedConditionWait(
      em,
      { instance, stepInstance, branch: waiter.branch },
      (trx) =>
        exitConditionWait(trx, container, {
          instance,
          stepInstance,
          branch: waiter.branch,
          attempts: 1,
          waitedMs: waitedMsSince(stepInstance, nowMs),
          wokenBy: 'context-write',
          timedOut: false,
          userId,
        })
    )
    if (!claimed) continue
    woken.push(stepInstance.stepId)
    await continueAfterConditionWait(em, container, {
      instance,
      definition,
      stepInstance,
      branch: waiter.branch,
      userId,
    })
  }

  return { woken }
}
