/**
 * Tasks — the board of screen 6, the drawer of screen 7 and the subtask checklist
 * inside it, all served from one collection (D-2: a subtask is a child task).
 *
 * Two things this route is responsible for beyond plain CRUD:
 *
 *  1. **Project access is intersected into every query.** A caller without
 *     `staff.timesheets.projects.manage` only sees tasks belonging to projects they
 *     are an active member of — including when they ask for one id. A route that
 *     leaves that to the caller leaks another client's task titles, which is exactly
 *     the defect the projects route was fixed for; the resolution is memoised per
 *     request and fails closed, so an access decision that could not be made denies.
 *  2. **`topLevelOnly` is what the board asks for.** Children render inside their
 *     parent's drawer, never as their own card, so the board filters
 *     `parent_task_id IS NULL` rather than post-filtering a page it already paid for.
 *
 * The rollup fields (`ownMinutes`, `loggedMinutes`, `childCount`) are added by the
 * `staff.timesheets-tasks-rollup` response enricher rather than by a query in this
 * file, so the board pays one grouped aggregate per page instead of one per card.
 * `loggedMinutes` is the inclusive rollup (own + children, D-2); `ownMinutes` is this
 * task's entries alone. They are never summed together — see the enricher's note on
 * risk R10.
 */

import { z } from 'zod'
import { resolveTaskListAccess, taskListCacheScope, taskIdListSchema } from '../../../lib/time-tracking/taskListAccess'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { staffTimeTaskCrudEvents } from '../../../lib/crud'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveCrudRecordId, parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { StaffSupportTicket, StaffTimeTask, StaffTimeTaskStatus } from '../../../data/entities'
import { staffTimeTaskCreateSchema, staffTimeTaskUpdateSchema } from '../../../data/validators'
import { staffTimeTaskCommandIds } from '../../../commands/timesheets-tasks'
import { resolveListProjectAccess } from '../../../lib/time-tracking/listProjectAccess'
import { sanitizeSearchTerm, parseBooleanFlag } from '../../helpers'
import { createStaffCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from '../../openapi'

const logger = createLogger('staff').child({ component: 'api/timesheets/tasks' })

const F = {
  id: 'id',
  tenant_id: 'tenant_id',
  organization_id: 'organization_id',
  time_project_id: 'time_project_id',
  parent_task_id: 'parent_task_id',
  task_status_id: 'task_status_id',
  sequence_number: 'sequence_number',
  reference: 'reference',
  title: 'title',
  description: 'description',
  assignee_staff_member_id: 'assignee_staff_member_id',
  position: 'position',
  created_by_user_id: 'created_by_user_id',
  closed_at: 'closed_at',
  source: 'source',
  customer_id: 'customer_id',
  created_at: 'created_at',
  updated_at: 'updated_at',
} as const

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['staff.timesheets.tasks.view'] },
  POST: { requireAuth: true, requireFeatures: ['staff.timesheets.tasks.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['staff.timesheets.tasks.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['staff.timesheets.tasks.manage'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    q: z.string().optional(),
    /** Prefix match on the denormalised `<CODE>-<n>` reference. */
    reference: z.string().optional(),
    id: taskIdListSchema.optional(),
    ids: taskIdListSchema.optional(),
    timeProjectId: z.string().uuid().optional(),
    taskStatusId: z.string().uuid().optional(),
    assigneeStaffMemberId: z.string().uuid().optional(),
    parentTaskId: z.string().uuid().optional(),
    tagIds: taskIdListSchema.optional(),
    topLevelOnly: z.string().optional(),
    unassigned: z.string().optional(),
    source: z.enum(['internal', 'portal']).optional(),
    customerId: z.string().uuid().optional(),
    supportCategory: z.string().optional(),
    supportReference: z.string().optional(),
    portalStatus: z.enum(['received', 'in_progress', 'resolved']).optional(),
    supportUnnotified: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

type TaskListQuery = z.infer<typeof listSchema>

/**
 * Non-UUID sentinel used as the "match nothing" filter, mirroring the projects route
 * so both narrowing paths behave identically.
 */
const IMPOSSIBLE_ID = '00000000-0000-0000-0000-000000000000'

export { resolveListProjectAccess }

/**
 * Upper bound on the task ids the support filters materialize into the `id IN (...)`
 * narrowing. The newest matching tickets win; an older match beyond the cap drops out
 * of the filtered list instead of growing an unbounded parameter list.
 */
export const SUPPORT_FILTER_MAX_TASK_IDS = 1000

/**
 * Requests whose support-filter narrowing hit `SUPPORT_FILTER_MAX_TASK_IDS`. The list's
 * `afterList` hook reports them as `totalIsCapped`, so a truncated support filter is
 * never presented as the complete result.
 */
const supportFilterTruncatedRequests = new WeakSet<Request>()

export function markTaskListTotalCapped(payload: Record<string, unknown>, ctx: { request?: Request }): void {
  if (ctx.request && supportFilterTruncatedRequests.has(ctx.request)) payload.totalIsCapped = true
}

function intersectIds(current: string[] | null, next: string[]): string[] {
  if (current === null) return next
  const allowed = new Set(next)
  return current.filter((id) => allowed.has(id))
}

function splitIdList(value: unknown): string[] | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  const ids = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  return ids.length > 0 ? ids : []
}

/**
 * Task ids carrying **every** requested tag (W9).
 *
 * AND rather than OR, because that is what the board's chips already mean
 * (`matchesBoardTagFilter` requires every selected tag), and a server filter that
 * disagreed with the chips would change the result set on the same selection.
 *
 * Returning `[]` narrows to nothing, which is the correct answer both when no task
 * carries the combination and when the lookup failed: a filter that cannot be
 * applied must not silently widen the page back to every task.
 */
async function resolveTaskIdsForTags(ctx: CrudCtx, tagIds: string[]): Promise<string[]> {
  const tenantId = ctx.auth?.tenantId ?? null
  const { organizationIds } = await resolveTaskListAccess(ctx)
  if (!tenantId || !organizationIds.length) return []
  try {
    type TaskTagDb = {
      staff_time_task_tags: { tenant_id: string; organization_id: string; task_id: string; tag_id: string }
    }
    const em = ctx.container.resolve<EntityManager>('em').fork()
    const ids = [...new Set(tagIds)]
    const grouped = em.getKysely<TaskTagDb>().selectFrom('staff_time_task_tags')
      .select('task_id')
      .where('tenant_id', '=', tenantId)
      .where('organization_id', 'in', organizationIds)
      .where('tag_id', 'in', ids)
      .groupBy('task_id')
      .having(eb => eb.fn.count('tag_id').distinct(), '=', ids.length)
      .orderBy('task_id')
    // Preserve the full ID intersection for subsequent filters and pagination.
    // Only the matching IDs cross the ORM boundary, one bounded page at a time.
    const pageSize = 1000
    const taskIds: string[] = []
    for (;;) {
      const cursor = taskIds.at(-1)
      const page = await (cursor ? grouped.where('task_id', '>', cursor) : grouped).limit(pageSize).execute()
      taskIds.push(...page.map(({ task_id }) => task_id))
      if (page.length < pageSize) return taskIds
    }
  } catch (err) {
    logger.error('staff.timesheets.tasks tag filter resolution failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.task_tag_filter_failed' })
    return []
  }
}

type SupportFilterCriteria = {
  supportCategory?: string
  supportReference?: string
  supportUnnotified?: boolean
}

/**
 * Task ids whose support ticket row matches the requested support criteria. Like the
 * tag lookup, a failed lookup narrows to nothing rather than widening the page.
 */
async function resolveTaskIdsForSupport(ctx: CrudCtx, criteria: SupportFilterCriteria): Promise<string[]> {
  const tenantId = ctx.auth?.tenantId ?? null
  const { organizationIds } = await resolveTaskListAccess(ctx)
  if (!tenantId || !organizationIds.length) return []
  const organizationId = organizationIds.length === 1 ? organizationIds[0] : { $in: organizationIds }
  try {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const where: Record<string, unknown> = { tenantId, organizationId, deletedAt: null }
    if (criteria.supportCategory) where.categoryValue = criteria.supportCategory
    if (criteria.supportReference) where.supportReference = { $ilike: `${escapeLikePattern(criteria.supportReference)}%` }
    if (criteria.supportUnnotified) where.unnotifiedAt = { $ne: null }
    const rows = await findWithDecryption(
      em,
      StaffSupportTicket,
      where,
      { fields: ['taskId'], limit: SUPPORT_FILTER_MAX_TASK_IDS + 1, orderBy: { createdAt: 'desc' } },
      { tenantId, organizationId: organizationIds.length === 1 ? organizationIds[0] : null },
    )
    if (rows.length > SUPPORT_FILTER_MAX_TASK_IDS && ctx.request) supportFilterTruncatedRequests.add(ctx.request)
    return Array.from(new Set(rows.slice(0, SUPPORT_FILTER_MAX_TASK_IDS).map((row) => row.taskId)))
  } catch (err) {
    if (isEncryptionUnavailableError(err)) throw err
    logger.error('staff.timesheets.tasks support filter resolution failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.task_support_filter_failed' })
    return []
  }
}

async function resolveStatusIdsForPortalStatus(
  ctx: CrudCtx,
  portalStatus: 'received' | 'in_progress' | 'resolved',
): Promise<string[]> {
  const tenantId = ctx.auth?.tenantId ?? null
  const { organizationIds } = await resolveTaskListAccess(ctx)
  if (!tenantId || !organizationIds.length) return []
  const organizationId = organizationIds.length === 1 ? organizationIds[0] : { $in: organizationIds }
  try {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const where: Record<string, unknown> = { tenantId, organizationId, deletedAt: null }
    if (portalStatus === 'resolved') where.isDone = true
    else if (portalStatus === 'received') Object.assign(where, { isDone: false, isDefault: true })
    else Object.assign(where, { isDone: false, isDefault: false })
    const rows = await em.find(StaffTimeTaskStatus, where, { fields: ['id'] })
    return rows.map((row) => row.id)
  } catch (err) {
    logger.error('staff.timesheets.tasks portal status filter resolution failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.task_portal_status_filter_failed' })
    return []
  }
}

/**
 * Every task query narrows to the projects the caller may actually see. Exported so
 * the access intersection is testable without standing up the CRUD factory.
 */
export async function buildTaskListFilters(
  query: TaskListQuery,
  ctx: CrudCtx,
): Promise<Record<string, unknown>> {
  const filters: Record<string, unknown> = {}

  let narrowIds: string[] | null = null
  for (const raw of [query.ids, query.id]) {
    const parsed = splitIdList(raw)
    if (parsed === null) continue
    narrowIds = intersectIds(narrowIds, parsed)
  }

  const requestedTagIds = splitIdList(query.tagIds)
  if (requestedTagIds !== null) {
    const tagged = requestedTagIds.length === 0 ? [] : await resolveTaskIdsForTags(ctx, requestedTagIds)
    narrowIds = intersectIds(narrowIds, tagged)
  }

  const supportCategory = typeof query.supportCategory === 'string' ? query.supportCategory.trim() : ''
  const supportReference = sanitizeSearchTerm(query.supportReference) ?? ''
  const supportUnnotified = parseBooleanFlag(query.supportUnnotified)
  if (supportCategory || supportReference || supportUnnotified) {
    const supportTaskIds = await resolveTaskIdsForSupport(ctx, {
      supportCategory: supportCategory || undefined,
      supportReference: supportReference || undefined,
      supportUnnotified,
    })
    narrowIds = intersectIds(narrowIds, supportTaskIds)
  }

  const access = await resolveTaskListAccess(ctx)
  let projectIds: string[] | null = null
  if (!access.canManageAll) {
    projectIds = [...access.projectIds]
    if (typeof query.timeProjectId === 'string' && query.timeProjectId.trim().length > 0) {
      const requested = query.timeProjectId.trim()
      projectIds = projectIds.filter((id) => id === requested)
    }
    if (projectIds.length === 0) {
      // A non-member gets no row at all — not a redacted one — so a task title and
      // its project never leave the server.
      filters[F.time_project_id] = { $in: [IMPOSSIBLE_ID] }
      return filters
    }
    filters[F.time_project_id] = { $in: projectIds }
  } else if (typeof query.timeProjectId === 'string' && query.timeProjectId.trim().length > 0) {
    filters[F.time_project_id] = query.timeProjectId.trim()
  }

  if (narrowIds !== null) {
    if (narrowIds.length === 0) {
      filters[F.id] = { $in: [IMPOSSIBLE_ID] }
      return filters
    }
    filters[F.id] = { $in: narrowIds }
  }

  if (typeof query.taskStatusId === 'string' && query.taskStatusId.trim().length > 0) {
    filters[F.task_status_id] = query.taskStatusId.trim()
  } else if (query.portalStatus) {
    const statusIds = await resolveStatusIdsForPortalStatus(ctx, query.portalStatus)
    filters[F.task_status_id] = { $in: statusIds.length > 0 ? statusIds : [IMPOSSIBLE_ID] }
  }
  if (typeof query.assigneeStaffMemberId === 'string' && query.assigneeStaffMemberId.trim().length > 0) {
    filters[F.assignee_staff_member_id] = query.assigneeStaffMemberId.trim()
  } else if (parseBooleanFlag(query.unassigned)) {
    filters[F.assignee_staff_member_id] = { $eq: null }
  }
  if (query.source) filters[F.source] = query.source
  if (query.customerId) filters[F.customer_id] = query.customerId
  if (typeof query.parentTaskId === 'string' && query.parentTaskId.trim().length > 0) {
    // The drawer's checklist: one parent's children, in position order.
    filters[F.parent_task_id] = query.parentTaskId.trim()
  } else if (parseBooleanFlag(query.topLevelOnly)) {
    // The board: cards only, never a child that already renders inside a drawer.
    filters[F.parent_task_id] = { $eq: null }
  }

  const term = sanitizeSearchTerm(query.q)
  if (term) {
    // A reference is the thing people actually type — "AWR-9" is how a task is
    // named out loud — so searching only the title made the one identifier the
    // UI shows everywhere unusable as a search key.
    //
    // The query engine's filter compiler has no OR across fields (`normalizeFilters`
    // treats a top-level `$or` array as a field name), so the term is routed by
    // shape instead: anything that looks like a code or a code-and-number goes to
    // `reference`, everything else to `title`. A reference is `<CODE>-<n>` with no
    // spaces, which is not a shape task titles take.
    filters[F.title] = { $ilike: `%${escapeLikePattern(term)}%` }
  }

  // Searching by reference is a separate parameter rather than a shape-guess on
  // `q`, because the guess is not decidable: "Booking" is a title word and "AWR"
  // is a code, and both are single alphanumeric tokens. The query engine's filter
  // compiler has no OR across fields — `normalizeFilters` reads a top-level `$or`
  // array as a field name — so a caller that wants both asks for both and merges.
  const referenceTerm = sanitizeSearchTerm(query.reference)
  if (referenceTerm) {
    filters[F.reference] = { $ilike: `${escapeLikePattern(referenceTerm)}%` }
  }

  return filters
}

export const taskListFields = [
  F.id,
  F.organization_id,
  F.tenant_id,
  F.time_project_id,
  F.parent_task_id,
  F.task_status_id,
  F.sequence_number,
  F.reference,
  F.title,
  F.description,
  F.assignee_staff_member_id,
  F.position,
  F.created_by_user_id,
  F.closed_at,
  F.source,
  F.customer_id,
  F.created_at,
  F.updated_at,
] as const

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: StaffTimeTask,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  events: staffTimeTaskCrudEvents,
  indexer: { entityType: 'staff:staff_time_task' },
  list: {
    schema: listSchema,
    entityId: 'staff:staff_time_task',
    fields: [...taskListFields],
    // Cards stack in `position` order inside their column, so that is the board's
    // natural sort rather than created-at.
    defaultSort: { field: F.position, dir: 'asc' },
    tiebreakSortField: F.created_at,
    sortFieldMap: {
      position: F.position,
      title: F.title,
      reference: F.reference,
      sequenceNumber: F.sequence_number,
      createdAt: F.created_at,
      updatedAt: F.updated_at,
      closedAt: F.closed_at,
    },
    buildFilters: buildTaskListFilters,
    cacheScope: (_query, ctx) => taskListCacheScope(ctx),
  },
  enrichers: { entityId: 'staff:staff_time_task' },
  hooks: {
    afterList: (payload, ctx) => markTaskListTotalCapped(payload, ctx),
  },
  actions: {
    create: {
      commandId: staffTimeTaskCommandIds.create,
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return parseScopedCommandInput(staffTimeTaskCreateSchema, raw ?? {}, ctx, translate)
      },
      response: ({ result }) => ({ id: result?.taskId ?? null }),
      status: 201,
    },
    update: {
      commandId: staffTimeTaskCommandIds.update,
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return parseScopedCommandInput(staffTimeTaskUpdateSchema, raw ?? {}, ctx, translate)
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: staffTimeTaskCommandIds.delete,
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const id = resolveCrudRecordId(parsed, ctx, translate)
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const GET = crud.GET
export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

export const taskListItemSchema = z.object({
  id: z.string().uuid().nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  tenant_id: z.string().uuid().nullable().optional(),
  time_project_id: z.string().uuid().nullable().optional(),
  parent_task_id: z.string().uuid().nullable().optional(),
  task_status_id: z.string().uuid().nullable().optional(),
  sequence_number: z.number().int().nullable().optional(),
  reference: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  assignee_staff_member_id: z.string().uuid().nullable().optional(),
  position: z.number().int().nullable().optional(),
  created_by_user_id: z.string().uuid().nullable().optional(),
  closed_at: z.string().nullable().optional(),
  source: z.enum(['internal', 'portal']).nullable().optional(),
  customer_id: z.string().uuid().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  /** This task's own entries, in raw minutes. */
  ownMinutes: z.number().int().optional(),
  /** The inclusive rollup: own entries plus every live child's (D-2). */
  loggedMinutes: z.number().int().optional(),
  /** Live children only — soft-deleted subtasks are not counted. */
  childCount: z.number().int().optional(),
})

export const openApi = createStaffCrudOpenApi({
  resourceName: 'TimeTask',
  pluralName: 'Time Tasks',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(taskListItemSchema),
  create: {
    schema: staffTimeTaskCreateSchema,
    description:
      'Creates a task. Only `title` is required beyond scoping and `timeProjectId`: the task lands on the project default column with the creator assigned unless the request says otherwise. Supplying `parentTaskId` creates a subtask; a parent that is itself a subtask is refused with 400 subtask_depth_exceeded.',
  },
  update: {
    schema: staffTimeTaskUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description:
      'Updates a task. Re-parenting under a subtask, or turning a task that already has subtasks into one, is refused with 400 subtask_depth_exceeded; moving a task to another project is refused with 400 task_project_move_unsupported. Moving into a done column stamps closed_at, moving out clears it.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description:
      'Soft-deletes a task. Deleting a parent soft-deletes its subtasks in the same transaction; time entries keep pointing at the deleted task so closed reports still resolve their labels.',
  },
})
