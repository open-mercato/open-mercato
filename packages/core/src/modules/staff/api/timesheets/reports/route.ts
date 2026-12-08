/**
 * Customer reports — the collection behind screens 13, 14 and 15.
 *
 * Two things beyond plain CRUD:
 *
 *  1. **Project access is intersected into the list.** `reports.view` is a Team
 *     Leader feature and a Team Leader normally also holds
 *     `staff.timesheets.projects.manage`, so the common path is unrestricted.
 *     A caller granted `reports.view` WITHOUT `projects.manage` is nonetheless
 *     narrowed to reports whose entire project selection they can access.
 *  2. **Writes go through the report commands**, which own the single-customer
 *     and single-currency assertions (risk R2) and the `RAP-<year>-<seq>`
 *     allocation. The factory's command path is also the mutation-guard wiring,
 *     so this file deliberately does not call `runRouteMutationGuards` itself.
 */

import { z } from 'zod'
import { sql } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import { consumeAdvancedFilterState, mergeAdvancedFilterTree } from '@open-mercato/shared/lib/crud/advanced-filter-integration'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { staffTimeReportCrudEvents } from '../../../lib/crud'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveCrudRecordId, parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { StaffTimeReport } from '../../../data/entities'
import { staffTimeReportCreateSchema, staffTimeReportUpdateSchema } from '../../../data/validators'
import { staffTimeReportCommandIds } from '../../../commands/timesheets-reports'
import { resolveListProjectAccess } from '../../../lib/time-tracking/listProjectAccess'
import { resolveMoneyVisibility } from '../../../lib/time-tracking/moneyVisibility'
import { hasReportMoneySort, isReportMoneyField, omitReportMoneyFilters } from '../../../lib/timesheets-reports/reportListVisibility'
import { sanitizeSearchTerm } from '../../helpers'
import { createStaffCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from '../../openapi'

const F = {
  id: 'id',
  tenant_id: 'tenant_id',
  organization_id: 'organization_id',
  customer_id: 'customer_id',
  customer_snapshot: 'customer_snapshot',
  reference: 'reference',
  title: 'title',
  period_kind: 'period_kind',
  period_from: 'period_from',
  period_to: 'period_to',
  currency_code: 'currency_code',
  grouping: 'grouping',
  nonbillable_mode: 'nonbillable_mode',
  include_already_reported: 'include_already_reported',
  show_rates: 'show_rates',
  rounding_unit_minutes: 'rounding_unit_minutes',
  rounding_direction: 'rounding_direction',
  status: 'status',
  total_billable_minutes: 'total_billable_minutes',
  total_nonbillable_minutes: 'total_nonbillable_minutes',
  total_amount: 'total_amount',
  closed_at: 'closed_at',
  closed_by_user_id: 'closed_by_user_id',
  created_by_user_id: 'created_by_user_id',
  created_at: 'created_at',
  updated_at: 'updated_at',
} as const

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['staff.timesheets.reports.view'] },
  POST: { requireAuth: true, requireFeatures: ['staff.timesheets.reports.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['staff.timesheets.reports.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['staff.timesheets.reports.manage'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    q: z.string().optional(),
    id: z.string().optional(),
    ids: z.string().optional(),
    customerId: z.string().uuid().optional(),
    status: z.enum(['draft', 'closed']).optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

type ReportListQuery = z.infer<typeof listSchema>

const IMPOSSIBLE_ID = '00000000-0000-0000-0000-000000000000'

const reportMoneyByRequest = new WeakMap<Request, boolean>()

export { resolveListProjectAccess }

function splitIdList(value: unknown): string[] | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  const ids = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  return ids.length > 0 ? ids : []
}

const reportIdSchema = z.string().uuid()

type ReportScopeDatabase = {
  staff_time_report_projects: { report_id: string; time_project_id: string; tenant_id: string; organization_id: string }
  staff_time_reports: { id: string; tenant_id: string; organization_id: string; deleted_at: Date | null }
}

async function reportIdsForProjects(
  ctx: CrudCtx,
  scope: { tenantId: string; organizationId: string },
  projectIds: readonly string[],
  narrowIds: string[] | null,
): Promise<string[]> {
  if (projectIds.length === 0 || narrowIds?.length === 0) return []
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const projectArray = `{${projectIds.join(',')}}`
  let query = em.getKysely<ReportScopeDatabase>().selectFrom('staff_time_report_projects as links')
    .innerJoin('staff_time_reports as report', (join) => join
      .onRef('report.id', '=', 'links.report_id')
      .onRef('report.tenant_id', '=', 'links.tenant_id')
      .onRef('report.organization_id', '=', 'links.organization_id'))
    .select('links.report_id')
    .where('links.tenant_id', '=', scope.tenantId)
    .where('links.organization_id', '=', scope.organizationId)
    .where('report.deleted_at', 'is', null)
  if (narrowIds) {
    const requestedIds = narrowIds.filter((id) => reportIdSchema.safeParse(id).success)
    if (requestedIds.length === 0) return []
    query = query.where(sql<boolean>`links.report_id = ANY(${`{${requestedIds.join(',')}}`}::uuid[])`)
  }
  const rows = await query.groupBy('links.report_id')
    .having(sql<boolean>`bool_and(links.time_project_id = ANY(${projectArray}::uuid[]))`)
    .execute()
  return rows.map(({ report_id }) => report_id)
}

export async function buildReportListFilters(
  query: ReportListQuery,
  ctx: CrudCtx,
): Promise<Record<string, unknown>> {
  const tenantId = ctx.auth?.tenantId
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId
  if (!tenantId || !organizationId || ctx.organizationIds?.length === 0) {
    return { [F.id]: { $in: [IMPOSSIBLE_ID] } }
  }
  const filters: Record<string, unknown> = { [F.tenant_id]: tenantId, [F.organization_id]: organizationId }

  let narrowIds: string[] | null = null
  for (const raw of [query.ids, query.id]) {
    const parsed = splitIdList(raw)
    if (parsed === null) continue
    narrowIds = narrowIds ? narrowIds.filter((id) => parsed.includes(id)) : parsed
  }

  const access = await resolveListProjectAccess(ctx)
  if (!access.canManageAll) {
    narrowIds = await reportIdsForProjects(ctx, { tenantId, organizationId }, access.projectIds, narrowIds)
    if (narrowIds.length === 0) {
      filters[F.id] = { $in: [IMPOSSIBLE_ID] }
      return filters
    }
  }

  if (narrowIds !== null) {
    if (narrowIds.length === 0) {
      filters[F.id] = { $in: [IMPOSSIBLE_ID] }
      return filters
    }
    filters[F.id] = { $in: narrowIds }
  }

  if (typeof query.customerId === 'string' && query.customerId.trim().length > 0) {
    filters[F.customer_id] = query.customerId.trim()
  }
  if (typeof query.status === 'string' && query.status.length > 0) {
    filters[F.status] = query.status
  }

  const term = sanitizeSearchTerm(query.q)
  if (term) {
    filters[F.title] = { $ilike: `%${escapeLikePattern(term)}%` }
  }

  return filters
}

export const reportListFields = [
  F.id,
  F.organization_id,
  F.tenant_id,
  F.customer_id,
  F.customer_snapshot,
  F.reference,
  F.title,
  F.period_kind,
  F.period_from,
  F.period_to,
  F.currency_code,
  F.grouping,
  F.nonbillable_mode,
  F.include_already_reported,
  F.show_rates,
  F.rounding_unit_minutes,
  F.rounding_direction,
  F.status,
  F.total_billable_minutes,
  F.total_nonbillable_minutes,
  F.total_amount,
  F.closed_at,
  F.closed_by_user_id,
  F.created_by_user_id,
  F.created_at,
  F.updated_at,
] as const

const reportListFieldsWithoutMoney = reportListFields.filter((field) => !isReportMoneyField(field))

function canSeeReportListMoney(ctx: CrudCtx): boolean {
  return ctx.request !== undefined && reportMoneyByRequest.get(ctx.request) === true
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: StaffTimeReport,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  events: staffTimeReportCrudEvents,
  enrichers: { entityId: 'staff:staff_time_report' },
  indexer: { entityType: 'staff:staff_time_report' },
  list: {
    schema: listSchema,
    entityId: 'staff:staff_time_report',
    fields: (_query, ctx) => canSeeReportListMoney(ctx) ? [...reportListFields] : reportListFieldsWithoutMoney,
    defaultSort: { field: F.created_at, dir: 'desc' },
    tiebreakSortField: F.id,
    sortFieldMap: {
      createdAt: F.created_at,
      updatedAt: F.updated_at,
      reference: F.reference,
      title: F.title,
      periodFrom: F.period_from,
      periodTo: F.period_to,
      status: F.status,
      totalAmount: F.total_amount,
    },
<<<<<<< HEAD
    async buildFilters(query, ctx) {
      const filters = await buildReportListFilters(query, ctx)
      return mergeAdvancedFilterTree(filters, consumeAdvancedFilterState(query))
    },
    disableListCache: true,
=======
    buildFilters: buildReportListFilters,
    cacheScope: async (_query, ctx) => (await resolveListProjectAccess(ctx)).canManageAll
      ? (canSeeReportListMoney(ctx) ? 'report-money:visible' : 'report-money:hidden')
      : null,
>>>>>>> 0ffa89b374 (fix(security): enforce server-side authorization and execution boundaries (#11886))
  },
  hooks: {
    async beforeList(query, ctx) {
      const { auth, container, request } = ctx
      const tenantId = auth?.tenantId
      const organizationId = ctx.selectedOrganizationId ?? auth?.orgId
      const canSeeMoney = Boolean(auth && tenantId && organizationId &&
        await resolveMoneyVisibility(container, auth.sub, { tenantId, organizationId }))
      if (request) reportMoneyByRequest.set(request, canSeeMoney)
      if (canSeeMoney) return

      const rawQuery = request ? buildQueryParams(new URL(request.url).searchParams) : {}
      if (hasReportMoneySort({ ...rawQuery, ...query })) throw forbidden()
      omitReportMoneyFilters(query)
    },
    afterList(payload: { items: Record<string, unknown>[] }, ctx) {
      if (canSeeReportListMoney(ctx)) return
      for (const row of payload.items) {
        for (const field of Object.keys(row)) {
          if (isReportMoneyField(field)) delete row[field]
        }
      }
    },
  },
  actions: {
    create: {
      commandId: staffTimeReportCommandIds.create,
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return parseScopedCommandInput(staffTimeReportCreateSchema, raw ?? {}, ctx, translate)
      },
      response: ({ result }) => ({ id: result?.reportId ?? null }),
      status: 201,
    },
    update: {
      commandId: staffTimeReportCommandIds.update,
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return parseScopedCommandInput(staffTimeReportUpdateSchema, raw ?? {}, ctx, translate)
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: staffTimeReportCommandIds.delete,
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

export const reportListItemSchema = z.object({
  id: z.string().uuid().nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  tenant_id: z.string().uuid().nullable().optional(),
  customer_id: z.string().uuid().nullable().optional(),
  customer_snapshot: z.record(z.string(), z.unknown()).nullable().optional(),
  reference: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  period_kind: z.string().nullable().optional(),
  period_from: z.string().nullable().optional(),
  period_to: z.string().nullable().optional(),
  currency_code: z.string().nullable().optional(),
  grouping: z.string().nullable().optional(),
  nonbillable_mode: z.string().nullable().optional(),
  include_already_reported: z.boolean().nullable().optional(),
  show_rates: z.boolean().nullable().optional(),
  rounding_unit_minutes: z.number().int().nullable().optional(),
  rounding_direction: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  total_billable_minutes: z.number().int().nullable().optional(),
  total_nonbillable_minutes: z.number().int().nullable().optional(),
  total_amount: z.union([z.string(), z.number()]).nullable().optional(),
  closed_at: z.string().nullable().optional(),
  closed_by_user_id: z.string().uuid().nullable().optional(),
  created_by_user_id: z.string().uuid().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
})

export const openApi = createStaffCrudOpenApi({
  resourceName: 'TimeReport',
  pluralName: 'Time Reports',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(reportListItemSchema),
  create: {
    schema: staffTimeReportCreateSchema,
    description:
      'Creates a draft customer report and allocates its RAP-<year>-<seq> reference. Every selected project must belong to `customerId` and the projects must agree on a currency; a mismatch is refused with 422 report_currency_conflict naming the offenders.',
  },
  update: {
    schema: staffTimeReportUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description:
      'Updates a draft report. A closed report is refused with 409 report_closed — unlock it first. Replacing `timeProjectIds` re-asserts the single-customer and single-currency rules.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description:
      'Soft-deletes a draft report. A closed report is refused with 409 report_closed, because deleting it would strand the entries it froze.',
  },
})
