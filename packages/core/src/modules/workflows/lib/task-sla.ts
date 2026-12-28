/**
 * Task SLA scheduler — reminders and deadline breach for USER_TASK steps.
 *
 * `dueDate` has been display-only until now: nothing ever read it back, and the
 * authored `escalationRules` were dead config. This module makes the deadline
 * real, and it does so on the queue rather than with a poller — reusing the
 * Phase-3a absolute-deadline backstop the WAIT_FOR_CONDITION step already
 * relies on:
 *
 *   - every job is enqueued ONCE, at task creation, with a delay;
 *   - `deadlineAt` is ABSOLUTE and rides on the payload, so a queue running
 *     behind cannot silently extend the deadline the author configured;
 *   - the handler is IDEMPOTENT — a completed, cancelled or already-breached
 *     task makes the job a no-op, and the breach is claimed with a conditional
 *     UPDATE so at-least-once delivery still fires it exactly once.
 *
 * `computeTaskSlaSchedule` is PURE (no ORM, DI or registry imports) so the
 * scheduling arithmetic is unit-testable without a workflow.
 */

import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { LockMode, raw, type EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import type { EntityManager as SqlEntityManager } from '@mikro-orm/postgresql'
import { observeInstanceWait, resumeObservedInstanceWait } from './instance-resume-claim'
import { resolveWorkflowDefinitionExecutionUserId } from './definition-grant'
import { reportErrorSafely } from './report-error-safely'
import { StepInstance, UserTask, WorkflowEvent, WorkflowInstance } from '../data/entities'
import type { TaskOnBreach, TaskReminder } from '../data/validators'
import { parseDuration } from './duration'
import { resolveTaskBreachHandling, type TaskBreachHandling } from './breach-routing'
import {
  findAgentReviewConfig,
  resolveAgentReviewBreachHandling,
  INVOKE_AGENT_ACTIVITY_TYPE,
  type AgentReviewBreachHandling,
  type AgentReviewStepLike,
} from './agent-review'
import { findDefinitionForInstance } from './find-definition'
import { isRunClosedToUserTasks } from './instance-status'
import { emitWorkflowsEvent } from '../events'
import type * as stepHandlerModule from './step-handler'
import type * as transitionHandlerModule from './transition-handler'
import type * as workflowExecutorModule from './workflow-executor'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('workflows')

export type TaskSlaPhase = 'reminder' | 'breach'

export interface TaskSlaScheduleEntry {
  phase: TaskSlaPhase
  /** Absolute time this job should run. */
  fireAt: string
  /** Delay from `now`; never negative. */
  delayMs: number
}

export interface TaskSlaSchedule {
  entries: TaskSlaScheduleEntry[]
  /** Reminder offsets that could not be parsed, so the caller can log them. */
  invalidOffsets: string[]
}

/** Statuses a task is still workable in — anything else makes an SLA job moot. */
const OPEN_TASK_STATUSES = ['PENDING', 'IN_PROGRESS'] as const

/**
 * Resolve the jobs to enqueue for one task.
 *
 * A task with no deadline schedules NOTHING — reminders without a deadline have
 * nothing to count back from, so they are silently irrelevant rather than an
 * error. A reminder whose moment has already passed is dropped: firing it at
 * creation time would be noise, not a nudge. A reminder offset at or beyond the
 * whole deadline is likewise dropped — the breach job already speaks for that
 * moment.
 */
export function computeTaskSlaSchedule(options: {
  dueDate: Date | null | undefined
  reminders?: TaskReminder[] | null
  now?: Date
}): TaskSlaSchedule {
  const { dueDate } = options
  if (!dueDate || Number.isNaN(dueDate.getTime())) return { entries: [], invalidOffsets: [] }

  const nowMs = (options.now ?? new Date()).getTime()
  const deadlineMs = dueDate.getTime()
  const entries: TaskSlaScheduleEntry[] = []
  const invalidOffsets: string[] = []

  const seenReminderFireAt = new Set<string>()
  for (const reminder of options.reminders ?? []) {
    const offset = reminder?.offset
    if (typeof offset !== 'string' || !offset.length) continue

    let offsetMs: number
    try {
      offsetMs = parseDuration(offset)
    } catch {
      invalidOffsets.push(offset)
      continue
    }

    if (offsetMs <= 0) continue
    const remindAtMs = deadlineMs - offsetMs
    if (remindAtMs <= nowMs || remindAtMs >= deadlineMs) continue

    const fireAt = new Date(remindAtMs).toISOString()
    if (seenReminderFireAt.has(fireAt)) continue
    seenReminderFireAt.add(fireAt)

    entries.push({
      phase: 'reminder',
      fireAt,
      delayMs: remindAtMs - nowMs,
    })
  }

  entries.push({
    phase: 'breach',
    fireAt: dueDate.toISOString(),
    delayMs: Math.max(0, deadlineMs - nowMs),
  })

  entries.sort((left, right) => left.delayMs - right.delayMs)

  return { entries, invalidOffsets }
}

export interface ScheduleUserTaskSlaOptions {
  workflowInstanceId: string
  stepInstanceId: string
  branchInstanceId?: string | null
  userTaskId: string
  dueDate: Date | null | undefined
  reminders?: TaskReminder[] | null
  tenantId: string
  organizationId: string
  userId?: string
  now?: Date
}

/**
 * Enqueue every SLA job a freshly created task needs.
 *
 * Best-effort by contract: a queue failure must never break the workflow step
 * that created the task, exactly as the assignment event's emission does not.
 */
export async function scheduleUserTaskSla(
  options: ScheduleUserTaskSlaOptions
): Promise<string[]> {
  const schedule = computeTaskSlaSchedule({
    dueDate: options.dueDate,
    reminders: options.reminders,
    now: options.now,
  })

  if (schedule.invalidOffsets.length) {
    logger.warn('Task reminder offsets skipped because they are not valid durations', {
      component: 'task-sla',
      taskId: options.userTaskId,
      invalidOffsets: schedule.invalidOffsets,
    })
  }

  if (schedule.entries.length === 0) return []

  const deadlineAt = options.dueDate ? options.dueDate.toISOString() : null
  if (!deadlineAt) return []

  const jobIds: string[] = []
  for (const entry of schedule.entries) {
    try {
      const { enqueueTaskSlaJob } = await import('./activity-executor')
      const jobId = await enqueueTaskSlaJob({
        workflowInstanceId: options.workflowInstanceId,
        stepInstanceId: options.stepInstanceId,
        branchInstanceId: options.branchInstanceId ?? null,
        userTaskId: options.userTaskId,
        phase: entry.phase,
        deadlineAt,
        fireAt: entry.fireAt,
        delayMs: entry.delayMs,
        tenantId: options.tenantId,
        organizationId: options.organizationId,
        userId: options.userId,
      })
      jobIds.push(jobId)
    } catch (error) {
      reportErrorSafely(error, { module: 'workflows', code: 'workflows.task_sla.schedule_failed' })
      logger.error('Failed to schedule task SLA job', {
        component: 'task-sla',
        taskId: options.userTaskId,
        phase: entry.phase,
        err: error,
      })
    }
  }

  return jobIds
}

export type TaskSlaOutcome = 'noop' | 'reminded' | 'breached'

export interface RunTaskSlaJobOptions {
  userTaskId: string
  stepInstanceId: string
  workflowInstanceId: string
  branchInstanceId?: string | null
  phase: TaskSlaPhase
  deadlineAt: string
  /** Scheduled ISO timestamp of this SLA job; uniquely identifies a reminder slot on a multi-reminder task. */
  fireAt?: string
  tenantId: string
  organizationId: string
  userId?: string
}

type SqlConnectionLike = {
  execute: (sql: string, params?: unknown[], method?: 'all' | 'get' | 'run', ctx?: unknown) => Promise<unknown>
}

type SqlCapableEntityManager = EntityManager & {
  getConnection?: () => SqlConnectionLike
  getTransactionContext?: () => unknown
}

/**
 * Atomically claim one reminder slot (`reminderKey`) in `user_tasks.reminders_sent`
 * without touching `updated_at` so reminder delivery never triggers spurious 409
 * optimistic-lock conflicts on concurrent `/reassign` requests.
 */
async function claimTaskReminder(
  em: EntityManager,
  task: UserTask,
  reminderKey: string,
  sentAt: string,
  deadlineMs: number,
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  const scopedEm = em as SqlCapableEntityManager
  if (typeof scopedEm.getConnection === 'function') {
    const ctx = typeof scopedEm.getTransactionContext === 'function'
      ? scopedEm.getTransactionContext()
      : undefined
    const rows = await scopedEm.getConnection().execute(
      `update user_tasks
          set reminders_sent = coalesce(reminders_sent, '{}'::jsonb) || jsonb_build_object(?::text, ?::text)
        where id = ?
          and tenant_id = ?
          and organization_id = ?
          and status in ('PENDING', 'IN_PROGRESS')
          and escalated_at is null
          and (due_date is null or due_date = ?)
          and not jsonb_exists(coalesce(reminders_sent, '{}'::jsonb), ?)
        returning id`,
      [reminderKey, sentAt, task.id, scope.tenantId, scope.organizationId, new Date(deadlineMs), reminderKey],
      'all',
      ctx,
    )
    if (Array.isArray(rows) && rows.length > 0) {
      task.remindersSent = { ...(task.remindersSent ?? {}), [reminderKey]: sentAt }
      return true
    }
    return false
  }

  // Fallback for unit-test mock EntityManagers that do not expose `getConnection()`.
  const existing = task.remindersSent ?? {}
  if (Object.prototype.hasOwnProperty.call(existing, reminderKey)) {
    return false
  }
  const nextRemindersSent = { ...existing, [reminderKey]: sentAt }
  const claimed = await em.nativeUpdate(
    UserTask,
    {
      id: task.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      status: task.status,
      escalatedAt: null,
    },
    { remindersSent: nextRemindersSent },
  )
  if (claimed > 0) {
    task.remindersSent = nextRemindersSent
    return true
  }
  return false
}

/**
 * Run one SLA job.
 *
 * Every early return is a deliberate no-op rather than an error: the queue
 * retries, and a task that was completed in the meantime is the ordinary case,
 * not a failure.
 */
export async function runTaskSlaJob(
  em: EntityManager,
  container: AwilixContainer,
  options: RunTaskSlaJobOptions
): Promise<TaskSlaOutcome> {
  const { tenantId, organizationId } = options

  const scope = { tenantId, organizationId }
  const task = await findOneWithDecryption(em as SqlEntityManager, UserTask, {
    id: options.userTaskId,
    tenantId,
    organizationId,
  }, { disableIdentityMap: true }, scope)

  if (!task) return 'noop'
  if (!OPEN_TASK_STATUSES.includes(task.status as (typeof OPEN_TASK_STATUSES)[number])) return 'noop'

  const deadlineMs = Date.parse(options.deadlineAt)
  if (Number.isNaN(deadlineMs) || task.escalatedAt) return 'noop'
  if (task.dueDate && task.dueDate.getTime() !== deadlineMs) return 'noop'
  // External queues may only support a short delay. Every hop keeps the
  // original timestamp, so an early delivery never triggers an escalation.
  const fireAt = options.phase === 'breach' ? options.deadlineAt : options.fireAt
  const fireMs = fireAt ? Date.parse(fireAt) : Date.now()
  if (!Number.isFinite(fireMs)) return 'noop'
  const remaining = fireMs - Date.now()
  if (remaining > 0 && fireAt) {
    const { enqueueTaskSlaJob } = await import('./activity-executor')
    await enqueueTaskSlaJob({ ...options, fireAt, delayMs: remaining })
    return 'noop'
  }

  if (options.phase === 'reminder') {
    // A reminder that arrives after the deadline has nothing left to warn
    // about, and one for an already-breached task is strictly noise.
    if (Date.now() >= deadlineMs) return 'noop'

    const reminderKey = options.fireAt ?? options.deadlineAt
    if (task.remindersSent && Object.prototype.hasOwnProperty.call(task.remindersSent, reminderKey)) {
      return 'noop'
    }

    const sentAt = new Date().toISOString()
    const runReminderClaim = async (trx: EntityManager): Promise<boolean> => {
      const previousReminder = await findOneWithDecryption(trx as SqlEntityManager, WorkflowEvent, {
        ...scope,
        workflowInstanceId: options.workflowInstanceId,
        stepInstanceId: options.stepInstanceId,
        eventType: 'USER_TASK_REMINDER_DUE',
        [raw((alias) => `${alias}.event_data ->> 'taskId'`)]: task.id,
        [raw((alias) => `${alias}.event_data ->> 'fireAt'`)]: reminderKey,
      }, {}, scope)
      if (previousReminder) return false

      const claimed = await claimTaskReminder(trx, task, reminderKey, sentAt, deadlineMs, scope)
      if (!claimed) return false

      await logTaskSlaEvent(trx, container, options, 'USER_TASK_REMINDER_DUE', {
        taskId: task.id,
        taskName: task.taskName,
        dueDate: options.deadlineAt,
        fireAt: reminderKey,
      })
      return true
    }

    const transactionalEm = em as EntityManager & {
      transactional?: <T>(cb: (trx: EntityManager) => Promise<T>) => Promise<T>
    }
    const claimed = typeof transactionalEm.transactional === 'function'
      ? await transactionalEm.transactional(runReminderClaim)
      : await runReminderClaim(em)

    if (!claimed) return 'noop'
    await emitTaskSlaEvent(em, 'workflows.task.reminder_due', task, options)
    return 'reminded'
  }

  const now = new Date()
  const handling = await resolveBreachHandling(em, task, options, now)
  const changes = { escalatedAt: now, updatedAt: now, ...handling.taskChanges }

  // Claim the breach and apply its task transition in one write, so only the
  // winner can announce the breach or advance the workflow.
  const claimed = await em.nativeUpdate(
    UserTask,
    {
      id: task.id,
      tenantId,
      organizationId,
      status: task.status,
      assignedTo: task.assignedTo ?? null,
      assignedToRoles: task.assignedToRoles == null ? null : { $eq: task.assignedToRoles },
      assigneeKind: task.assigneeKind,
      claimedBy: task.claimedBy ?? null,
      escalatedAt: null,
    },
    changes
  )

  if (claimed === 0) {
    const currentTask = await findOneWithDecryption(
      em as import('@mikro-orm/postgresql').EntityManager,
      UserTask,
      { id: task.id, tenantId, organizationId },
      { disableIdentityMap: true },
      { tenantId, organizationId },
    )
    if (currentTask && !currentTask.escalatedAt
      && OPEN_TASK_STATUSES.includes(currentTask.status as (typeof OPEN_TASK_STATUSES)[number])) {
      throw new Error('[internal] Task SLA breach claim changed; retry required')
    }
    return 'noop'
  }

  Object.assign(task, changes)
  if (handling.attention) {
    await markInstanceForAttention(em, handling.attention.instance, handling.attention.stepId, task, now)
  }

  await logTaskSlaEvent(em, container, options, 'USER_TASK_DEADLINE_BREACHED', {
    taskId: task.id,
    taskName: task.taskName,
    dueDate: options.deadlineAt,
    breachedAt: now.toISOString(),
    onBreach: handling.outcome,
    ...(handling.detail ?? {}),
  })

  await emitTaskSlaEvent(em, 'workflows.task.deadline_breached', task, options)

  // A reassignment only means anything once the new owner is told about it, and
  // the assignment event is the one path that already reaches both an individual
  // and a role queue.
  if (handling.outcome === 'reassigned') {
    await emitTaskSlaEvent(em, 'workflows.task.assigned', task, options)
  }

  if (handling.resumeInstance) {
    await resumeAfterBreachRoute(em, container, task, options, handling.resumeInstance)
  }

  return 'breached'
}

type BreachOutcome =
  | 'none'
  | 'notified'
  | 'reassigned'
  | 'routed'
  | 'route_skipped_branch'
  | 'route_skipped_closed_run'
  | 'attention'
  | 'attention_skipped_closed_run'

interface ResolvedBreachHandling {
  outcome: BreachOutcome
  detail?: Record<string, unknown>
  taskChanges?: Partial<Pick<UserTask,
    'status' | 'assigneeKind' | 'assignedTo' | 'assignedToRoles' | 'claimedBy' | 'claimedAt' |
    'escalatedTo' | 'reassignedAt' | 'reassignReason'
  >>
  attention?: { instance: WorkflowInstance; stepId: string | null }
  resumeInstance?: { stepId: string; toStepId: string; transitionId?: string }
}

type BreachResolution = TaskBreachHandling | AgentReviewBreachHandling

/**
 * A step whose breached task is an agent DISPOSITION task rather than an
 * authored USER_TASK. Recognised structurally from the compiled step (an
 * AUTOMATED step carrying an INVOKE_AGENT activity), which is the same shape
 * `graph-utils` round-trips the node from.
 */
function isInvokeAgentStepDef(step: AgentReviewStepLike | undefined): boolean {
  return (step?.activities ?? []).some(
    (activity) => activity?.activityType === INVOKE_AGENT_ACTIVITY_TYPE
  )
}

/**
 * Prepare the resolver's answer for the conditional task write. Routing is deferred to
 * `resumeAfterBreachRoute` so the workflow only advances after the breach has
 * been recorded and announced.
 *
 * Which resolver answers depends on WHAT the task is. An authored USER_TASK
 * keeps the full §6.1 vocabulary, including "follow a route". An agent
 * disposition task (§7.5) gets the escalate-only one: notify, reassign, or mark
 * the run for attention. It can reach neither a verdict nor a route, because
 * both would resolve a pending proposal without a human — routing the run past
 * a proposal nobody answered silently drops the mutation the agent proposed,
 * which is a rejection in everything but name. A hand-authored `kind:'slaBreach'`
 * transition on an agent step therefore cannot fire either: the branch below is
 * taken from the STEP's shape, not from the config the author supplied.
 */
async function resolveBreachHandling(
  em: EntityManager,
  task: UserTask,
  options: RunTaskSlaJobOptions,
  now: Date
): Promise<ResolvedBreachHandling> {
  let resolution: BreachResolution = { kind: 'none' }
  let stepId: string | null = null
  let instance: WorkflowInstance | null = null

  try {
    const scope = { tenantId: options.tenantId, organizationId: options.organizationId }
    const stepInstance = await findOneWithDecryption(em as SqlEntityManager, StepInstance, {
      workflowInstanceId: options.workflowInstanceId,
      id: options.stepInstanceId,
      tenantId: options.tenantId,
      organizationId: options.organizationId,
    }, {}, scope)
    stepId = stepInstance?.stepId ?? null

    instance = await findOneWithDecryption(em as SqlEntityManager, WorkflowInstance, {
      id: options.workflowInstanceId, deletedAt: null, ...scope,
    }, {}, scope)

    if (stepId && instance) {
      const definition = await findDefinitionForInstance(em, instance, {
        tenantId: options.tenantId,
        organizationId: options.organizationId,
      })
      const stepDef = (definition?.definition?.steps ?? []).find(
        (step: { stepId?: string }) => step.stepId === stepId
      ) as
        | ({ userTaskConfig?: { onBreach?: TaskOnBreach | null } } & AgentReviewStepLike)
        | undefined

      resolution = isInvokeAgentStepDef(stepDef)
        ? resolveAgentReviewBreachHandling(findAgentReviewConfig(stepDef)?.onBreach ?? null)
        : resolveTaskBreachHandling(
            definition?.definition ?? null,
            stepId,
            stepDef?.userTaskConfig?.onBreach ?? null
          )
    }
  } catch (error) {
    // A definition the engine can no longer read must not strand the breach:
    // the task can still be marked escalated and the event can still fire.
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.task_sla.resolve_failed' })
    logger.error('Failed to resolve breach handling; falling back to notify-only', {
      component: 'task-sla',
      taskId: task.id,
      err: error,
    })
    return { outcome: 'none' }
  }

  if (resolution.kind === 'notify') return { outcome: 'notified' }

  if (resolution.kind === 'attention') {
    if (!instance) return { outcome: 'none' }
    if (isRunClosedToUserTasks(instance.status)) {
      return { outcome: 'attention_skipped_closed_run', detail: { stepId, status: instance.status } }
    }
    return { outcome: 'attention', detail: { stepId }, attention: { instance, stepId } }
  }

  if (resolution.kind === 'reassign') {
    return {
      outcome: 'reassigned',
      taskChanges: {
        assigneeKind: 'user',
        assignedTo: resolution.assignedTo,
        assignedToRoles: resolution.assignedToRoles,
        claimedBy: null,
        claimedAt: null,
        status: 'PENDING',
        escalatedTo: resolution.assignedTo ?? resolution.assignedToRoles?.[0] ?? null,
        reassignedAt: now,
        reassignReason: 'sla_breach',
      },
      detail: {
        reassignedTo: resolution.assignedTo,
        reassignedToRoles: resolution.assignedToRoles,
      },
    }
  }

  if (resolution.kind === 'route') {
    const toStepId = resolution.transition.toStepId
    if (!stepId || !toStepId) return { outcome: 'none' }

    // A branch-scoped task does NOT follow its breach route, for the same
    // reason a decision button does not select a route inside a branch
    // (`completeUserTask`): a branch advances through `resumeBranch` with its
    // own token, and overriding that is a parallel-execution change rather than
    // a task-surface one.
    if (options.branchInstanceId) {
      return { outcome: 'route_skipped_branch', detail: { transitionId: resolution.transition.transitionId } }
    }

    if (instance?.status !== 'PAUSED' || instance.currentStepId !== stepId) {
      return {
        outcome: 'route_skipped_closed_run',
        detail: { transitionId: resolution.transition.transitionId, status: instance?.status },
      }
    }

    return {
      outcome: 'routed',
      taskChanges: { status: 'ESCALATED' },
      detail: { transitionId: resolution.transition.transitionId, toStepId },
      resumeInstance: { stepId, toStepId, transitionId: resolution.transition.transitionId },
    }
  }

  return { outcome: 'none' }
}

/**
 * Mark a run for triage without touching its state machine.
 *
 * The instance is ALREADY paused — an agent step parks on the proposal-ready
 * signal — so this writes only the engine-owned `metadata.attention` marker the
 * failure queue already uses (`GET /api/workflows/instances?attention=true`
 * lists it). Deliberately no status write, no `errorMessage`: the run is not
 * failing, it is waiting on a person who is late, and the proposal is still
 * pending for whoever picks it up.
 */
async function markInstanceForAttention(
  em: EntityManager,
  instance: WorkflowInstance,
  stepId: string | null,
  task: UserTask,
  now: Date
): Promise<void> {
  await em.transactional(async trx => {
    const scope = { tenantId: task.tenantId, organizationId: task.organizationId }
    const current = await findOneWithDecryption(trx as SqlEntityManager, WorkflowInstance, {
      id: instance.id, deletedAt: null, ...scope,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
    if (!current || isRunClosedToUserTasks(current.status) || current.currentStepId !== stepId) return
    current.metadata = {
      ...(current.metadata || {}),
      attention: {
        reason: 'DISPOSITION_SLA_BREACH',
        ...(stepId ? { stepId } : {}),
        at: now.toISOString(),
      },
    }
    current.updatedAt = now
    await trx.flush()
  })

  logger.warn('Agent disposition deadline passed; run marked for attention', {
    component: 'task-sla',
    taskId: task.id,
    workflowInstanceId: instance.id,
    stepId,
  })
}

/**
 * Follow the breach route: exit the task's step and drive the run onward,
 * mirroring how `fireTimer` resumes a run parked on a WAIT_FOR_TIMER step.
 *
 * A step that fails on the far side of the route goes through the engine's
 * failure contract (`handleTransitionFailure`: error route, handler step,
 * failure queue, else the run FAILS) exactly as it would in the executor loop.
 * Nothing is thrown: the breach is already recorded, and throwing the queue job
 * into a retry loop would re-announce a breach that has already fired.
 */
async function resumeAfterBreachRoute(
  em: EntityManager,
  container: AwilixContainer,
  task: UserTask,
  options: RunTaskSlaJobOptions,
  route: { stepId: string; toStepId: string; transitionId?: string }
): Promise<void> {
  try {
    const resume = await em.transactional(async (transactionEm) => {
      const scope = { tenantId: options.tenantId, organizationId: options.organizationId }
      const instance = await findOneWithDecryption(
        transactionEm as import('@mikro-orm/postgresql').EntityManager,
        WorkflowInstance,
        { id: options.workflowInstanceId, deletedAt: null, ...scope },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        scope,
      )
      if (instance?.status !== 'PAUSED' || instance.currentStepId !== route.stepId) return

      const stepHandler = container.resolve<typeof stepHandlerModule>('stepHandler')
      const transitionHandler = container.resolve<typeof transitionHandlerModule>('transitionHandler')

      const stepInstance = await findOneWithDecryption(
        transactionEm as import('@mikro-orm/postgresql').EntityManager,
        StepInstance,
        { id: options.stepInstanceId, workflowInstanceId: instance.id, status: 'ACTIVE', ...scope },
        {},
        scope,
      )
      if (stepInstance?.stepId !== route.stepId || stepInstance.stepType !== 'USER_TASK') return
      const definition = await findDefinitionForInstance(transactionEm, instance, scope)
      if (!definition) return
      const userId = await resolveWorkflowDefinitionExecutionUserId(
        transactionEm as SqlEntityManager, definition, options.userId,
      ) ?? undefined
      if (!await resumeObservedInstanceWait(transactionEm, instance, observeInstanceWait(instance))) return
      await stepHandler.exitStep(transactionEm, stepInstance, {
        userTaskId: task.id,
        slaBreached: true,
      })

      const transitionResult = await transitionHandler.executeTransition(
        transactionEm,
        container,
        instance,
        route.stepId,
        route.toStepId,
        {
          workflowContext: instance.context,
          userId,
          transitionId: route.transitionId,
        },
      )

      if (!transitionResult.success) {
        const { handleTransitionFailure } = await import('./workflow-executor')
        const failure = await handleTransitionFailure(transactionEm, container, instance, transitionResult, {
          evalContext: { workflowContext: instance.context, userId },
          fromStepId: route.stepId,
          toStepId: route.toStepId,
          source: 'task-sla-breach',
        })
        if (failure.kind === 'failed' || failure.kind === 'parked') return
      }

      return { instanceId: instance.id, userId }
    })
    if (resume) {
      const workflowExecutor = container.resolve<typeof workflowExecutorModule>('workflowExecutor')
      await workflowExecutor.executeWorkflow(em, container, resume.instanceId, { userId: resume.userId })
    }
  } catch (error) {
    logger.error('Failed to follow the SLA-breach route', {
      component: 'task-sla',
      taskId: task.id,
      err: error,
    })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'workflows',
        code: 'workflows.task_sla_breach_route_failed',
        attributes: { taskId: task.id, workflowInstanceId: options.workflowInstanceId },
      })
    } catch (reportingError) {
      logger.warn('Failed to report SLA-breach route error', { taskId: task.id, err: reportingError })
    }
  }
}

async function logTaskSlaEvent(
  em: EntityManager,
  container: AwilixContainer,
  options: RunTaskSlaJobOptions,
  eventType: string,
  eventData: Record<string, unknown>
): Promise<void> {
  try {
    const eventLogger = container.resolve<{
      logWorkflowEvent: (
        em: EntityManager,
        event: Record<string, unknown>
      ) => Promise<unknown>
    }>('eventLogger')

    await eventLogger.logWorkflowEvent(em, {
      workflowInstanceId: options.workflowInstanceId,
      stepInstanceId: options.stepInstanceId,
      ...(options.branchInstanceId ? { branchInstanceId: options.branchInstanceId } : {}),
      eventType,
      eventData,
      userId: options.userId,
      tenantId: options.tenantId,
      organizationId: options.organizationId,
    })
  } catch (error) {
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.task_sla.log_failed' })
    if (eventType === 'USER_TASK_REMINDER_DUE') throw error
    logger.error('Failed to log task SLA workflow event', {
      component: 'task-sla',
      taskId: options.userTaskId,
      eventType,
      err: error,
    })
  }
}

async function emitTaskSlaEvent(
  em: EntityManager,
  eventId: 'workflows.task.reminder_due' | 'workflows.task.deadline_breached' | 'workflows.task.assigned',
  task: UserTask,
  options: RunTaskSlaJobOptions
): Promise<void> {
  try {
    const scope = { tenantId: options.tenantId, organizationId: options.organizationId }
    const instance = await findOneWithDecryption(em as SqlEntityManager, WorkflowInstance, {
      id: options.workflowInstanceId, deletedAt: null, ...scope,
    }, {}, scope)

    await emitWorkflowsEvent(
      eventId,
      {
        taskId: task.id,
        taskName: task.taskName,
        workflowInstanceId: options.workflowInstanceId,
        workflowId: instance?.workflowId ?? null,
        workflowName: instance?.workflowId ?? '',
        assignedUserId: task.claimedBy ?? task.assignedTo ?? null,
        assignedToRoles: task.assignedToRoles ?? null,
        dueDate: options.deadlineAt,
        entityBindings: task.entityBindings ?? null,
        ...(task.completion ? { completion: task.completion } : {}),
        tenantId: options.tenantId,
        organizationId: options.organizationId,
      },
      { persistent: true, ...organizationEventScope(options) }
    )
  } catch (error) {
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.task_sla.emit_failed' })
    logger.error('Failed to emit task SLA event', {
      component: 'task-sla',
      taskId: task.id,
      eventId,
      err: error,
    })
  }
}
