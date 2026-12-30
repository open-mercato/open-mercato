/**
 * Task commands for the Kanban board of screen 6 and the drawer of screen 7 (D-2).
 *
 * A subtask is not a second entity — it is a task with `parent_task_id` set, carrying
 * its own status, assignee and time entries. Everything that follows from that is
 * enforced here rather than trusted from the request:
 *
 *  1. **Depth is capped at one.** Creating or re-parenting under a task that itself has
 *     a parent is refused with `400 subtask_depth_exceeded`, and a task that already
 *     holds children may not become one. The board therefore renders exactly the
 *     top-level tasks and the drawer exactly one level below them.
 *  2. **Soft-deleting a parent soft-deletes its children in the same transaction.**
 *     Time entries are deliberately left alone: they keep pointing at the deleted task
 *     so a closed report still resolves its line labels.
 *  3. **A task lives in exactly one project (§2).** Moving one between projects would
 *     invalidate its reference, its column and every report line quoting it, so the
 *     request is refused instead of silently ignored.
 *  4. **Done-ness has one source of truth** — the status column's `is_done`. There is
 *     no `is_done` on the task; landing on a terminal column stamps `closed_at` and
 *     leaving one clears it.
 *
 * `title` is the only field a caller must supply beyond scoping and the project
 * (US-C1): the status defaults to the project's `is_default` column and the assignee
 * to the creator, both overridable.
 *
 * The rollup (`ownMinutes` / `loggedMinutes` / `childCount`) is NOT computed here — it
 * is a read-side concern owned by `lib/time-tracking/rollup.ts`.
 */

import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  CommandHandler,
  CommandReplayOperation,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { StaffSupportTicket, StaffTeamMember, StaffTimeProject, StaffTimeTask, StaffTimeTaskStatus, StaffTimeTaskTag } from '../data/entities'
import {
  staffTimeTaskCreateSchema,
  staffTimeTaskStatusChangeSchema,
  staffTimeTaskUpdateSchema,
  type StaffTimeTaskCreateInput,
  type StaffTimeTaskUpdateInput,
} from '../data/validators'
import { replaceTaskTags } from './timesheets-tags'
import { emitStaffEvent } from '../events'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { resolveTimesheetAuditUserId, resolveTimesheetStaffUserId } from '../lib/time-tracking/principal'
import { assertProjectAccess } from '../lib/time-tracking/access'
import { resolveListProjectAccess } from '../lib/time-tracking/listProjectAccess'
import { nextStatusPosition } from '../lib/timesheets-tasks/statusPositions'
import {
  allocateTaskReference,
  isTaskReferenceConflict,
  withTaskReferenceRetry,
} from '../lib/timesheets-tasks/taskReference'
import {
  SUBTASK_DEPTH_EXCEEDED_CODE,
  planTaskSoftDelete,
  rejectTaskParent,
  type TaskParentRejection,
} from '../lib/timesheets-tasks/taskHierarchy'
import {
  applyScopeToWhere,
  resolveCommandActorScope,
  commandInputScope,
  ensureOrganizationScope,
  ensureTenantScope,
  explicitStaffCommandScope,
  extractUndoPayload,
  isStaffReplaySystemActor,
  lockLiveProjectForWrite,
  normalizeStaffReplayId,
  resolveStaffReplayEm,
  resolveConsistentStaffReplayId,
  resolveStaffReplayInputRecord,
  resolveStaffReplayProjectAccess,
  resolveStaffReplayScope,
  scopeForDecryption,
  scopedStaffSnapshotWhere,
  staffSnapshotScopeFromContext,
  staffSnapshotScopeFromSnapshot,
  throwStaffReplayForbidden,
  type StaffCommandScope,
  type StaffSnapshotScope,
} from './shared'

export const staffTimeTaskCommandIds = {
  create: 'staff.timesheets.tasks.create',
  update: 'staff.timesheets.tasks.update',
  delete: 'staff.timesheets.tasks.delete',
  statusChange: 'staff.timesheets.tasks.status_change',
} as const

/**
 * Resource kind the board's drag endpoint presents to the mutation-guard registry
 * and to the command-level optimistic lock. It matches the entity naming the other
 * hand-written timesheets routes use (`staff.timesheets.time_entry`,
 * `staff.timesheets.time_project`) so an `OM_OPTIMISTIC_LOCK` allow-list can name
 * it. The audit `resourceKind` stays `staff.timesheets.task`, which is what the
 * other task commands already write.
 */
export const STAFF_TIME_TASK_RESOURCE_KIND = 'staff.timesheets.time_task'

export const TASK_DEPTH_EXCEEDED_CODE = SUBTASK_DEPTH_EXCEEDED_CODE
export const TASK_PARENT_SELF_CODE = 'task_parent_self'
export const TASK_PARENT_PROJECT_MISMATCH_CODE = 'task_parent_project_mismatch'
export const TASK_PROJECT_MOVE_UNSUPPORTED_CODE = 'task_project_move_unsupported'
export const TASK_STATUS_MISSING_CODE = 'task_status_missing'
export const TASK_REFERENCE_CONFLICT_CODE = 'task_reference_conflict'

const logger = createLogger('staff').child({ component: 'commands/timesheets-tasks' })

export const taskCrudIndexer: CrudIndexerConfig<StaffTimeTask> = {
  entityType: 'staff:staff_time_task',
}

/**
 * `staff.timesheets.time_task.{created,updated,deleted}` from `events.ts`. The
 * lifecycle `…status_changed` event belongs to the dedicated status endpoint that
 * owns the drag-and-drop move, not to these generic writes.
 */
export const taskCrudEvents: CrudEventsConfig<StaffTimeTask> = {
  module: 'staff',
  entity: 'timesheets.time_task',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

/**
 * The resource tag the tasks CRUD route caches its list pages under —
 * `makeCrudRoute` derives it from `events.module` + `events.entity`, so it is read
 * from the same config here rather than restated.
 *
 * Commands executed straight from a route (the board's move endpoint) are
 * invalidated by the command bus from the audit `resourceKind`, which for tasks is
 * `staff.timesheets.task` — a different tag. Without this alias a drag left every
 * cached page of the tasks list in place, so the board's refetch after a successful
 * move was answered with the pre-move page: the card snapped back with no error,
 * and the stale `updated_at` that page carried made the next move answer 409
 * "changed by someone else" until the entry expired. `ENABLE_CRUD_API_CACHE` off
 * hides it; the ephemeral QA and integration environments run with it on.
 */
export const TASK_LIST_CACHE_RESOURCE = `${taskCrudEvents.module}.${taskCrudEvents.entity}`

type Translate = (key: string, fallback: string) => string

type TaskSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  timeProjectId: string
  parentTaskId: string | null
  taskStatusId: string
  sequenceNumber: number
  reference: string
  title: string
  description: string | null
  assigneeStaffMemberId: string | null
  position: number
  createdByUserId: string | null
  closedAt: string | null
  deletedAt: string | null
  tagIds?: string[]
}

type TaskUndoPayload = {
  before?: TaskSnapshot | null
  after?: TaskSnapshot | null
  /** Children the delete took with it, so undo can put the whole set back. */
  cascadedChildren?: TaskSnapshot[] | null
  /** Support tickets this delete soft-deleted; undo restores exactly these and no others. */
  cascadedSupportTicketIds?: string[] | null
}

const DIFFED_FIELDS = [
  'parentTaskId',
  'taskStatusId',
  'title',
  'description',
  'assigneeStaffMemberId',
  'position',
  'closedAt',
  'tagIds',
] as const

function toSnapshot(task: StaffTimeTask): TaskSnapshot {
  return {
    id: task.id,
    tenantId: task.tenantId,
    organizationId: task.organizationId,
    timeProjectId: task.timeProjectId,
    parentTaskId: task.parentTaskId ?? null,
    taskStatusId: task.taskStatusId,
    sequenceNumber: task.sequenceNumber,
    reference: task.reference,
    title: task.title,
    description: task.description ?? null,
    assigneeStaffMemberId: task.assigneeStaffMemberId ?? null,
    position: task.position,
    createdByUserId: task.createdByUserId ?? null,
    closedAt: task.closedAt ? task.closedAt.toISOString() : null,
    deletedAt: task.deletedAt ? task.deletedAt.toISOString() : null,
  }
}

function snapshotScopeWhere(scope?: StaffSnapshotScope | null): { tenantId?: string; organizationId?: string } {
  const where: { tenantId?: string; organizationId?: string } = {}
  if (scope?.tenantId) where.tenantId = scope.tenantId
  if (scope?.organizationId) where.organizationId = scope.organizationId
  return where
}

async function loadTaskSnapshot(
  em: EntityManager,
  id: string,
  scope?: StaffSnapshotScope | null,
  includeTags = false,
): Promise<TaskSnapshot | null> {
  const task = await findOneWithDecryption<StaffTimeTask>(em, StaffTimeTask, scopedStaffSnapshotWhere(id, scope), undefined, scope ?? undefined)
  if (!task) return null
  const snapshot = toSnapshot(task)
  if (includeTags) {
    const tags = await em.find(StaffTimeTaskTag, {
      tenantId: task.tenantId, organizationId: task.organizationId, taskId: task.id,
    }, { fields: ['tagId'], orderBy: { tagId: 'asc' } })
    snapshot.tagIds = tags.map(row => row.tagId)
  }
  return snapshot
}

async function loadChildSnapshots(
  em: EntityManager,
  parentTaskId: string,
  scope?: StaffSnapshotScope | null,
): Promise<TaskSnapshot[]> {
  const children = await findWithDecryption<StaffTimeTask>(
    em,
    StaffTimeTask,
    {
      parentTaskId,
      deletedAt: null,
      ...snapshotScopeWhere(scope),
    },
    undefined,
    scope ?? undefined,
  )
  return children.map(toSnapshot)
}

function notFoundError(translate: Translate): CrudHttpError {
  return new CrudHttpError(404, {
    error: translate('staff.time_tracking.tasks.errors.notFound', 'Task not found or not accessible.'),
  })
}

function projectNotFoundError(translate: Translate): CrudHttpError {
  const message = translate('staff.timesheets.errors.projectNotFound', 'Time project not found or not accessible.')
  return new CrudHttpError(422, { error: message, fieldErrors: { timeProjectId: message } })
}

function statusNotFoundError(translate: Translate): CrudHttpError {
  const message = translate(
    'staff.time_tracking.tasks.errors.statusNotFound',
    'That column does not belong to this project.',
  )
  return new CrudHttpError(422, { error: message, fieldErrors: { taskStatusId: message } })
}

function statusMissingError(translate: Translate): CrudHttpError {
  return new CrudHttpError(422, {
    code: TASK_STATUS_MISSING_CODE,
    error: translate(
      'staff.time_tracking.tasks.errors.statusMissing',
      'This project has no columns yet, so a task cannot be placed on its board.',
    ),
  })
}

function parentNotFoundError(translate: Translate): CrudHttpError {
  const message = translate(
    'staff.time_tracking.tasks.errors.parentNotFound',
    'Parent task not found or not accessible.',
  )
  return new CrudHttpError(422, { error: message, fieldErrors: { parentTaskId: message } })
}

function assigneeNotFoundError(translate: Translate): CrudHttpError {
  const message = translate(
    'staff.timesheets.errors.staffMemberNotFound',
    'Staff member not found or not accessible.',
  )
  return new CrudHttpError(422, { error: message, fieldErrors: { assigneeStaffMemberId: message } })
}

/**
 * The one refusal the drawer has to be able to explain: nesting is one level deep, so
 * a subtask can neither gain a subtask nor be handed to another subtask.
 */
function parentRejectionError(translate: Translate, rejection: TaskParentRejection): CrudHttpError {
  if (rejection === 'self_parent') {
    const message = translate(
      'staff.time_tracking.tasks.errors.parentSelf',
      'A task cannot be its own subtask.',
    )
    return new CrudHttpError(400, {
      code: TASK_PARENT_SELF_CODE,
      error: message,
      fieldErrors: { parentTaskId: message },
    })
  }
  if (rejection === 'parent_project_mismatch') {
    const message = translate(
      'staff.time_tracking.tasks.errors.parentProjectMismatch',
      'A subtask must stay in the same project as its parent.',
    )
    return new CrudHttpError(422, {
      code: TASK_PARENT_PROJECT_MISMATCH_CODE,
      error: message,
      fieldErrors: { parentTaskId: message },
    })
  }
  const message = translate(
    'staff.time_tracking.tasks.errors.subtaskDepthExceeded',
    'Subtasks are one level deep. A subtask cannot have subtasks of its own.',
  )
  return new CrudHttpError(400, {
    code: TASK_DEPTH_EXCEEDED_CODE,
    error: message,
    fieldErrors: { parentTaskId: message },
  })
}

function referenceConflictError(translate: Translate): CrudHttpError {
  return new CrudHttpError(409, {
    code: TASK_REFERENCE_CONFLICT_CODE,
    error: translate(
      'staff.time_tracking.tasks.errors.referenceConflict',
      'Could not allocate a task number right now. Try again.',
    ),
  })
}

async function requireProject(
  em: EntityManager,
  timeProjectId: string,
  scope: StaffCommandScope,
  translate: Translate,
): Promise<StaffTimeProject> {
  const project = await lockLiveProjectForWrite(em, timeProjectId, scope)
  if (!project) throw projectNotFoundError(translate)
  return project
}

/**
 * The column a task lands on: the requested one when it belongs to this project, and
 * otherwise the project's `is_default` entry point. The board invariants guarantee one
 * exists; the positional fallback only covers a board repaired by hand.
 */
export async function resolveTaskStatus(
  em: EntityManager,
  timeProjectId: string,
  requestedStatusId: string | null | undefined,
  scope: StaffCommandScope,
  translate: Translate,
): Promise<StaffTimeTaskStatus> {
  if (requestedStatusId) {
    const status = await em.findOne(
      StaffTimeTaskStatus,
      applyScopeToWhere<StaffTimeTaskStatus>({ id: requestedStatusId, timeProjectId, deletedAt: null }, scope),
    )
    if (!status) throw statusNotFoundError(translate)
    return status
  }
  const board = await em.find(
    StaffTimeTaskStatus,
    applyScopeToWhere<StaffTimeTaskStatus>({ timeProjectId, deletedAt: null }, scope),
  )
  if (board.length === 0) throw statusMissingError(translate)
  const ordered = [...board].sort((left, right) => left.position - right.position)
  return ordered.find((status) => status.isDefault) ?? ordered[0]
}

async function requireParentTask(
  em: EntityManager,
  parentTaskId: string,
  scope: StaffCommandScope,
  translate: Translate,
): Promise<StaffTimeTask> {
  const parent = await findOneWithDecryption<StaffTimeTask>(
    em,
    StaffTimeTask,
    applyScopeToWhere<StaffTimeTask>({ id: parentTaskId, deletedAt: null }, scope),
    undefined,
    scope,
  )
  if (!parent) throw parentNotFoundError(translate)
  return parent
}

async function resolveStaffMemberIdForUser(
  em: EntityManager,
  userId: string | null | undefined,
  scope: StaffCommandScope,
): Promise<string | null> {
  if (!userId) return null
  const member = await findOneWithDecryption(
    em,
    StaffTeamMember,
    applyScopeToWhere<StaffTeamMember>({ userId, deletedAt: null }, scope),
    undefined,
    scopeForDecryption(scope),
  )
  return member?.id ?? null
}

async function requireStaffMember(
  em: EntityManager,
  staffMemberId: string,
  scope: StaffCommandScope,
  translate: Translate,
): Promise<string> {
  const member = await em.findOne(
    StaffTeamMember,
    applyScopeToWhere<StaffTeamMember>({ id: staffMemberId, deletedAt: null }, scope),
  )
  if (!member) throw assigneeNotFoundError(translate)
  return member.id
}

/**
 * Order within a column, on the same gap grid the columns themselves use: a drop
 * between two cards writes one row instead of renumbering the stack.
 */
export async function nextTaskPosition(
  em: EntityManager,
  timeProjectId: string,
  taskStatusId: string,
  scope: StaffCommandScope,
): Promise<number> {
  const siblings = await em.find(
    StaffTimeTask,
    applyScopeToWhere<StaffTimeTask>({ timeProjectId, taskStatusId, deletedAt: null }, scope),
  )
  return nextStatusPosition(siblings.map((task) => task.position))
}

/**
 * The highest number the project has EVER handed out, deleted rows included. The
 * unique index only covers live rows, so a soft-deleted `TT-142` would otherwise let
 * the next task reuse that reference — and a closed report quoting the old one would
 * suddenly read as the new one.
 */
export async function readHighestSequenceNumber(
  em: EntityManager,
  timeProjectId: string,
  scope: StaffCommandScope,
): Promise<number> {
  const [highest] = await em.find(StaffTimeTask, applyScopeToWhere<StaffTimeTask>({ timeProjectId }, scope), {
    fields: ['sequenceNumber'], orderBy: { sequenceNumber: 'desc' }, limit: 1,
  })
  return highest?.sequenceNumber ?? 0
}

/**
 * §2: a task lives in exactly one project. The update schema has no `timeProjectId`,
 * so a caller sending one would otherwise have it silently dropped and believe the
 * move succeeded.
 */
function assertNoProjectMove(rawInput: unknown, task: StaffTimeTask, translate: Translate): void {
  if (!rawInput || typeof rawInput !== 'object') return
  const requested = (rawInput as Record<string, unknown>).timeProjectId
  if (requested === undefined || requested === null) return
  if (typeof requested === 'string' && requested === task.timeProjectId) return
  const message = translate(
    'staff.time_tracking.tasks.errors.projectMoveUnsupported',
    'A task cannot be moved to another project. Create it in the target project instead.',
  )
  throw new CrudHttpError(400, {
    code: TASK_PROJECT_MOVE_UNSUPPORTED_CODE,
    error: message,
    fieldErrors: { timeProjectId: message },
  })
}

export function applyStatusToTask(task: StaffTimeTask, status: StaffTimeTaskStatus, now: Date): void {
  task.taskStatusId = status.id
  // Done-ness comes from the column, never from a boolean on the task: landing on a
  // terminal column closes it, leaving one re-opens it.
  if (status.isDone) {
    if (!task.closedAt) task.closedAt = now
  } else {
    task.closedAt = null
  }
}

async function assertTaskProjectWriteAccess(
  ctx: CommandRuntimeContext,
  timeProjectId: string,
  scope: { tenantId?: string | null; organizationId?: string | null },
  onDenied: () => Error,
): Promise<void> {
  if (!ctx.auth) return
  const access = await resolveListProjectAccess({
    container: ctx.container,
    auth: ctx.auth,
    selectedOrganizationId: scope.organizationId ?? ctx.selectedOrganizationId ?? null,
    request: ctx.request,
  })
  if (!assertProjectAccess(access, timeProjectId)) {
    throw onDenied()
  }
}

async function assertTaskUndoAccess(ctx: CommandRuntimeContext, task: TaskSnapshot | StaffTimeTask, translate: Translate) {
  ensureTenantScope(ctx, task.tenantId)
  ensureOrganizationScope(ctx, task.organizationId)
  await assertTaskProjectWriteAccess(ctx, task.timeProjectId, task, () => notFoundError(translate))
}

function isTaskSnapshot(value: unknown): value is TaskSnapshot {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string'
    && typeof record.tenantId === 'string'
    && typeof record.organizationId === 'string'
    && typeof record.timeProjectId === 'string'
  )
}

async function evaluateTaskReplayAccess(params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<boolean> {
  const { operation, input, ctx, logEntry, em } = params
  if (isStaffReplaySystemActor(ctx)) return true
  const userId = normalizeStaffReplayId(ctx.auth?.sub)
  if (!userId) return false

  const payload = extractUndoPayload<TaskUndoPayload>(logEntry)
  const before = payload?.before
    ?? (isTaskSnapshot(logEntry.snapshotBefore) ? logEntry.snapshotBefore : null)
  const after = payload?.after
    ?? (isTaskSnapshot(logEntry.snapshotAfter) ? logEntry.snapshotAfter : null)
  const inputRecord = resolveStaffReplayInputRecord(logEntry, input)

  const scope = resolveStaffReplayScope(
    ctx,
    before?.tenantId ?? after?.tenantId ?? logEntry.tenantId ?? inputRecord?.tenantId ?? ctx.auth?.tenantId,
    before?.organizationId ?? after?.organizationId ?? logEntry.organizationId ?? inputRecord?.organizationId,
  )
  if (!scope) return false

  const replayEm = resolveStaffReplayEm(ctx, em)
  const taskIdResult = resolveConsistentStaffReplayId({
    operation,
    inputId: inputRecord?.id,
    canonicalIds: [before?.id, after?.id, logEntry.resourceId],
  })
  if (!taskIdResult.ok) return false
  const taskId = taskIdResult.id
  const liveTask = taskId
    ? await replayEm.findOne(StaffTimeTask, {
        id: taskId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
    : null

  const projectIds = new Set<string>()
  if (liveTask?.timeProjectId) projectIds.add(liveTask.timeProjectId)
  if (before?.timeProjectId) projectIds.add(before.timeProjectId)
  if (after?.timeProjectId) projectIds.add(after.timeProjectId)
  if (operation === 'redo') {
    const inputProjectId = normalizeStaffReplayId(inputRecord?.timeProjectId)
    if (inputProjectId) projectIds.add(inputProjectId)
  }

  // Fail closed when no project can be resolved.
  if (projectIds.size === 0) return false

  const access = await resolveStaffReplayProjectAccess(ctx, scope, replayEm)
  for (const timeProjectId of projectIds) {
    if (!assertProjectAccess(access, timeProjectId)) return false
  }
  return true
}


const taskReplayAuthorization = {
  features: ['staff.timesheets.tasks.manage'] as const,
}

const authorizeTaskReplay = async (params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
}): Promise<void> => {
  const allowed = await evaluateTaskReplayAccess(params)
  if (!allowed) await throwStaffReplayForbidden()
}

const createTaskCommand: CommandHandler<StaffTimeTaskCreateInput, { taskId: string }> = {
  id: staffTimeTaskCommandIds.create,
  replayAuthorization: taskReplayAuthorization,
  authorizeReplay: authorizeTaskReplay,
  async execute(rawInput, ctx) {
    const parsed = staffTimeTaskCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = commandInputScope(ctx, parsed.tenantId, parsed.organizationId)
    const { translate } = await resolveTranslations()
    await assertTaskProjectWriteAccess(ctx, parsed.timeProjectId, scope, () => projectNotFoundError(translate))
    const baseEm = ctx.container.resolve('em') as EntityManager
    const createdByUserId = resolveTimesheetAuditUserId(ctx.auth)
    const staffUserId = resolveTimesheetStaffUserId(ctx.auth)

    let record: StaffTimeTask
    try {
      record = await withTaskReferenceRetry(async () => {
        // A fresh fork per attempt: a lost race aborts the transaction, so the retry
        // re-reads the project's highest number rather than reusing a stale max.
        const em = baseEm.fork()
        let created: StaffTimeTask | null = null
        let plan: {
          project: StaffTimeProject
          status: StaffTimeTaskStatus
          parentTaskId: string | null
          assigneeStaffMemberId: string | null
          position: number
          highestSequenceNumber: number
        } | null = null

        await withAtomicFlush(
          em,
          [
            async () => {
              const project = await requireProject(em, parsed.timeProjectId, scope, translate)
              const status = await resolveTaskStatus(em, parsed.timeProjectId, parsed.taskStatusId, scope, translate)

              let parentTaskId: string | null = null
              if (parsed.parentTaskId) {
                const parent = await requireParentTask(em, parsed.parentTaskId, scope, translate)
                const rejection = rejectTaskParent(parent, { timeProjectId: parsed.timeProjectId })
                if (rejection) throw parentRejectionError(translate, rejection)
                parentTaskId = parent.id
              }

              // US-C1: the creator owns the task unless the request says otherwise.
              const assigneeStaffMemberId = parsed.assigneeStaffMemberId
                ? await requireStaffMember(em, parsed.assigneeStaffMemberId, scope, translate)
                : await resolveStaffMemberIdForUser(em, staffUserId, scope)

              plan = {
                project,
                status,
                parentTaskId,
                assigneeStaffMemberId,
                position:
                  parsed.position ?? (await nextTaskPosition(em, parsed.timeProjectId, status.id, scope)),
                highestSequenceNumber: await readHighestSequenceNumber(em, parsed.timeProjectId, scope),
              }
            },
            () => {
              if (!plan) throw notFoundError(translate)
              const now = new Date()
              const allocation = allocateTaskReference(plan.project.code, plan.highestSequenceNumber)
              created = em.create(StaffTimeTask, {
                tenantId: parsed.tenantId,
                organizationId: parsed.organizationId,
                timeProjectId: parsed.timeProjectId,
                parentTaskId: plan.parentTaskId,
                taskStatusId: plan.status.id,
                sequenceNumber: allocation.sequenceNumber,
                reference: allocation.reference,
                title: parsed.title,
                description: parsed.description ?? null,
                assigneeStaffMemberId: plan.assigneeStaffMemberId,
                position: plan.position,
                createdByUserId,
                closedAt: plan.status.isDone ? now : null,
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
              })
              em.persist(created)
            },
            async () => {
              if (parsed.tagIds !== undefined && created) await replaceTaskTags(em, created, parsed.tagIds, translate)
            },
          ],
          { transaction: true, label: staffTimeTaskCommandIds.create },
        )

        if (!created) throw notFoundError(translate)
        return created as StaffTimeTask
      })
    } catch (err) {
      // The retry budget ran out — the caller retries rather than getting a duplicate.
      if (isTaskReferenceConflict(err)) throw referenceConflictError(translate)
      throw err
    }

    await emitCrudSideEffects({
      dataEngine: ctx.container.resolve('dataEngine'),
      action: 'created',
      entity: record,
      identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      events: taskCrudEvents,
      indexer: taskCrudIndexer,
    })

    return { taskId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadTaskSnapshot(em, result.taskId, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return null
    return { snapshot }
  },
  buildLog: async ({ result, ctx }) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadTaskSnapshot(em, result.taskId, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.timesheets.tasks.create', 'Create task'),
      resourceKind: 'staff.timesheets.task',
      resourceId: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      snapshotAfter: snapshot,
      payload: {
        undo: { after: snapshot } satisfies TaskUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TaskUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    await deleteTaskAndChildren({ id: after.id }, ctx, after)
  },
}

export type TaskAssigneeChangeReason = 'default' | 'claim' | 'release' | 'manual'

export function emitTaskAssigneeChanged(
  task: Pick<StaffTimeTask, 'id' | 'tenantId' | 'organizationId' | 'timeProjectId' | 'assigneeStaffMemberId'>,
  previousAssigneeStaffMemberId: string | null,
  changeKind: TaskAssigneeChangeReason,
  actorUserId: string | null = null,
): void {
  void emitStaffEvent(
    'staff.timesheets.time_task.assignee_changed',
    {
      id: task.id,
      tenantId: task.tenantId,
      organizationId: task.organizationId,
      timeProjectId: task.timeProjectId,
      previousAssigneeStaffMemberId,
      assigneeStaffMemberId: task.assigneeStaffMemberId ?? null,
      changeKind,
      actorUserId,
    },
    { persistent: true, ...organizationEventScope(task) },
  ).catch((err) => {
    logger.error('staff.timesheets.time_task.assignee_changed emit failed', { err, taskId: task.id })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.task_assignee_changed_emit_failed' })
  })
}

const updateTaskCommand: CommandHandler<StaffTimeTaskUpdateInput, { taskId: string }> = {
  id: staffTimeTaskCommandIds.update,
  replayAuthorization: taskReplayAuthorization,
  authorizeReplay: authorizeTaskReplay,
  async prepare(rawInput, ctx) {
    const parsed = staffTimeTaskUpdateSchema.safeParse(rawInput)
    if (!parsed.success) return {}
    const em = ctx.container.resolve('em') as EntityManager
    const before = await loadTaskSnapshot(em, parsed.data.id, staffSnapshotScopeFromContext(ctx), parsed.data.tagIds !== undefined)
    if (!before) return {}
    return { before: { snapshot: before } }
  },
  async execute(rawInput, ctx) {
    const parsed = staffTimeTaskUpdateSchema.parse(rawInput)
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = await resolveCommandActorScope(ctx)

    const task = await findOneWithDecryption<StaffTimeTask>(
      em,
      StaffTimeTask,
      applyScopeToWhere<StaffTimeTask>({ id: parsed.id, deletedAt: null }, scope),
      undefined,
      scope,
    )
    if (!task) throw notFoundError(translate)
    ensureTenantScope(ctx, task.tenantId)
    ensureOrganizationScope(ctx, task.organizationId)
    await assertTaskProjectWriteAccess(
      ctx,
      task.timeProjectId,
      { tenantId: task.tenantId, organizationId: task.organizationId },
      () => notFoundError(translate),
    )
    assertNoProjectMove(rawInput, task, translate)

    let targetStatus: StaffTimeTaskStatus | null = null
    let targetParentTaskId: string | null | undefined
    let targetAssigneeStaffMemberId: string | null | undefined
    const previousAssigneeStaffMemberId = task.assigneeStaffMemberId ?? null

    await withAtomicFlush(
      em,
      [
        async () => {
          if (parsed.taskStatusId !== undefined) {
            targetStatus = await resolveTaskStatus(em, task.timeProjectId, parsed.taskStatusId, scope, translate)
          }

          if (parsed.parentTaskId !== undefined) {
            if (parsed.parentTaskId === null) {
              targetParentTaskId = null
            } else {
              const parent = await requireParentTask(em, parsed.parentTaskId, scope, translate)
              const childCount = await em.count(
                StaffTimeTask,
                applyScopeToWhere<StaffTimeTask>({ parentTaskId: task.id, deletedAt: null }, scope),
              )
              const rejection = rejectTaskParent(parent, {
                id: task.id,
                timeProjectId: task.timeProjectId,
                childCount,
              })
              if (rejection) throw parentRejectionError(translate, rejection)
              targetParentTaskId = parent.id
            }
          }

          if (parsed.assigneeStaffMemberId !== undefined) {
            targetAssigneeStaffMemberId = parsed.assigneeStaffMemberId
              ? await requireStaffMember(em, parsed.assigneeStaffMemberId, scope, translate)
              : null
          }
        },
        () => {
          const now = new Date()
          if (parsed.title !== undefined) task.title = parsed.title
          if (parsed.description !== undefined) task.description = parsed.description ?? null
          if (parsed.position !== undefined) task.position = parsed.position
          if (targetParentTaskId !== undefined) task.parentTaskId = targetParentTaskId
          if (targetAssigneeStaffMemberId !== undefined) task.assigneeStaffMemberId = targetAssigneeStaffMemberId
          if (targetStatus) applyStatusToTask(task, targetStatus, now)
          task.updatedAt = now
        },
        async () => {
          if (parsed.tagIds !== undefined) await replaceTaskTags(em, task, parsed.tagIds, translate)
        },
      ],
      { transaction: true, label: staffTimeTaskCommandIds.update },
    )

    await emitCrudSideEffects({
      dataEngine: ctx.container.resolve('dataEngine'),
      action: 'updated',
      entity: task,
      identifiers: { id: task.id, organizationId: task.organizationId, tenantId: task.tenantId },
      events: taskCrudEvents,
      indexer: taskCrudIndexer,
    })

    const nextAssigneeStaffMemberId = task.assigneeStaffMemberId ?? null
    if (targetAssigneeStaffMemberId !== undefined && nextAssigneeStaffMemberId !== previousAssigneeStaffMemberId) {
      emitTaskAssigneeChanged(task, previousAssigneeStaffMemberId, 'manual', ctx.auth?.sub ?? null)
    }

    return { taskId: task.id }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = (snapshots.before as { snapshot?: TaskSnapshot } | undefined)?.snapshot
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadTaskSnapshot(em, before.id, staffSnapshotScopeFromSnapshot(before), before.tagIds !== undefined)
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.timesheets.tasks.update', 'Update task'),
      resourceKind: 'staff.timesheets.task',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(
        before as unknown as Record<string, unknown>,
        after as unknown as Record<string, unknown>,
        [...DIFFED_FIELDS],
      ),
      payload: {
        undo: { before, after } satisfies TaskUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TaskUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const task = await findOneWithDecryption<StaffTimeTask>(
      em,
      StaffTimeTask,
      scopedStaffSnapshotWhere(before.id, staffSnapshotScopeFromSnapshot(before)),
      undefined,
      staffSnapshotScopeFromSnapshot(before) ?? undefined,
    )
    if (!task) return

    const { translate } = await resolveTranslations()
    await assertTaskUndoAccess(ctx, task, translate)
    await withAtomicFlush(em, [
      () => {
        task.parentTaskId = before.parentTaskId
        task.taskStatusId = before.taskStatusId
        task.title = before.title
        task.description = before.description
        task.assigneeStaffMemberId = before.assigneeStaffMemberId
        task.position = before.position
        task.closedAt = before.closedAt ? new Date(before.closedAt) : null
        task.updatedAt = new Date()
      },
      async () => {
        if (before.tagIds !== undefined) await replaceTaskTags(em, task, before.tagIds, translate)
      },
    ], { transaction: true, label: staffTimeTaskCommandIds.update + '.undo' })

    await emitCrudUndoSideEffects({
      dataEngine: ctx.container.resolve('dataEngine'),
      action: 'updated',
      entity: task,
      identifiers: { id: task.id, organizationId: task.organizationId, tenantId: task.tenantId },
      events: taskCrudEvents,
      indexer: taskCrudIndexer,
    })
  },
}

export type StaffTimeTaskDeleteResult = {
  taskId: string
  childIds: string[]
  supportTicketIds: string[]
}

async function deleteTaskAndChildren(input: { id?: string }, ctx: CommandRuntimeContext, undo?: TaskSnapshot) {
  const { translate } = await resolveTranslations()
  const id = input?.id
  if (!id) {
    throw new CrudHttpError(400, {
      error: translate('staff.time_tracking.tasks.errors.idRequired', 'Task id is required.'),
    })
  }
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const scope = undo ? explicitStaffCommandScope(undo.tenantId, undo.organizationId) : await resolveCommandActorScope(ctx)
  const task = await findOneWithDecryption<StaffTimeTask>(
    em,
    StaffTimeTask,
    applyScopeToWhere<StaffTimeTask>({ id, deletedAt: null }, scope),
    undefined,
    scope,
  )
  if (!task) throw notFoundError(translate)
  ensureTenantScope(ctx, task.tenantId)
  ensureOrganizationScope(ctx, task.organizationId)
  await assertTaskProjectWriteAccess(
    ctx,
    task.timeProjectId,
    { tenantId: task.tenantId, organizationId: task.organizationId },
    () => notFoundError(translate),
  )

  let children: StaffTimeTask[] = []
  let childIds: string[] = []
  let supportTickets: StaffSupportTicket[] = []
  const supportTicketIds: string[] = []

  await withAtomicFlush(
    em,
    [
      async () => {
        // Only a top-level task can carry a cascade; the depth rule guarantees a
        // child has none, so the walk is exactly one level.
        children = task.parentTaskId
          ? []
          : await findWithDecryption<StaffTimeTask>(
            em,
            StaffTimeTask,
            applyScopeToWhere<StaffTimeTask>({ parentTaskId: task.id, deletedAt: null }, scope),
            undefined,
            scope,
          )
        supportTickets = await findWithDecryption(
          em,
          StaffSupportTicket,
          {
            taskId: { $in: [task.id, ...children.map((child) => child.id)] },
            tenantId: task.tenantId,
            organizationId: task.organizationId,
            deletedAt: null,
          },
          undefined,
          { tenantId: task.tenantId, organizationId: task.organizationId },
        )
      },
      () => {
        const plan = planTaskSoftDelete(task, children)
        childIds = plan.childIds
        const now = new Date()
        const byId = new Map(children.map((child) => [child.id, child]))
        task.deletedAt = now
        task.updatedAt = now
        for (const childId of childIds) {
          const child = byId.get(childId)
          if (!child) continue
          child.deletedAt = now
          child.updatedAt = now
        }
        const removedTaskIds = new Set([task.id, ...childIds])
        for (const ticket of supportTickets) {
          if (!removedTaskIds.has(ticket.taskId)) continue
          ticket.deletedAt = now
          ticket.updatedAt = now
          supportTicketIds.push(ticket.id)
        }
        // Time entries are untouched on purpose: a closed report still has to
        // resolve this task's label months after it was removed from the board.
      },
    ],
    { transaction: true, label: staffTimeTaskCommandIds.delete },
  )

  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  for (const removed of [task, ...children.filter((child) => childIds.includes(child.id))]) {
    const emit = undo ? emitCrudUndoSideEffects : emitCrudSideEffects
    await emit({
      dataEngine,
      action: 'deleted',
      entity: removed,
      identifiers: { id: removed.id, organizationId: removed.organizationId, tenantId: removed.tenantId },
      events: taskCrudEvents,
      indexer: taskCrudIndexer,
    })
  }

  return { taskId: task.id, childIds, supportTicketIds }
}

const deleteTaskCommand: CommandHandler<{ id?: string }, StaffTimeTaskDeleteResult> = {
  id: staffTimeTaskCommandIds.delete,
  replayAuthorization: taskReplayAuthorization,
  authorizeReplay: authorizeTaskReplay,
  async prepare(input, ctx) {
    const id = input?.id
    if (!id) return {}
    const em = ctx.container.resolve('em') as EntityManager
    const scope = staffSnapshotScopeFromContext(ctx)
    const before = await loadTaskSnapshot(em, id, scope)
    if (!before) return {}
    const cascadedChildren = before.parentTaskId ? [] : await loadChildSnapshots(em, before.id, scope)
    return { before: { snapshot: before, cascadedChildren } }
  },
  execute: (input, ctx) => deleteTaskAndChildren(input, ctx),
  buildLog: async ({ snapshots, result }) => {
    const prepared = snapshots.before as
      | { snapshot?: TaskSnapshot; cascadedChildren?: TaskSnapshot[] }
      | undefined
    const before = prepared?.snapshot
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.timesheets.tasks.delete', 'Delete task'),
      resourceKind: 'staff.timesheets.task',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
          cascadedChildren: prepared?.cascadedChildren ?? null,
          cascadedSupportTicketIds: result?.supportTicketIds ?? [],
        } satisfies TaskUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TaskUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const snapshotScope = staffSnapshotScopeFromSnapshot(before)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const ids = [before.id, ...(payload?.cascadedChildren ?? []).map((child) => child.id)]
    const restored: StaffTimeTask[] = []
    const restoredTickets: StaffSupportTicket[] = []
    const ticketIds = payload?.cascadedSupportTicketIds ?? []
    const { translate } = await resolveTranslations()
    await assertTaskUndoAccess(ctx, before, translate)

    await withAtomicFlush(
      em,
      [
        async () => {
          const project = await lockLiveProjectForWrite(
            em,
            before.timeProjectId,
            explicitStaffCommandScope(before.tenantId, before.organizationId),
          )
          if (!project) throw projectNotFoundError(translate)
          const tasks = await findWithDecryption<StaffTimeTask>(
            em,
            StaffTimeTask,
            {
              id: { $in: ids },
              ...snapshotScopeWhere(snapshotScope),
            },
            undefined,
            snapshotScope ?? undefined,
          )
          restored.push(...tasks)
          if (ticketIds.length === 0) return
          const tickets = await findWithDecryption(
            em,
            StaffSupportTicket,
            {
              id: { $in: ticketIds },
              taskId: { $in: ids },
              ...snapshotScopeWhere(snapshotScope),
              deletedAt: { $ne: null },
            },
            undefined,
            { tenantId: before.tenantId, organizationId: before.organizationId },
          )
          restoredTickets.push(...tickets)
        },
        () => {
          // Undo restores the whole set the cascade removed, not just the parent.
          for (const task of restored) {
            task.deletedAt = null
            task.updatedAt = new Date()
          }
          for (const ticket of restoredTickets) {
            ticket.deletedAt = null
            ticket.updatedAt = new Date()
          }
        },
      ],
      { transaction: true, label: `${staffTimeTaskCommandIds.delete}.undo` },
    )

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    for (const task of restored) {
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'created',
        entity: task,
        identifiers: { id: task.id, organizationId: task.organizationId, tenantId: task.tenantId },
        events: taskCrudEvents,
        indexer: taskCrudIndexer,
      })
    }
  },
}

/**
 * US-C2: the board drag, and the drawer's subtask tick, which is the same move
 * expressed without a position.
 *
 * It is a command of its own rather than a flavour of `update` for three reasons:
 * the move is the one write on this entity where two people racing the same record
 * is genuinely likely, so it enforces the `updated_at` version and answers 409 on a
 * stale one; the board needs a lifecycle event carrying enough to relocate the card
 * on another client without a refetch; and the column change is the whole payload,
 * so the audit row reads "Move task" instead of a generic update.
 *
 * `closedAt` is NOT re-derived here — `applyStatusToTask` above is the single place
 * that reads the column's `is_done`, shared verbatim with `update`.
 */
const statusChangeInputSchema = staffTimeTaskStatusChangeSchema.extend({
  id: z.string().uuid(),
})

export type StaffTimeTaskStatusChangeCommandInput = z.infer<typeof statusChangeInputSchema>

export type StaffTimeTaskStatusChangeResult = {
  taskId: string
  timeProjectId: string
  previousTaskStatusId: string
  taskStatusId: string
  position: number
  closedAt: string | null
  updatedAt: string | null
}

const STATUS_CHANGE_DIFFED_FIELDS = ['taskStatusId', 'position', 'closedAt'] as const

const statusChangeTaskCommand: CommandHandler<
  StaffTimeTaskStatusChangeCommandInput,
  StaffTimeTaskStatusChangeResult
> = {
  id: staffTimeTaskCommandIds.statusChange,
  replayAuthorization: taskReplayAuthorization,
  authorizeReplay: authorizeTaskReplay,
  async prepare(rawInput, ctx) {
    const parsed = statusChangeInputSchema.safeParse(rawInput)
    if (!parsed.success) return {}
    const em = ctx.container.resolve('em') as EntityManager
    const before = await loadTaskSnapshot(em, parsed.data.id, staffSnapshotScopeFromContext(ctx))
    if (!before) return {}
    return { before: { snapshot: before } }
  },
  async execute(rawInput, ctx) {
    const parsed = statusChangeInputSchema.parse(rawInput)
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = await resolveCommandActorScope(ctx)

    const task = await findOneWithDecryption<StaffTimeTask>(
      em,
      StaffTimeTask,
      applyScopeToWhere<StaffTimeTask>({ id: parsed.id, deletedAt: null }, scope),
      undefined,
      scope,
    )
    if (!task) throw notFoundError(translate)
    ensureTenantScope(ctx, task.tenantId)
    ensureOrganizationScope(ctx, task.organizationId)
    await assertTaskProjectWriteAccess(
      ctx,
      task.timeProjectId,
      { tenantId: task.tenantId, organizationId: task.organizationId },
      () => notFoundError(translate),
    )

    // Two people dragging the same card is the realistic conflict on this board,
    // so a stale version loses here and the client rolls the card back to the
    // column it came from.
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: STAFF_TIME_TASK_RESOURCE_KIND,
      resourceId: task.id,
      current: task.updatedAt,
      request: ctx.request,
    })

    const previousTaskStatusId = task.taskStatusId
    let targetStatus: StaffTimeTaskStatus | null = null
    let targetPosition = task.position

    await withAtomicFlush(
      em,
      [
        async () => {
          // Refuses a column belonging to another project: `resolveTaskStatus`
          // looks the status up inside this task's project, so a foreign id is a
          // 422 rather than a silent cross-board move.
          targetStatus = await resolveTaskStatus(em, task.timeProjectId, parsed.taskStatusId, scope, translate)
          targetPosition =
            parsed.position ?? (await nextTaskPosition(em, task.timeProjectId, targetStatus.id, scope))
        },
        () => {
          if (!targetStatus) throw notFoundError(translate)
          const now = new Date()
          task.position = targetPosition
          applyStatusToTask(task, targetStatus, now)
          task.updatedAt = now
        },
      ],
      { transaction: true, label: staffTimeTaskCommandIds.statusChange },
    )

    await emitCrudSideEffects({
      dataEngine: ctx.container.resolve('dataEngine'),
      action: 'updated',
      entity: task,
      identifiers: { id: task.id, organizationId: task.organizationId, tenantId: task.tenantId },
      events: taskCrudEvents,
      indexer: taskCrudIndexer,
    })

    const result: StaffTimeTaskStatusChangeResult = {
      taskId: task.id,
      timeProjectId: task.timeProjectId,
      previousTaskStatusId,
      taskStatusId: task.taskStatusId,
      position: task.position,
      closedAt: task.closedAt ? task.closedAt.toISOString() : null,
      updatedAt: task.updatedAt ? task.updatedAt.toISOString() : null,
    }

    // `clientBroadcast: true` (events.ts) puts this on the DOM Event Bridge, so the
    // payload carries everything a second board needs to move the card itself —
    // origin column, destination column and the new slot — without a refetch. The
    // scope fields are what the SSE stream filters its audience on. A failed
    // broadcast must never fail a committed drag.
    void emitStaffEvent('staff.timesheets.time_task.status_changed', {
      id: task.id,
      tenantId: task.tenantId,
      organizationId: task.organizationId,
      ...result,
    }, { persistent: true, ...organizationEventScope(task) }).catch((err) => {
      logger.error('staff.timesheets emit time_task.status_changed failed', { err })
      getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.task_status_event_failed' })
    })

    return result
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = (snapshots.before as { snapshot?: TaskSnapshot } | undefined)?.snapshot
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadTaskSnapshot(em, before.id, staffSnapshotScopeFromSnapshot(before))
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.timesheets.tasks.statusChange', 'Move task'),
      resourceKind: 'staff.timesheets.task',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      // Flushes the cached tasks list the board refetches right after the move,
      // and again after an undo — the audit resourceKind above names a different
      // tag. See TASK_LIST_CACHE_RESOURCE.
      context: { cacheAliases: [TASK_LIST_CACHE_RESOURCE] },
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(
        before as unknown as Record<string, unknown>,
        after as unknown as Record<string, unknown>,
        [...STATUS_CHANGE_DIFFED_FIELDS],
      ),
      payload: {
        undo: { before, after } satisfies TaskUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TaskUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const task = await findOneWithDecryption<StaffTimeTask>(
      em,
      StaffTimeTask,
      scopedStaffSnapshotWhere(before.id, staffSnapshotScopeFromSnapshot(before)),
      undefined,
      staffSnapshotScopeFromSnapshot(before) ?? undefined,
    )
    if (!task) return

    const { translate } = await resolveTranslations()
    await assertTaskUndoAccess(ctx, task, translate)
    const previousTaskStatusId = task.taskStatusId
    task.taskStatusId = before.taskStatusId
    task.position = before.position
    task.closedAt = before.closedAt ? new Date(before.closedAt) : null
    task.updatedAt = new Date()
    await em.flush()

    await emitCrudUndoSideEffects({
      dataEngine: ctx.container.resolve('dataEngine'),
      action: 'updated',
      entity: task,
      identifiers: { id: task.id, organizationId: task.organizationId, tenantId: task.tenantId },
      events: taskCrudEvents,
      indexer: taskCrudIndexer,
    })

    void emitStaffEvent('staff.timesheets.time_task.status_changed', {
      id: task.id,
      tenantId: task.tenantId,
      organizationId: task.organizationId,
      taskId: task.id,
      timeProjectId: task.timeProjectId,
      previousTaskStatusId,
      taskStatusId: task.taskStatusId,
      position: task.position,
      closedAt: task.closedAt ? task.closedAt.toISOString() : null,
      updatedAt: task.updatedAt ? task.updatedAt.toISOString() : null,
    }, { persistent: true, ...organizationEventScope(task) }).catch((err) => {
      logger.error('staff.timesheets emit time_task.status_changed failed', { err })
      getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.task_status_event_failed' })
    })
  },
}

registerCommand(createTaskCommand)
registerCommand(updateTaskCommand)
registerCommand(deleteTaskCommand)
registerCommand(statusChangeTaskCommand)
