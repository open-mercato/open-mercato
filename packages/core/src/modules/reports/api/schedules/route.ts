import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../lib/access'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { deleteByIdAction } from '../../lib/crud-delete'
import { ReportSchedule } from '../../data/entities'
import { isReportsAdmin } from '../../lib/folder-acl'
import { listOwnSchedules } from '../../lib/schedule-owner-list'
import { reportsTag, reportsErrorSchema } from '../openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { scheduleConditionMeasureNames } from '../../lib/alert-measure-labels'
import { loadScheduleLastRuns } from '../../lib/schedule-last-runs'

const listQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    reportId: z.string().uuid().optional(),
    enabledOnly: z.coerce.boolean().optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.schedule'] },
  POST: { requireAuth: true, requireFeatures: ['reports.schedule', 'reports.export'] },
  PUT: { requireAuth: true, requireFeatures: ['reports.schedule', 'reports.export'] },
  DELETE: { requireAuth: true, requireFeatures: ['reports.schedule'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()
type CrudInput = Record<string, unknown>

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: ReportSchedule,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: 'reports:schedule' },
  actions: {
    create: {
      commandId: 'reports.schedule.create',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: ({ result }) => ({ id: String((result as { scheduleId: string }).scheduleId) }),
      status: 201,
    },
    update: {
      commandId: 'reports.schedule.update',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: () => ({ ok: true }),
    },
    delete: deleteByIdAction('reports.schedule.delete'),
  },
})

export async function GET(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { auth, access, container, em } = resolved
  const organizationId = access.organizationId

  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse({
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
    id: url.searchParams.get('id') ?? undefined,
    reportId: url.searchParams.get('reportId') ?? undefined,
    enabledOnly: url.searchParams.get('enabledOnly') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json(
      { items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 },
      { status: 400 },
    )
  }


  const where: Record<string, unknown> = {
    tenantId: access.tenantId,
    organizationId,
    deletedAt: null,
  }
  if (parsed.data.id) where.id = parsed.data.id
  if (parsed.data.reportId) where.reportId = parsed.data.reportId
  if (parsed.data.enabledOnly) where.enabled = true

  const { pageSize, page } = parsed.data
  let all: ReportSchedule[]
  let total: number
  let unavailableReportIds: ReadonlySet<string> = new Set()
  if (isReportsAdmin(access.userFeatures)) {
    all = await em.find(ReportSchedule, where, {
      orderBy: { createdAt: 'DESC' },
      limit: pageSize,
      offset: (page - 1) * pageSize,
    })
    total = await em.count(ReportSchedule, where)
  } else {
    const own = await listOwnSchedules(em, where, access)
    total = own.schedules.length
    all = own.schedules.slice((page - 1) * pageSize, page * pageSize)
    unavailableReportIds = own.unavailableReportIds
  }

  const { translate } = await resolveTranslations()
  // Nothing derived from a report the caller cannot run (its measure names) leaves the server.
  const available = all.filter((s) => !unavailableReportIds.has(s.reportId))
  const measureNames = await scheduleConditionMeasureNames(em, available, access, translate)
  const lastRuns = await loadScheduleLastRuns(em, all.map((s) => s.id), { tenantId: access.tenantId, organizationId })
  const items = all.map((s) => {
    const reportAvailable = !unavailableReportIds.has(s.reportId)
    const lastRun = lastRuns.get(s.id) ?? null
    return {
      id: s.id,
      reportId: s.reportId,
      /** False when the caller (the owner) can no longer run the report: shown as unavailable, never edited. */
      reportAvailable,
      name: s.name,
      cadence: s.cadence,
      timezone: s.timezone,
      recipients: s.recipientsJson ?? [],
      params: s.paramsJson ?? {},
      formats: s.formatsJson ?? ['csv'],
      exportDetails: s.exportDetails === true,
      runAs: s.runAs ?? 'recipient',
      condition: s.conditionJson ?? null,
      /** Display name of the condition's measure (author alias, else "aggregation · field"). */
      conditionMeasureLabel: measureNames.get(s.id) ?? null,
      enabled: s.enabled,
      lastRunAt: s.lastRunAt?.toISOString() ?? null,
      /** Outcome of the latest run: completed, skipped (alert not met), failed, running... */
      lastRunStatus: lastRun?.status ?? null,
      /** Failure code of the latest run (`report_access_denied`, ...); translate with `reports.notifications.schedule_failed.reasons.<code>`. */
      lastErrorCode: lastRun?.errorCode ?? null,
      nextRunAt: s.nextRunAt?.toISOString() ?? null,
      failureCount: s.failureCount,
      createdAt: s.createdAt?.toISOString() ?? null,
      updatedAt: s.updatedAt?.toISOString() ?? null,
    }
  })

  return NextResponse.json({
    items,
    total,
    page: parsed.data.page,
    pageSize: parsed.data.pageSize,
    totalPages: Math.max(1, Math.ceil(total / parsed.data.pageSize)),
  })
}

export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

export const openApi = {
  tag: reportsTag,
  summary: 'Manage report schedules',
  methods: {
    GET: { summary: 'List schedules', description: 'Owner-scoped: callers see all their own schedules; `reportAvailable: false` marks one whose report they can no longer run (no data of that report is returned). reports.admin sees all schedules of the organization. Items with an alert condition carry `conditionMeasureLabel`, the display name of the watched measure. `lastRunStatus` and `lastErrorCode` give the outcome of the latest run.', tags: [reportsTag], query: listQuerySchema, responses: [{ status: 200, description: 'Schedules (paged)' }], errors: [{ status: 401, description: 'Authentication required', schema: reportsErrorSchema }] },
    POST: { summary: 'Create a schedule', tags: [reportsTag], responses: [{ status: 201, description: 'Schedule created' }] },
    PUT: { summary: 'Update a schedule', tags: [reportsTag], responses: [{ status: 200, description: 'Schedule updated' }] },
    DELETE: { summary: 'Delete a schedule', tags: [reportsTag], responses: [{ status: 200, description: 'Schedule deleted' }] },
  },
}
