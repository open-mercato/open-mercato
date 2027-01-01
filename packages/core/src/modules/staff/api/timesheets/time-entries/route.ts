/**
 * Time entries — the timesheet grid of screen 10 and the full entry form of
 * screen 8, served from one collection.
 *
 * Three things this route owns beyond plain CRUD:
 *
 *  1. **Project access is intersected into every query.** A caller without
 *     `staff.timesheets.projects.manage` sees entries on the projects they are an
 *     active member of, plus their own project-less entries — nobody else's. The
 *     resolution is memoised per request and fails closed, mirroring the projects
 *     and tasks routes.
 *  2. **`description` is returned beside `notes`.** The column is `notes`; every
 *     consulting-suite screen calls it `description`. UPGRADE_NOTES.md promises
 *     both keys on read for at least one minor release, so both are emitted here
 *     and both are accepted on write (the command folds them, `description` wins).
 *  3. **Money is added, not hidden.** `cost`, `currencyCode` and the stored rate
 *     override only exist in the payload for a caller holding
 *     `staff.timesheets.rates.view`; everyone else gets a response with no money
 *     keys at all, the same shape the project portfolio enricher uses. The base
 *     projection selects no money column — see `timeEntryListFields` for why that
 *     is the gate rather than an optimisation.
 *
 * `cost` is computed from `rounded_minutes` — never from `duration_minutes` — via
 * `entryAmount`, so a non-billable entry reads `null` rather than `0`: zero is a
 * price, and out-of-scope work does not have one (D-7).
 */

import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveCrudRecordId, parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isIdsParamProvided, mergeIdFilter, parseIdsParam } from '@open-mercato/shared/lib/crud/ids'
import { consumeAdvancedFilterState, hasDisallowedAdvancedFilterField, mergeAdvancedFilterTree } from '@open-mercato/shared/lib/crud/advanced-filter-integration'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { sanitizeSearchTerm } from '../../helpers'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { StaffTimeEntry, StaffTimeEntryTag, StaffTimeProject } from '../../../data/entities'
import { staffTimeEntryCreateSchema, staffTimeEntryUpdateSchema } from '../../../data/validators'
import { withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { buildTimeEntryListFilters, isParseableDateFilter } from '../../../lib/timesheets/timeEntryListFilters'
import { staffTimeEntryCommandIds, staffTimeEntryCrudEvents } from '../../../lib/crud'
import { resolveFeatureAccess } from '../../../lib/time-tracking/featureAccess'
import { MANAGE_PROJECTS_FEATURE, resolveProjectAccess, type ProjectAccess } from '../../../lib/time-tracking/access'
import { resolveAuthorizedCrudCtxScope } from '../../../lib/timesheetsAuthorizedOrgScope'
import { readTimeTrackingSettings } from '../../../lib/time-tracking/settings'
import { decorateTimeEntryRows } from '../../../lib/timesheets/timeEntryDecoration'
import { parseWithLocalizedIssues } from '../../../lib/validationIssues'
import { computeTimeEntryTotals } from '../../../lib/timesheets/timeEntryTotals'
import { DEFAULT_STAFF_AMOUNT_DECIMAL_PLACES } from '../../../lib/time-tracking/cost'
import { resolveCurrencyDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import { createStaffCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from '../../openapi'

const logger = createLogger('staff').child({ component: 'api/timesheets/time-entries' })

const F = {
  id: 'id',
  tenant_id: 'tenant_id',
  organization_id: 'organization_id',
  staff_member_id: 'staff_member_id',
  date: 'date',
  duration_minutes: 'duration_minutes',
  rounded_minutes: 'rounded_minutes',
  started_at: 'started_at',
  ended_at: 'ended_at',
  notes: 'notes',
  time_project_id: 'time_project_id',
  task_id: 'task_id',
  customer_id: 'customer_id',
  deal_id: 'deal_id',
  order_id: 'order_id',
  is_billable: 'is_billable',
  rate_override_amount: 'rate_override_amount',
  rate_currency_code: 'rate_currency_code',
  locked_report_id: 'locked_report_id',
  locked_at: 'locked_at',
  source: 'source',
  created_at: 'created_at',
  updated_at: 'updated_at',
  deleted_at: 'deleted_at',
} as const

export const RATES_FEATURE = 'staff.timesheets.rates.view'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['staff.timesheets.view'] },
  POST: { requireAuth: true, requireFeatures: ['staff.timesheets.manage_own'] },
  PUT: { requireAuth: true, requireFeatures: ['staff.timesheets.manage_own'] },
  DELETE: { requireAuth: true, requireFeatures: ['staff.timesheets.manage_own'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()

const dateFilterSchema = z
  .string()
  .refine(isParseableDateFilter, { message: 'Invalid date' })
  .optional()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    /** One staff member id, or a comma-separated list of them. */
    staffMemberId: z
      .string()
      .refine((value) => value.split(',').every((part) => z.string().uuid().safeParse(part.trim()).success), {
        message: 'Invalid uuid',
      })
      .optional(),
    from: dateFilterSchema,
    to: dateFilterSchema,
    projectId: z.string().uuid().optional(),
    /**
     * One task id, or a comma-separated list of them. The list form is what the
     * task drawer needs: a parent and its subtasks are one question ("what has
     * been logged against this task?"), so answering it must not cost one request
     * per child.
     */
    taskId: z.string().optional(),
    ids: z.string().optional(),
    running: z.string().optional(),
    /** `true` / `false` — omitted means "either". */
    billable: z.string().optional(),
    /** `true` = frozen into a closed report, `false` = still editable. */
    locked: z.string().optional(),
    /** Free text over the entry note. */
    q: z.string().optional(),
    /** Customer id — narrows to that customer's projects. */
    customerId: z.string().uuid().optional(),
    /** One tag id, or a comma-separated list; an entry matching any of them. */
    tagIds: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
    /**
     * `true` adds a `totals` object computed over the WHOLE filtered set (not the
     * page). Opt-in so callers that only need rows pay for no aggregate query.
     */
    includeTotals: z.string().optional(),
  })
  .passthrough()

type EntryListQuery = z.infer<typeof listSchema>

/**
 * Three-state flag: `true`, `false`, or "the caller did not ask". A missing
 * filter must widen to everything rather than collapse to `false`, which is what
 * a plain boolean parse would do.
 */
function parseBooleanFlagOrNull(value: unknown): boolean | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (normalized.length === 0) return null
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return null
}

/** Non-UUID sentinel used as the "match nothing" filter, mirroring the tasks route. */
const IMPOSSIBLE_ID = '00000000-0000-0000-0000-000000000000'

const DENIED_ACCESS: ProjectAccess = { canManageAll: false, projectIds: [], staffMemberId: null }

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/**
 * Splits `?taskId=a,b,c` into ids the database can be asked about.
 *
 * A token that is not a UUID is dropped rather than passed through: the column is
 * `uuid`, so a malformed id would fail the whole query instead of matching
 * nothing. `null` means the caller asked no task question at all; an empty array
 * means they asked one no row can answer.
 */
function splitTaskIdList(value: unknown): string[] | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => UUID_PATTERN.test(entry))
}

type ContainerLike = { resolve: (name: string) => unknown }

/** One access decision per request, shared by every filter that needs it. */
const accessByRequest = new WeakMap<Request, Promise<ProjectAccess>>()

async function resolveAssignmentGraceDays(container: ContainerLike, tenantId: string): Promise<number | null> {
  try {
    const configService = container.resolve('moduleConfigService') as ModuleConfigService
    const settings = await readTimeTrackingSettings(configService, { tenantId })
    return settings.access.assignmentGraceDays
  } catch {
    // Fail safe to the documented default rather than widening the window.
    return null
  }
}

async function loadProjectAccess(
  container: ContainerLike,
  userId: string | null,
  tenantId: string | null,
  organizationId: string | null,
): Promise<ProjectAccess> {
  if (!tenantId || !organizationId) return { ...DENIED_ACCESS }
  const scope = { tenantId, organizationId }
  try {
    // One lookup, one authority, and a failure that says so. The previous
    // `catch → []` could not tell "denied" from "could not ask", so an RBAC
    // hiccup silently demoted a manager to their own memberships.
    const access = await resolveFeatureAccess(container, userId, [MANAGE_PROJECTS_FEATURE], scope)
    const em = container.resolve('em') as EntityManager
    return await resolveProjectAccess({
      em: em.fork(),
      userId,
      tenantId,
      organizationId,
      canManageAll: access.allowed,
      userFeatures: access.grantedFeatures,
      assignmentGraceDays: await resolveAssignmentGraceDays(container, tenantId),
    })
  } catch (err) {
    logger.error('staff.timesheets.time-entries access resolution failed', { err })
    return { ...DENIED_ACCESS }
  }
}

function resolveCtxScope(ctx: CrudCtx): { tenantId: string | null; organizationId: string | null } {
  const { tenantId, organizationId, isEmpty } = resolveAuthorizedCrudCtxScope(ctx)
  if (isEmpty) return { tenantId: null, organizationId: null }
  return { tenantId, organizationId }
}

export async function resolveListProjectAccess(ctx: CrudCtx): Promise<ProjectAccess> {
  const { tenantId, organizationId } = resolveCtxScope(ctx)
  const load = () => loadProjectAccess(ctx.container, ctx.auth?.sub ?? null, tenantId, organizationId)
  const request = ctx.request
  if (!request) return load()
  const cached = accessByRequest.get(request)
  if (cached) return cached
  const pending = load()
  accessByRequest.set(request, pending)
  return pending
}

/**
 * The factory merges any `filter[...]` keys still on the query after
 * `buildFilters`, and it reads a legacy (v1) URL with its own precedence, so the
 * filter is parsed here and written back in the v2 shape. The factory then
 * compiles the very same tree and `mergeAdvancedFilterTree` recognises it as
 * already merged. The keys stay on the query so the access log still records
 * that an advanced filter was used, and `attachTimeEntryTotals` reads the same
 * tree when it rebuilds the filters from that query object.
 */
function takeAdvancedFilter(query: Record<string, unknown>): AdvancedFilterTree | null {
  const tree = consumeAdvancedFilterState(query)
  if (tree) Object.assign(query, serializeTree(tree))
  return tree
}

/**
 * Every entry query narrows to what the caller may actually see: entries on the
 * projects they belong to, plus their OWN entries that name no project. A
 * project-less entry has no membership to check, so the only person it can belong
 * to is the member who logged it.
 *
 * Exported so the intersection is testable without standing up the CRUD factory.
 */
const protectedTimeEntryFields = new Set(['rateoverrideamount', 'ratecurrencycode', 'currencycode', 'cost'])

function canFilterOnTimeEntryField(field: string): boolean {
  const leaf = field.trim().split('.').at(-1) ?? ''
  const column = leaf.replace(/^l10n:[^:]+:/i, '').replace(/^cf[:_]/i, '').replaceAll('_', '').toLowerCase()
  return !protectedTimeEntryFields.has(column)
}

async function assertTimeEntryRateQuery(query: EntryListQuery, ctx: CrudCtx): Promise<void> {
  const sortField = query.sortField ?? query.sort
  const requestsRateField = (typeof sortField === 'string' && !canFilterOnTimeEntryField(sortField))
    || hasDisallowedAdvancedFilterField(query, canFilterOnTimeEntryField)
  if (requestsRateField && !await callerHasRatesView(ctx)) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(403, { error: translate('staff.errors.forbidden', 'Forbidden') })
  }
}

export async function buildScopedTimeEntryListFilters(
  query: EntryListQuery,
  ctx: CrudCtx,
): Promise<Record<string, unknown>> {
  await assertTimeEntryRateQuery(query, ctx)
  const filters = buildTimeEntryListFilters(query)
  const authorizedScope = resolveAuthorizedCrudCtxScope(ctx)
  if (authorizedScope.isEmpty) {
    filters[F.id] = { $in: [IMPOSSIBLE_ID] }
    return filters
  }

  // The task narrowing is applied before the access branches and never instead of
  // them: asking for a task the caller may not see must return nothing, not the
  // task's entries.
  const taskIds = splitTaskIdList(query.taskId)
  if (taskIds !== null) {
    filters[F.task_id] = { $in: taskIds.length > 0 ? taskIds : [IMPOSSIBLE_ID] }
  }

  // --- Optional narrowing the grid's filter overlay drives ---------------

  const billable = parseBooleanFlagOrNull(query.billable)
  if (billable !== null) filters[F.is_billable] = { $eq: billable }

  const locked = parseBooleanFlagOrNull(query.locked)
  if (locked !== null) {
    // "Locked" is the presence of the report that froze the entry, so it is asked
    // as a nullness question rather than a boolean column that does not exist.
    filters[F.locked_report_id] = locked ? { $ne: null } : { $eq: null }
  }

  const term = sanitizeSearchTerm(query.q)
  if (term) filters[F.notes] = { $ilike: `%${escapeLikePattern(term)}%` }

  // A customer is a property of the project, not of the entry — `customer_id` on
  // the entry is a denormalised convenience that older rows may not carry — so
  // the question is answered by resolving the customer's projects first.
  if (typeof query.customerId === 'string' && query.customerId.trim().length > 0) {
    const { tenantId, organizationId } = resolveCtxScope(ctx)
    if (!tenantId || !organizationId) {
      filters[F.time_project_id] = { $in: [IMPOSSIBLE_ID] }
    } else {
      const em = ctx.container.resolve('em') as EntityManager
      const projects = await em.fork().find(
        StaffTimeProject,
        { customerId: query.customerId.trim(), tenantId, organizationId, deletedAt: null },
        { fields: ['id'] },
      )
      const ids = projects.map((project) => project.id)
      filters[F.time_project_id] = { $in: ids.length > 0 ? ids : [IMPOSSIBLE_ID] }
    }
  }

  const tagIds = splitTaskIdList(query.tagIds)
  if (tagIds !== null) {
    const { tenantId, organizationId } = resolveCtxScope(ctx)
    if (!tenantId || !organizationId || tagIds.length === 0) {
      filters[F.id] = { $in: [IMPOSSIBLE_ID] }
    } else {
      const em = ctx.container.resolve('em') as EntityManager
      const assignments = await em.fork().find(
        StaffTimeEntryTag,
        { tagId: { $in: tagIds }, tenantId, organizationId },
        { fields: ['timeEntryId'] },
      )
      const entryIds = Array.from(new Set(assignments.map((row) => row.timeEntryId)))
      filters[F.id] = { $in: entryIds.length > 0 ? entryIds : [IMPOSSIBLE_ID] }
    }
  }

  const advancedFilter = takeAdvancedFilter(query as Record<string, unknown>)
  const access = await resolveListProjectAccess(ctx)
  if (access.canManageAll) return mergeAdvancedFilterTree(filters, advancedFilter)

  const branches: Record<string, unknown>[] = []
  if (access.projectIds.length > 0) {
    branches.push({ [F.time_project_id]: { $in: access.projectIds } })
  }
  const ownMemberIds = access.staffMemberIds ?? (access.staffMemberId ? [access.staffMemberId] : [])
  if (ownMemberIds.length > 0) {
    branches.push({
      [F.time_project_id]: { $eq: null },
      [F.staff_member_id]: ownMemberIds.length === 1 ? ownMemberIds[0] : { $in: ownMemberIds },
    })
  }
  if (branches.length === 0) {
    // A caller with no membership and no staff record gets no row at all — not a
    // redacted one — so an entry's note and its project never leave the server.
    filters[F.id] = { $in: [IMPOSSIBLE_ID] }
    return mergeAdvancedFilterTree(filters, advancedFilter)
  }
  filters.$or = branches
  return mergeAdvancedFilterTree(filters, advancedFilter)
}

/**
 * The base projection, and the reason `rate_override_amount` / `rate_currency_code`
 * are NOT in it.
 *
 * The money gate is `staff.timesheets.rates.view`, and it is applied by the
 * `staff.timesheets-time-entries` response enricher, which is declared
 * `critical: false`. A non-critical enricher that throws or exceeds its timeout
 * leaves the items exactly as the route produced them (`enricher-runner.ts`), so
 * anything the projection selects survives an enricher failure. Selecting the two
 * money columns here and removing them there would therefore fail OPEN under DB
 * contention. They are read back inside the enricher instead, for entitled callers
 * only — see `lib/timesheets/timeEntryDecoration.ts`.
 */
export const timeEntryListFields = [
  F.id,
  F.organization_id,
  F.tenant_id,
  F.staff_member_id,
  F.date,
  F.duration_minutes,
  F.rounded_minutes,
  F.started_at,
  F.ended_at,
  F.notes,
  F.time_project_id,
  F.task_id,
  F.customer_id,
  F.deal_id,
  F.order_id,
  F.is_billable,
  F.locked_report_id,
  F.locked_at,
  F.source,
  F.created_at,
  F.updated_at,
] as const

export type { TimeEntryTagSummary } from '../../../lib/timesheets/timeEntryDecoration'

async function callerHasRatesView(ctx: CrudCtx): Promise<boolean> {
  const { tenantId, organizationId } = resolveCtxScope(ctx)
  if (!tenantId || !organizationId) return false
  const access = await resolveFeatureAccess(ctx.container, ctx.auth?.sub ?? null, [RATES_FEATURE], {
    tenantId,
    organizationId,
  })
  return access.allowed
}

/**
 * @deprecated The decoration is now the declared `staff.timesheets-time-entries`
 * response enricher (`data/enrichers.ts`), so third-party enrichers for
 * `staff:staff_time_entry` compose with it instead of running blind behind a
 * route-private hook. Kept as a thin, in-place wrapper because it is an exported
 * symbol of this route module; new callers should register an enricher.
 */
export async function decorateTimeEntryList(payload: unknown, ctx: CrudCtx): Promise<void> {
  const items = (payload as { items?: unknown })?.items
  if (!Array.isArray(items) || items.length === 0) return
  const { tenantId, organizationId } = resolveCtxScope(ctx)
  await decorateTimeEntryRows(items as Record<string, unknown>[], {
    em: ctx.container.resolve('em') as EntityManager,
    tenantId,
    organizationId,
    canSeeRates: await callerHasRatesView(ctx),
    container: ctx.container,
    onError: (err) => logger.error('staff.timesheets.time-entries response decoration failed', { err }),
  })
}

const TIME_ENTRY_MONEY_FIELDS = ['rateOverrideAmount'] as const

/**
 * Attaches exact decimal strings for money fields and forwards a standalone
 * `rateOverrideAmountExact` key when supplied in the raw body so the command's
 * rate-override ACL check can refuse it even if `rateOverrideAmount` was omitted.
 */
export function mapTimeEntryWriteInput<T extends object>(parsed: T, raw: unknown) {
  const mapped = withExactAmounts(parsed, raw, TIME_ENTRY_MONEY_FIELDS)
  if (
    raw &&
    typeof raw === 'object' &&
    (raw as Record<string, unknown>).rateOverrideAmountExact !== undefined &&
    (mapped as Record<string, unknown>).rateOverrideAmountExact === undefined
  ) {
    return {
      ...mapped,
      rateOverrideAmountExact: (raw as Record<string, unknown>).rateOverrideAmountExact,
    }
  }
  return mapped
}

function resolveListOrganizationIds(ctx: CrudCtx): string[] {
  const { organizationIds, isEmpty } = resolveAuthorizedCrudCtxScope(ctx)
  if (isEmpty || !Array.isArray(organizationIds)) return []
  return organizationIds
}

/**
 * Adds `totals` for the whole filtered set when the caller asked for them with
 * `?includeTotals=true`. Reuses the list's scoped filters and follows the CRUD
 * factory's precedence for `ids`: a rewritten value takes priority, and an
 * omitted value falls back to the original request. The list excludes deleted
 * entries by default, so the aggregate uses the same default. A failure leaves
 * the list intact and omits `totals`. The aggregate also runs on list-cache hits.
 */
export async function attachTimeEntryTotals(
  payload: unknown,
  ctx: CrudCtx & { query: EntryListQuery },
): Promise<void> {
  if (parseBooleanToken(ctx.query?.includeTotals ?? null) !== true) return
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { items?: unknown }).items)) return
  delete (payload as Record<string, unknown>).totals
  const authorizedScope = resolveAuthorizedCrudCtxScope(ctx)
  const { tenantId, organizationId, isEmpty } = authorizedScope
  if (isEmpty || !tenantId) return
  try {
    const ids = ctx.query.ids ?? (ctx.request ? new URL(ctx.request.url).searchParams.getAll('ids') : undefined)
    const scopedFilters = await buildScopedTimeEntryListFilters(ctx.query, ctx)
    const filters = mergeIdFilter(scopedFilters, parseIdsParam(ids), {
      idsParamProvided: isIdsParamProvided(ids),
    }) as Record<string, unknown>
    const rates = organizationId
      ? await resolveFeatureAccess(ctx.container, ctx.auth?.sub ?? null, [RATES_FEATURE], {
          tenantId,
          organizationId,
        })
      : { allowed: false }
    const em = ctx.container.resolve('em') as EntityManager
    ;(payload as Record<string, unknown>).totals = await computeTimeEntryTotals(em.getKysely(), filters, {
      tenantId,
      organizationIds: resolveListOrganizationIds(ctx),
      canSeeRates: rates.allowed,
      resolveDecimalPlaces: async (code) =>
        (await resolveCurrencyDecimalPlaces(ctx.container, { code, tenantId, organizationId })) ??
        DEFAULT_STAFF_AMOUNT_DECIMAL_PLACES,
    })
  } catch (err) {
    logger.error('staff.timesheets.time-entries totals failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.time_entry_totals_failed' })
  }
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: StaffTimeEntry,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  events: staffTimeEntryCrudEvents,
  enrichers: { entityId: 'staff:staff_time_entry' },
  indexer: { entityType: 'staff:staff_time_entry' },
  list: {
    schema: listSchema,
    entityId: 'staff:staff_time_entry',
    fields: [...timeEntryListFields],
    advancedFilterFields: [F.rate_override_amount, F.rate_currency_code],
    sortFieldMap: {
      date: F.date,
      createdAt: F.created_at,
      updatedAt: F.updated_at,
      durationMinutes: F.duration_minutes,
      roundedMinutes: F.rounded_minutes,
    },
    buildFilters: buildScopedTimeEntryListFilters,
    cacheScope: async (_query, ctx) => (await resolveListProjectAccess(ctx)).canManageAll
      ? (await callerHasRatesView(ctx) ? 'time-entry-rates:visible' : 'time-entry-rates:hidden')
      : null,
  },
  hooks: {
    beforeList: assertTimeEntryRateQuery,
    afterList: attachTimeEntryTotals,
  },
  actions: {
    create: {
      commandId: staffTimeEntryCommandIds.create,
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return mapTimeEntryWriteInput(
          parseWithLocalizedIssues(() => parseScopedCommandInput(staffTimeEntryCreateSchema, raw ?? {}, ctx, translate), translate),
          raw,
        )
      },
      response: ({ result }) => ({ id: result?.timeEntryId ?? null }),
      status: 201,
    },
    update: {
      commandId: staffTimeEntryCommandIds.update,
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return mapTimeEntryWriteInput(
          parseWithLocalizedIssues(() => parseScopedCommandInput(staffTimeEntryUpdateSchema, raw ?? {}, ctx, translate), translate),
          raw,
        )
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: staffTimeEntryCommandIds.delete,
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

const timeEntryTagSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  label: z.string(),
  color: z.string().nullable(),
})

const timeEntryListItemSchema = z.object({
  id: z.string().uuid().nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  tenant_id: z.string().uuid().nullable().optional(),
  staff_member_id: z.string().uuid().nullable().optional(),
  date: z.string().nullable().optional(),
  duration_minutes: z.number().nullable().optional(),
  rounded_minutes: z.number().nullable().optional(),
  started_at: z.string().nullable().optional(),
  ended_at: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  time_project_id: z.string().uuid().nullable().optional(),
  task_id: z.string().uuid().nullable().optional(),
  customer_id: z.string().uuid().nullable().optional(),
  deal_id: z.string().uuid().nullable().optional(),
  order_id: z.string().uuid().nullable().optional(),
  is_billable: z.boolean().nullable().optional(),
  /** Present only for a caller holding `staff.timesheets.rates.view`. */
  rate_override_amount: z.union([z.string(), z.number()]).nullable().optional(),
  /** Present only for a caller holding `staff.timesheets.rates.view`. */
  rate_currency_code: z.string().nullable().optional(),
  locked_report_id: z.string().uuid().nullable().optional(),
  locked_at: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  /** Alias of `notes`; both keys are returned (see UPGRADE_NOTES.md). */
  description: z.string().nullable().optional(),
  /** Raw minutes rounded by the tenant's rule at write time; the only input to cost (D-7). */
  roundedMinutes: z.number().nullable().optional(),
  isLocked: z.boolean().optional(),
  lockedReportId: z.string().uuid().nullable().optional(),
  staffMemberName: z.string().nullable().optional(),
  tags: z.array(timeEntryTagSchema).optional(),
  /** Present only for a caller holding `staff.timesheets.rates.view`; `null` when non-billable. */
  cost: z.number().nullable().optional(),
  /** Exact decimal string of `cost` (no float rounding); same presence rule as `cost`. */
  costExact: z.string().nullable().optional(),
  /** Present only for a caller holding `staff.timesheets.rates.view`. */
  currencyCode: z.string().nullable().optional(),
})

const timeEntryTotalsSchema = z.object({
  entryCount: z.number(),
  /** Sum of `duration_minutes` across the whole filtered set. */
  durationMinutes: z.number(),
  /** Sum of `rounded_minutes` across the whole filtered set. */
  roundedMinutes: z.number(),
  /** Present only for a caller holding `staff.timesheets.rates.view`; one entry per currency, never added together. */
  money: z.array(z.object({ currencyCode: z.string().nullable(), amount: z.number() })).optional(),
})

export const openApi = createStaffCrudOpenApi({
  resourceName: 'TimeEntry',
  pluralName: 'TimeEntries',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(timeEntryListItemSchema).extend({
    /** Present only when the request sends `includeTotals=true`; covers every row matching the filters, not just the page. */
    totals: timeEntryTotalsSchema.optional(),
  }),
  create: {
    schema: staffTimeEntryCreateSchema,
    description:
      'Creates a time entry for a staff member. The note is accepted under either `notes` or `description` (`description` wins when both are sent). `roundedMinutes` is derived from the tenant rounding rule at write time and stored; `isBillable` falls back to the project default then the tenant default; `rateCurrencyCode` snapshots the project currency; setting `rateOverrideAmount` requires `staff.timesheets.rates.view` in the entry organization (403 otherwise). `tagIds` is applied through the tag assignment command.',
  },
  update: {
    schema: staffTimeEntryUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description:
      'Updates a time entry by id. `durationMinutes`, `startedAt` and `endedAt` are reconciled so the stored set never contradicts itself: sending both clocks recomputes the duration from them (a duration sent alongside is advisory), sending one clock with a duration derives the other clock, and sending only a duration shifts `endedAt` while `startedAt` anchors. An `endedAt` earlier than its `startedAt` is stored on the next calendar day (a midnight crossing) and `date` still names the day the work started. Any change to the effective duration recomputes the stored rounded minutes from the tenant rounding rule; changing the project re-snapshots the currency. Setting or clearing `rateOverrideAmount` requires `staff.timesheets.rates.view` in the entry organization (403 otherwise). `tagIds` replaces the entry tag set through the tag assignment commands, which refuse an entry locked in a closed report.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes a time entry by id.',
  },
})
