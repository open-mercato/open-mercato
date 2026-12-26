/**
 * Workflows Module - Parallel Fork / Join Handler
 *
 * Implements PARALLEL_FORK / PARALLEL_JOIN execution with a multi-token model:
 *
 *  - `openFork` turns a PARALLEL_FORK step into N persistent branch tokens
 *    (`WorkflowBranchInstance`), one per outgoing `auto` transition, and puts the
 *    instance into the dormant `FORKED` state.
 *  - `advanceBranches` runs the interleaved loop: while the instance is FORKED it
 *    advances each ACTIVE branch one step at a time (BPMN semantics — single lock,
 *    no thread-level concurrency). A branch pauses independently (USER_TASK /
 *    signal / timer / async activity) without blocking siblings.
 *  - When every branch has reached its JOIN (wait-all), `fireJoin` merges the
 *    branch namespaces back into `instance.context`, applies optional
 *    `outputMapping`, and resumes the root token at the step after the JOIN.
 *  - A failed branch cancels its siblings and fails the whole instance.
 *
 * All work happens under the executor's pessimistic instance lock + transaction,
 * so wait-all counting and JOIN firing are race-free.
 */

import { randomUUID } from 'node:crypto'
import { EntityManager, LockMode } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  WorkflowInstance,
  WorkflowBranchInstance,
  WorkflowDefinition,
  StepInstance,
  UserTask,
  WorkflowEvent,
} from '../data/entities'
import { resolveWorkflowDefinitionExecutionUserId } from './definition-grant'
import { logWorkflowEvent } from './event-logger'
import { excludeNonNormalTransitions } from './route-kinds'
import { normalizeWorkflowUserId } from './unattended-initiator'
import {
  ASYNC_ACTIVITY_OUTCOME_EVENT_TYPES,
  readPendingAsyncJobIds,
  resolveAsyncActivityWait,
} from './async-activity-wait'
import * as stepHandler from './step-handler'
import { branchToken, mergeTokenContext, type ExecutionToken } from './execution-token'
import { WORKFLOW_ERROR_CONTEXT_KEY, buildErrorContextEntry, resolveStepFailureHandling } from './error-routing'
import { mergeFailureDetails } from './workflow-failure-message'
import { findDefinitionForInstance } from './find-definition'
import { isSafeMappingTargetPath, safeGetNestedValue } from './safe-mapping-path'

const logger = createLogger('workflows')

export interface AdvanceBranchesResult {
  outcome: 'joined' | 'waiting' | 'failed'
  error?: string
  /** The failed branch's error details, when it carries any. */
  details?: unknown
}

export interface ResumeBranchOptions {
  instanceId: string
  branchInstanceId: string
  tenantId: string
  organizationId: string
  /** Values merged into the branch's private namespace before resuming (task form data, signal payload, …). */
  contextMerge?: Record<string, any>
  /** Step instance to exit (the paused step's instance) before the branch advances past it. */
  exitStepInstanceId?: string | null
  exitOutput?: any
}

export interface ActiveForkMetadata {
  forkStepId: string
  generationId: string
  branchIds: string[]
}

/**
 * Read the engine-owned active fork generation metadata stored on
 * `WorkflowInstance.metadata.activeFork` (no DB schema migration required).
 */
export function readActiveForkMetadata(
  instance: Pick<WorkflowInstance, 'metadata'> | null | undefined,
): ActiveForkMetadata | null {
  const raw = (instance?.metadata as Record<string, unknown> | null | undefined)?.activeFork
  if (!raw || typeof raw !== 'object') return null
  const candidate = raw as { forkStepId?: unknown; generationId?: unknown; branchIds?: unknown }
  if (
    typeof candidate.forkStepId !== 'string' ||
    typeof candidate.generationId !== 'string' ||
    !Array.isArray(candidate.branchIds)
  ) {
    return null
  }
  const branchIds = candidate.branchIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
  return {
    forkStepId: candidate.forkStepId,
    generationId: candidate.generationId,
    branchIds,
  }
}

/** Resolve an agent wait against the current fork generation and exact step attempt. */
export async function isAgentBranchParked(
  em: EntityManager,
  instance: WorkflowInstance,
  step: StepInstance,
): Promise<boolean> {
  if (instance.status !== 'FORKED' || !step.branchInstanceId || step.status !== 'ACTIVE') return false
  const fork = readActiveForkMetadata(instance)
  if (fork && !fork.branchIds.includes(step.branchInstanceId)) return false
  const branch = await em.findOne(WorkflowBranchInstance, {
    id: step.branchInstanceId,
    workflowInstanceId: instance.id,
    currentStepId: step.stepId,
    status: 'PAUSED',
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })
  return !!branch
}

async function findForkBranches(
  em: EntityManager,
  instance: WorkflowInstance,
  forkStepId: string,
): Promise<WorkflowBranchInstance[]> {
  const activeFork = readActiveForkMetadata(instance)
  const generationBranchIds =
    activeFork && activeFork.forkStepId === forkStepId && activeFork.branchIds.length > 0
      ? activeFork.branchIds
      : null

  const branches = await em.find(WorkflowBranchInstance, {
    workflowInstanceId: instance.id,
    forkStepId,
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
    ...(generationBranchIds ? { id: { $in: generationBranchIds } } : {}),
  })

  if (!generationBranchIds) return branches
  const allowedIds = new Set(generationBranchIds)
  return branches.filter((branch) => allowedIds.has(branch.id))
}

async function executeConditionalBranchUpdate(
  em: EntityManager,
  sql: string,
  params: unknown[],
): Promise<number> {
  const result = (await (em as unknown as PostgreSqlEntityManager).execute(sql, params, 'run')) as
    | { affectedRows?: number; rowCount?: number }
    | undefined
  return result?.affectedRows ?? result?.rowCount ?? 0
}

/**
 * Resume a single paused/waiting branch atomically: verify the parent instance
 * is FORKED, the branch is PAUSED/WAITING_FOR_ACTIVITIES, and (when provided)
 * `exitStepInstanceId` is still an ACTIVE StepInstance of this branch. Then
 * optionally merge data into its namespace, exit its paused step instance, and
 * mark it ACTIVE.
 *
 * Idempotent: a stale or re-delivered signal/timer/task on an already-ACTIVE,
 * moved-on, or terminal branch returns false without mutating branch state.
 */
export async function resumeBranch(
  em: EntityManager,
  options: ResumeBranchOptions,
): Promise<boolean> {
  const now = new Date()
  const hasSqlExecute = typeof (em as { execute?: unknown }).execute === 'function'

  if (hasSqlExecute) {
    const params: unknown[] = [
      now,
      options.branchInstanceId,
      options.instanceId,
      options.tenantId,
      options.organizationId,
      options.instanceId,
      options.tenantId,
      options.organizationId,
    ]
    let stepCheckSql = ''
    if (options.exitStepInstanceId) {
      stepCheckSql = `
        and exists (
          select 1 from step_instances
          where id = ? and workflow_instance_id = ? and branch_instance_id = ?
            and tenant_id = ? and organization_id = ? and status = 'ACTIVE'
        )`
      params.push(
        options.exitStepInstanceId,
        options.instanceId,
        options.branchInstanceId,
        options.tenantId,
        options.organizationId,
      )
    }

    const claimed = await executeConditionalBranchUpdate(
      em,
      `update workflow_branch_instances
          set status = 'ACTIVE', pending_transition = null, updated_at = ?
        where id = ? and workflow_instance_id = ? and tenant_id = ? and organization_id = ?
          and status in ('PAUSED', 'WAITING_FOR_ACTIVITIES')
          and exists (
            select 1 from workflow_instances
            where id = ? and tenant_id = ? and organization_id = ? and status = 'FORKED'
          )${stepCheckSql}`,
      params,
    )
    if (claimed === 0) return false

    const branch = await em.findOne(
      WorkflowBranchInstance,
      {
        id: options.branchInstanceId,
        workflowInstanceId: options.instanceId,
        tenantId: options.tenantId,
        organizationId: options.organizationId,
      },
      { refresh: true },
    )
    if (branch) {
      if (options.contextMerge) {
        branch.contextNamespace = { ...(branch.contextNamespace || {}), ...options.contextMerge }
      }
      branch.status = 'ACTIVE'
      branch.pendingTransition = null
      branch.updatedAt = now
    }

    if (options.exitStepInstanceId) {
      const stepInstance = await em.findOne(StepInstance, {
        id: options.exitStepInstanceId,
        workflowInstanceId: options.instanceId,
        branchInstanceId: options.branchInstanceId,
        tenantId: options.tenantId,
        organizationId: options.organizationId,
        status: 'ACTIVE',
      })
      if (stepInstance) {
        await stepHandler.exitStep(em, stepInstance, options.exitOutput)
      }
    }

    await em.flush()
    return true
  }

  // Fallback path for non-SQL EntityManager doubles in unit tests
  const parentInstance = await em.findOne(WorkflowInstance, {
    id: options.instanceId,
    tenantId: options.tenantId,
    organizationId: options.organizationId,
  })
  if (parentInstance && parentInstance.status !== 'FORKED') {
    return false
  }

  const branch = await em.findOne(
    WorkflowBranchInstance,
    {
      id: options.branchInstanceId,
      workflowInstanceId: options.instanceId,
      tenantId: options.tenantId,
      organizationId: options.organizationId,
    },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
  )

  if (!branch) return false
  if (branch.status !== 'PAUSED' && branch.status !== 'WAITING_FOR_ACTIVITIES') {
    // Already active or terminal — re-delivery; nothing to do.
    return false
  }

  let stepToExit: StepInstance | null = null
  if (options.exitStepInstanceId) {
    stepToExit = await em.findOne(StepInstance, {
      id: options.exitStepInstanceId,
      workflowInstanceId: options.instanceId,
      branchInstanceId: options.branchInstanceId,
      tenantId: options.tenantId,
      organizationId: options.organizationId,
      status: 'ACTIVE',
    })
    if (!stepToExit) {
      // Stale delivery for an earlier/already-exited step — do NOT resume a
      // branch that may now be parked on a later wait step.
      return false
    }
  }

  if (options.contextMerge) {
    branch.contextNamespace = { ...(branch.contextNamespace || {}), ...options.contextMerge }
  }

  if (stepToExit) {
    await stepHandler.exitStep(em, stepToExit, options.exitOutput)
  }

  branch.status = 'ACTIVE'
  branch.pendingTransition = null
  branch.updatedAt = now
  await em.flush()

  return true
}

interface ParallelContext {
  userId?: string
}

export function applyParallelJoinOutputMapping(
  context: Record<string, unknown>,
  outputMapping: Record<string, string>,
): void {
  for (const [topKey, sourcePath] of Object.entries(outputMapping)) {
    if (topKey === 'branches' || !isSafeMappingTargetPath(topKey)) continue
    const value = safeGetNestedValue(context, sourcePath)
    if (value !== undefined) context[topKey] = value
  }
}

/**
 * Open a PARALLEL_FORK: create one ACTIVE branch per outgoing `auto` transition
 * and mark the instance FORKED. Branch tokens start positioned ON the fork step
 * so the interleaved loop runs each branch's fork transition (and its
 * activities) in that branch's own context.
 */
export async function openFork(
  em: EntityManager,
  instance: WorkflowInstance,
  definition: WorkflowDefinition,
  forkStepDef: any,
): Promise<void> {
  const forkStepId: string = forkStepDef.stepId
  const joinStepId: string | undefined = forkStepDef.config?.joinStepId
  if (!joinStepId) {
    throw new Error(`[internal] PARALLEL_FORK "${forkStepId}" missing config.joinStepId`)
  }

  const outgoing = excludeNonNormalTransitions(definition.definition.transitions || []).filter(
    (transition: any) => transition.fromStepId === forkStepId && transition.trigger === 'auto',
  )
  if (outgoing.length === 0) {
    throw new Error(`[internal] PARALLEL_FORK "${forkStepId}" has no outgoing normal auto transitions`)
  }

  const now = new Date()
  const generationId = randomUUID()
  const branchKeys: string[] = []
  const createdBranches: WorkflowBranchInstance[] = []
  for (const transition of outgoing) {
    branchKeys.push(transition.transitionId)
    const branch = em.create(WorkflowBranchInstance, {
      workflowInstanceId: instance.id,
      forkStepId,
      joinStepId,
      branchKey: transition.transitionId,
      parentBranchId: null,
      // Start ON the fork; advanceBranches runs the branch_key transition first.
      currentStepId: forkStepId,
      status: 'ACTIVE',
      contextNamespace: {},
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(branch)
    createdBranches.push(branch)
  }

  // Flush first so DB-generated branch UUIDs are populated before recording
  // the current fork generation on instance metadata.
  await em.flush()

  const branchIds = createdBranches
    .map((branch) => branch.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

  instance.status = 'FORKED'
  instance.activeForkStepId = forkStepId
  instance.metadata = {
    ...(instance.metadata || {}),
    activeFork: { forkStepId, generationId, branchIds },
  } as WorkflowInstance['metadata']
  instance.updatedAt = now
  await em.flush()

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: 'PARALLEL_FORK_OPENED',
    eventData: { forkStepId, joinStepId, branchKeys, generationId, branchIds },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })
}

/**
 * Resume a branch that was WAITING_FOR_ACTIVITIES after its async activities
 * finished. Mirrors the instance-level resume but scoped to the branch:
 * merges completed-activity outputs into the branch namespace, advances the
 * branch's pending transition target, and marks it ACTIVE (or FAILED if any
 * async activity failed). The caller re-enters the interleaved loop.
 */
export async function resumeBranchAfterActivities(
  em: EntityManager,
  container: AwilixContainer,
  instanceId: string,
  branchInstanceId: string,
): Promise<{ continueExecution: boolean }> {
  // Lock the parent instance before the branch (matching advanceBranches'
  // lock order) so a fast worker waits for the transition transaction that
  // persists WAITING_FOR_ACTIVITIES to commit before reading branch.status.
  const instance = await em.findOne(
    WorkflowInstance,
    { id: instanceId },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
  )
  const branch = await em.findOne(
    WorkflowBranchInstance,
    { id: branchInstanceId, workflowInstanceId: instanceId },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
  )
  if (!branch) {
    throw new Error('[internal] Branch not found during async resume')
  }
  if (branch.status !== 'WAITING_FOR_ACTIVITIES') {
    // Re-delivery or already advanced — nothing to do.
    return { continueExecution: false }
  }

  const namespace = branch.contextNamespace || {}
  const pendingJobIds = readPendingAsyncJobIds(namespace._pendingAsyncActivities)

  const outcomeEvents = pendingJobIds.length === 0
    ? []
    : await em.find(
      WorkflowEvent,
      {
        workflowInstanceId: instanceId,
        branchInstanceId,
        eventType: { $in: [...ASYNC_ACTIVITY_OUTCOME_EVENT_TYPES] },
        eventData: { async: true, jobId: { $in: pendingJobIds } },
      },
      { orderBy: { occurredAt: 'asc', id: 'asc' } },
    )
  const wait = resolveAsyncActivityWait(pendingJobIds, outcomeEvents)

  if (!wait.settled) {
    // Still waiting on other branch activities.
    return { continueExecution: false }
  }

  const completedEvents = wait.completed
  const failedCount = wait.failed.length

  const now = new Date()
  if (failedCount > 0) {
    const cleanedNamespace: Record<string, any> = { ...namespace }
    delete cleanedNamespace._pendingAsyncActivities
    branch.contextNamespace = cleanedNamespace
    branch.pendingTransition = null
    branch.status = 'FAILED'
    branch.errorMessage = `${failedCount} async activities failed in branch "${branch.branchKey}"`
    branch.updatedAt = now
    await em.flush()
    // The interleaved loop will observe the FAILED branch and cancel siblings.
    return { continueExecution: true }
  }

  const mergedNamespace: Record<string, any> = { ...namespace }
  for (const event of completedEvents) {
    if (event.eventData?.output) {
      mergedNamespace[`${event.eventData.activityId}_result`] = event.eventData.output
    }
  }
  delete mergedNamespace._pendingAsyncActivities
  branch.contextNamespace = mergedNamespace

  const pending = branch.pendingTransition
  branch.pendingTransition = null
  branch.status = 'ACTIVE'
  branch.updatedAt = now
  await em.flush()

  // Execute the destination step in branch context (mirrors the instance-level
  // resume) so the branch cursor lands on an executed step. The step may pause
  // the branch again (e.g. a following USER_TASK); that is handled by the loop.
  if (pending) {
    if (instance) {
      branch.currentStepId = pending.toStepId
      await em.flush()
      const definition = await findDefinitionForInstance(em, instance, {
        tenantId: instance.tenantId,
        organizationId: instance.organizationId,
      })
      const fallbackUserId = normalizeWorkflowUserId(instance.metadata?.initiatedBy) ?? undefined
      const actorUserId = definition
        ? ((await resolveWorkflowDefinitionExecutionUserId(
            em as unknown as PostgreSqlEntityManager,
            definition,
            fallbackUserId,
          )) ?? undefined)
        : fallbackUserId
      const evalContext = {
        workflowContext: { ...(instance.context || {}), ...(branch.contextNamespace || {}) },
        userId: actorUserId,
      }
      const stepResult = await stepHandler.executeStep(
        em,
        instance,
        pending.toStepId,
        evalContext,
        container,
        branch,
      )
      if (stepResult.status === 'FAILED') {
        const token = branchToken(instance, branch)
        const handling = resolveStepFailureHandling(definition?.definition, pending.toStepId)
        if (handling.kind === 'continue') {
          await logWorkflowEvent(em, {
            workflowInstanceId: instance.id,
            branchInstanceId: branch.id,
            eventType: 'ERROR_DIRECTIVE_APPLIED',
            eventData: {
              stepId: pending.toStepId,
              directive: 'continueWithFallback',
              error: stepResult.error,
              hasFallbackValue: handling.fallbackValue !== undefined,
            },
            userId: evalContext.userId,
            tenantId: instance.tenantId,
            organizationId: instance.organizationId,
          })
          if (handling.fallbackValue !== undefined) {
            mergeTokenContext(token, { [pending.toStepId]: handling.fallbackValue })
            await em.flush()
          }
        } else {
          const error = stepResult.error || 'Step execution failed'
          try {
            const routed = await followBranchErrorRoute(em, container, instance, branch, token, {
              failedStepId: pending.toStepId,
              error,
              errorRoute: handling.kind === 'route' && handling.transition.toStepId
                ? { transitionId: handling.transition.transitionId, toStepId: handling.transition.toStepId }
                : undefined,
            }, evalContext)
            if (!routed) {
              await failBranch(em, instance, branch, error, mergeFailureDetails(stepResult.details, stepResult.errorCode))
            } else if (branch.currentStepId === branch.joinStepId) {
              await completeBranchAtJoin(em, instance, branch)
            }
          } catch (error) {
            await failBranch(em, instance, branch, error instanceof Error ? error.message : String(error))
            try {
              getTelemetryRuntime()?.reportError(error, {
                module: 'workflows',
                code: 'workflows.branch_resume_error_route_failed',
                attributes: { instanceId: instance.id, branchInstanceId: branch.id },
              })
            } catch (reportingError) {
              logger.warn('Failed to report branch resume error', { err: reportingError })
            }
          }
        }
      }
    }
  } else if (instance && typeof em.findOne === 'function') {
    // Step-level async activities (AUTOMATED step without pendingTransition):
    // close the active AUTOMATED StepInstance before the branch advances out of it.
    const activeAutomatedStep = await em.findOne(StepInstance, {
      workflowInstanceId: instance.id,
      branchInstanceId: branch.id,
      stepId: branch.currentStepId,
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
      await stepHandler.exitStep(em, activeAutomatedStep, {
        stepType: 'AUTOMATED',
        completedActivities: completedEvents.length,
      })
    }
  }

  return { continueExecution: true }
}

/**
 * Interleaved branch execution loop. Advances ACTIVE branches one step at a
 * time until either all branches reach the JOIN (→ fireJoin → 'joined'), a
 * branch fails (→ cancel siblings + 'failed'), or no branch is ACTIVE because
 * they are all waiting on external resume (→ 'waiting').
 */
export async function advanceBranches(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  definition: WorkflowDefinition,
  context: ParallelContext,
): Promise<AdvanceBranchesResult> {
  const forkStepId = instance.activeForkStepId
  if (!forkStepId) {
    throw new Error('[internal] advanceBranches called but instance has no active fork')
  }

  // Branch-aware iteration budget: each branch gets the same per-token budget as
  // the single-token loop, so fan-out alone never trips the guard.
  const allBranchesForBudget = await findForkBranches(em, instance, forkStepId)
  const maxIterations = Math.max(1, allBranchesForBudget.length) * 100
  let iterations = 0

  while (iterations < maxIterations) {
    iterations++

    const branches = await findForkBranches(em, instance, forkStepId)

    const active = branches.filter((b) => b.status === 'ACTIVE')

    if (active.length === 0) {
      const failed = branches.find((b) => b.status === 'FAILED')
      if (failed) {
        // A branch failed out-of-band (e.g. async-activity resume marked it
        // FAILED); cancel any non-terminal siblings before failing the instance.
        await cancelSiblings(em, instance, failed)
        return { outcome: 'failed', error: failed.errorMessage || 'Branch failed', details: failed.errorDetails ?? undefined }
      }
      if (branches.every((b) => b.status === 'COMPLETED')) {
        await fireJoin(em, instance, definition, branches, forkStepId)
        return { outcome: 'joined' }
      }
      // Some branches paused/waiting for external resume — instance idles.
      return { outcome: 'waiting' }
    }

    for (const branch of active) {
      const result = await advanceOneBranch(em, container, instance, definition, branch, context)
      if (result === 'failed') {
        await cancelSiblings(em, instance, branch)
        return { outcome: 'failed', error: branch.errorMessage || 'Branch failed', details: branch.errorDetails ?? undefined }
      }
    }
  }

  throw new Error('[internal] Maximum branch execution iterations reached - possible infinite loop')
}

/**
 * Advance a single ACTIVE branch by one step. Returns 'failed' if the branch
 * failed; otherwise mutates branch state (advanced / completed@join / paused).
 */
async function advanceOneBranch(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  definition: WorkflowDefinition,
  branch: WorkflowBranchInstance,
  context: ParallelContext,
): Promise<'advanced' | 'failed'> {
  // Already at the join → synchronize (mark completed, do not execute the join).
  if (branch.currentStepId === branch.joinStepId) {
    await completeBranchAtJoin(em, instance, branch)
    return 'advanced'
  }

  const transitionHandler = await import('./transition-handler')

  const token = branchToken(instance, branch)
  // Token read context = instance snapshot overlaid with branch namespace.
  const readContext = { ...(instance.context || {}), ...(branch.contextNamespace || {}) }
  const evalContext = { container, workflowContext: readContext, userId: context.userId }

  // Select the transition to take. Branches positioned on the fork follow their
  // own branch_key transition; otherwise pick the highest-priority valid auto one.
  let selected: any | null = null
  if (branch.currentStepId === branch.forkStepId) {
    selected = (definition.definition.transitions || []).find(
      (transition: any) => transition.transitionId === branch.branchKey,
    ) || null
  } else {
    const valid = await transitionHandler.findValidTransitions(
      em,
      instance,
      branch.currentStepId,
      evalContext,
    )
    const validAuto = valid.filter((vt) => vt.isValid && vt.transition?.trigger === 'auto')
    selected = validAuto.length > 0 ? validAuto[0].transition : null
  }

  if (!selected) {
    // No outgoing transition and not at the join → the branch is stuck.
    await failBranch(em, instance, branch, `Branch "${branch.branchKey}" has no valid transition from "${branch.currentStepId}"`)
    return 'failed'
  }

  try {
    const transitionResult = await transitionHandler.executeTransitionForToken(
      em,
      container,
      token,
      selected.fromStepId,
      selected.toStepId,
      { ...evalContext, transitionId: selected.transitionId },
    )

    if (!transitionResult.success) {
      // Error routing (spec 5.9) inside a branch: a wired error route is taken
      // in the branch itself, so only unhandled failures propagate to the
      // instance. The failure-queue directive is deliberately instance-level and
      // is not honored per branch — such a branch keeps failing as it does today.
      const routed = await followBranchErrorRoute(
        em,
        container,
        instance,
        branch,
        token,
        transitionResult,
        evalContext,
      )
      if (routed) {
        if (branch.currentStepId === branch.joinStepId) {
          await completeBranchAtJoin(em, instance, branch)
        }
        return 'advanced'
      }
      await failBranch(
        em,
        instance,
        branch,
        transitionResult.error || 'Branch transition failed',
        mergeFailureDetails(transitionResult.details, transitionResult.errorCode),
      )
      return 'failed'
    }

    // executeTransitionForToken set branch.currentStepId = toStepId. If that is
    // the join, synchronize now (the join step itself is a no-op).
    if (branch.currentStepId === branch.joinStepId) {
      await completeBranchAtJoin(em, instance, branch)
    }
    return 'advanced'
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await failBranch(em, instance, branch, message)
    return 'failed'
  }
}

/**
 * Follow a branch step's wired error route with the branch token, so the branch
 * keeps its own cursor and context namespace. Returns false when the transition
 * result carries no route or the route could not be taken.
 */
async function followBranchErrorRoute(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  branch: WorkflowBranchInstance,
  token: ExecutionToken,
  transitionResult: { failedStepId?: string; errorRoute?: { transitionId?: string; toStepId: string }; error?: string },
  evalContext: { workflowContext: Record<string, any>; userId?: string },
): Promise<boolean> {
  const { failedStepId, errorRoute } = transitionResult
  if (!failedStepId || !errorRoute) return false

  const error = transitionResult.error || 'Branch transition failed'
  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    branchInstanceId: branch.id,
    eventType: 'ERROR_ROUTED',
    eventData: {
      failedStepId,
      toStepId: errorRoute.toStepId,
      transitionId: errorRoute.transitionId,
      branchKey: branch.branchKey,
      error,
    },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })

  const errorEntry = buildErrorContextEntry(failedStepId, error)
  mergeTokenContext(token, { [WORKFLOW_ERROR_CONTEXT_KEY]: errorEntry })
  await em.flush()

  const transitionHandler = await import('./transition-handler')
  const routedResult = await transitionHandler.executeTransitionForToken(
    em,
    container,
    token,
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

async function completeBranchAtJoin(
  em: EntityManager,
  instance: WorkflowInstance,
  branch: WorkflowBranchInstance,
): Promise<void> {
  const now = new Date()
  branch.status = 'COMPLETED'
  branch.completedAt = now
  branch.updatedAt = now
  await em.flush()

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    branchInstanceId: branch.id,
    eventType: 'PARALLEL_BRANCH_COMPLETED',
    eventData: { branchKey: branch.branchKey, joinStepId: branch.joinStepId },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })
}

async function failBranch(
  em: EntityManager,
  instance: WorkflowInstance,
  branch: WorkflowBranchInstance,
  message: string,
  details?: unknown,
): Promise<void> {
  const now = new Date()
  branch.status = 'FAILED'
  branch.errorMessage = message
  branch.errorDetails = details ?? null
  branch.updatedAt = now
  await em.flush()

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    branchInstanceId: branch.id,
    eventType: 'PARALLEL_BRANCH_FAILED',
    eventData: { branchKey: branch.branchKey, error: message },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })
}

/**
 * Cancel sibling branches of a failed branch (best-effort), cancel their open
 * user tasks, and log a cancellation event per branch.
 */
export async function cancelSiblings(
  em: EntityManager,
  instance: WorkflowInstance,
  failedBranch: WorkflowBranchInstance,
): Promise<void> {
  const siblings = await findForkBranches(em, instance, failedBranch.forkStepId)

  const now = new Date()
  for (const sibling of siblings) {
    if (sibling.id === failedBranch.id) continue
    if (sibling.status === 'ACTIVE' || sibling.status === 'PAUSED' || sibling.status === 'WAITING_FOR_ACTIVITIES') {
      sibling.status = 'CANCELLED'
      sibling.updatedAt = now

      // Best-effort: cancel the branch's open user tasks.
      await em.nativeUpdate(UserTask, {
        workflowInstanceId: instance.id,
        branchInstanceId: sibling.id,
        tenantId: instance.tenantId,
        organizationId: instance.organizationId,
        status: { $in: ['PENDING', 'IN_PROGRESS'] },
      }, { status: 'CANCELLED', updatedAt: now })

      await em.flush()

      await logWorkflowEvent(em, {
        workflowInstanceId: instance.id,
        branchInstanceId: sibling.id,
        eventType: 'PARALLEL_BRANCH_CANCELLED',
        eventData: { branchKey: sibling.branchKey, reason: 'sibling-failed' },
        tenantId: instance.tenantId,
        organizationId: instance.organizationId,
      })
    }
  }

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: 'PARALLEL_FORK_FAILED',
    eventData: { forkStepId: failedBranch.forkStepId, failedBranchKey: failedBranch.branchKey },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })
}

/**
 * Fire the JOIN once all branches are COMPLETED: merge each branch namespace
 * under `instance.context.branches[branchKey]`, apply optional outputMapping to
 * lift selected values to the top level, then resume the root token at the step
 * after the JOIN.
 */
async function fireJoin(
  em: EntityManager,
  instance: WorkflowInstance,
  definition: WorkflowDefinition,
  branches: WorkflowBranchInstance[],
  forkStepId: string,
): Promise<void> {
  const joinStepId = branches[0]?.joinStepId
  if (!joinStepId) {
    throw new Error('[internal] fireJoin called without a join step id')
  }

  const joinStep = definition.definition.steps.find((s: any) => s.stepId === joinStepId)

  // Deterministic merge — no silent collisions: each branch keeps its own slot.
  const orderedBranches = [...branches].sort((left, right) =>
    left.branchKey.localeCompare(right.branchKey) || String(left.id).localeCompare(String(right.id)),
  )
  const branchesContext: Record<string, any> = { ...(instance.context?.branches || {}) }
  const mergedBranchKeys: string[] = []
  for (const branch of orderedBranches) {
    branchesContext[branch.branchKey] = branch.contextNamespace || {}
    mergedBranchKeys.push(branch.branchKey)
  }

  let nextContext: Record<string, any> = {
    ...(instance.context || {}),
    branches: branchesContext,
  }

  // Optional outputMapping: topLevelKey -> 'branches.<branchKey>.<path>'. The
  // reserved `branches` slot map is never overwritten — guard it explicitly so a
  // mapping cannot clobber the per-branch namespaces.
  const outputMapping: Record<string, string> | undefined = joinStep?.config?.outputMapping
  if (outputMapping) {
    applyParallelJoinOutputMapping(nextContext, outputMapping)
  }

  // Park the root token ON the JOIN step (not its successor) and let the
  // single-token executor loop run the JOIN's outgoing transition. Jumping
  // straight to the post-join step would bypass stepHandler.executeStep() for
  // that step — so a following USER_TASK / WAIT_FOR_TIMER / WAIT_FOR_SIGNAL would
  // never have its task created / timer enqueued / signal wait registered (the
  // instance would hang), and any activities on the JOIN's outgoing transition
  // would be skipped. The JOIN step itself is a no-op, so the loop simply runs
  // its outgoing transition through the normal step-entry path.
  const afterJoinStepId = excludeNonNormalTransitions(definition.definition.transitions || []).find(
    (transition: any) => transition.fromStepId === joinStepId,
  )?.toStepId ?? null

  const now = new Date()
  instance.context = nextContext
  instance.status = 'RUNNING'
  instance.activeForkStepId = null
  if (readActiveForkMetadata(instance)) {
    instance.metadata = {
      ...(instance.metadata || {}),
      activeFork: null,
    } as WorkflowInstance['metadata']
  }
  instance.currentStepId = joinStepId
  instance.updatedAt = now
  await em.flush()

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: 'PARALLEL_JOIN_COMPLETED',
    eventData: { forkStepId, joinStepId, mergedBranchKeys, afterJoinStepId },
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
  })
}
