import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { deleteByIdAction } from '../../lib/crud-delete'
import { Report, ReportSnapshot } from '../../data/entities'
import { resolveReportsRequestAccess, type ReportsAccess } from '../../lib/access'
import { isReportsAdmin } from '../../lib/folder-acl'
import { canRunReport } from '../../lib/report-access'
import { snapshotDatasetId } from '../../lib/snapshots'
import { snapshotCreateSchema, snapshotUpdateSchema } from '../../data/validators'
import { reportsTag, reportsErrorSchema } from '../openapi'

const listQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    reportId: z.string().uuid().optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.schedule'] },
  POST: { requireAuth: true, requireFeatures: ['reports.schedule'] },
  PUT: { requireAuth: true, requireFeatures: ['reports.schedule'] },
  DELETE: { requireAuth: true, requireFeatures: ['reports.schedule'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()
type CrudInput = Record<string, unknown>

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: ReportSnapshot,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: 'reports:snapshot' },
  actions: {
    create: {
      commandId: 'reports.snapshot.create',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: ({ result }) => {
        const snapshotId = String((result as { snapshotId: string }).snapshotId)
        return { id: snapshotId, datasetId: snapshotDatasetId(snapshotId) }
      },
      status: 201,
    },
    update: {
      commandId: 'reports.snapshot.update',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: () => ({ ok: true }),
    },
    delete: deleteByIdAction('reports.snapshot.delete'),
  },
})

const SCAN_LIMIT = 500

/**
 * Admins see every snapshot of the organization; others see snapshots they
 * own whose report they can still run.
 */
async function listVisibleSnapshots(em: EntityManager, where: Record<string, unknown>, access: ReportsAccess): Promise<ReportSnapshot[]> {
  const admin = isReportsAdmin(access.userFeatures)
  const candidates = await em.find(
    ReportSnapshot,
    admin ? where : { ...where, ownerUserId: access.userId },
    { orderBy: { createdAt: 'DESC' }, limit: SCAN_LIMIT },
  )
  if (admin) return candidates
  const reportIds = Array.from(new Set(candidates.map((snapshot) => snapshot.reportId)))
  const reports = reportIds.length
    ? await em.find(Report, { tenantId: access.tenantId, organizationId: access.organizationId, id: { $in: reportIds }, deletedAt: null } as Record<string, unknown>)
    : []
  const viewable = new Set<string>()
  for (const report of reports) if (await canRunReport(em, report, access)) viewable.add(report.id)
  return candidates.filter((snapshot) => viewable.has(snapshot.reportId))
}

export async function GET(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse({
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
    id: url.searchParams.get('id') ?? undefined,
    reportId: url.searchParams.get('reportId') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Invalid query' } }, { status: 400 })
  }
  const where: Record<string, unknown> = { tenantId: access.tenantId, organizationId: access.organizationId, deletedAt: null }
  if (parsed.data.id) where.id = parsed.data.id
  if (parsed.data.reportId) where.reportId = parsed.data.reportId
  const visible = await listVisibleSnapshots(em, where, access)
  const { page, pageSize } = parsed.data
  const slice = visible.slice((page - 1) * pageSize, page * pageSize)
  const reportIds = Array.from(new Set(slice.map((snapshot) => snapshot.reportId)))
  const reports = reportIds.length
    ? await em.find(Report, { tenantId: access.tenantId, organizationId: access.organizationId, id: { $in: reportIds } } as Record<string, unknown>, { fields: ['id', 'name', 'deletedAt'] as never })
    : []
  const reportNames = new Map(reports.map((report) => [report.id, report.deletedAt ? null : report.name]))
  const items = slice.map((snapshot) => ({
    id: snapshot.id,
    datasetId: snapshotDatasetId(snapshot.id),
    reportId: snapshot.reportId,
    reportName: reportNames.get(snapshot.reportId) ?? null,
    ownerUserId: snapshot.ownerUserId,
    name: snapshot.name,
    cadence: snapshot.cadence,
    timezone: snapshot.timezone,
    params: snapshot.paramsJson ?? {},
    retentionDays: snapshot.retentionDays,
    enabled: snapshot.enabled,
    nextRunAt: snapshot.nextRunAt?.toISOString() ?? null,
    lastRunAt: snapshot.lastRunAt?.toISOString() ?? null,
    lastRowCount: snapshot.lastRowCount ?? null,
    lastError: snapshot.lastError ?? null,
    failureCount: snapshot.failureCount,
    createdAt: snapshot.createdAt?.toISOString() ?? null,
    updatedAt: snapshot.updatedAt?.toISOString() ?? null,
  }))
  return NextResponse.json({
    items,
    total: visible.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(visible.length / pageSize)),
  })
}

export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

export const openApi = {
  tag: reportsTag,
  summary: 'Manage reporting snapshots',
  methods: {
    GET: {
      summary: 'List reporting snapshots',
      description: 'Snapshots periodically store an aggregated report\'s result rows; each is exposed as the dataset `datasetId` (`reports.snapshot_<id>`) for trend reports. Non-admins see their own snapshots whose report they can still run.',
      tags: [reportsTag],
      query: listQuerySchema,
      responses: [{ status: 200, description: 'Snapshots (paged)' }],
      errors: [{ status: 401, description: 'Authentication required', schema: reportsErrorSchema }],
    },
    POST: {
      summary: 'Create a reporting snapshot',
      tags: [reportsTag],
      requestBody: { schema: snapshotCreateSchema },
      responses: [{ status: 201, description: 'Snapshot created (`id`, `datasetId`)' }],
      errors: [
        { status: 400, description: 'Report type cannot be snapshotted', schema: reportsErrorSchema },
        { status: 403, description: 'Report not runnable by the caller', schema: reportsErrorSchema },
        { status: 409, description: 'Organization snapshot limit reached', schema: reportsErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update a reporting snapshot',
      description: '`captureNow: true` queues a capture at the next runner tick.',
      tags: [reportsTag],
      requestBody: { schema: snapshotUpdateSchema },
      responses: [{ status: 200, description: 'Snapshot updated' }],
    },
    DELETE: { summary: 'Delete a reporting snapshot', tags: [reportsTag], responses: [{ status: 200, description: 'Snapshot deleted; stored rows are pruned by the retention worker' }] },
  },
}
