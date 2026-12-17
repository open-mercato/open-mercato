import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../lib/access'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { deleteByIdAction } from '../../lib/crud-delete'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ReportDashboard } from '../../data/entities'
import { resolveArtifactPermission } from '../../lib/folder-acl'
import { listableFolderIds, loadVisibleFolders } from '../../lib/visible-folders'
import { parseDashboardFilters } from '../../lib/dashboard-filters'
import { reportsTag, reportsErrorSchema } from '../openapi'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'

const listQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    folderId: z.string().uuid().optional(),
    q: z.string().optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
  POST: { requireAuth: true, requireFeatures: ['reports.author'] },
  PUT: { requireAuth: true, requireFeatures: ['reports.author'] },
  DELETE: { requireAuth: true, requireFeatures: ['reports.author'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()
type CrudInput = Record<string, unknown>

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: ReportDashboard,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: 'reports:dashboard' },
  actions: {
    create: {
      commandId: 'reports.dashboard.create',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: ({ result }) => ({ id: String((result as { dashboardId: string }).dashboardId) }),
      status: 201,
    },
    update: {
      commandId: 'reports.dashboard.update',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: () => ({ ok: true }),
    },
    delete: deleteByIdAction('reports.dashboard.delete'),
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
    folderId: url.searchParams.get('folderId') ?? undefined,
    q: url.searchParams.get('q') ?? undefined,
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
  if (parsed.data.q) where.name = { $ilike: buildIlikeTerm(parsed.data.q) }

  const visibleFolders = await loadVisibleFolders(em, access)
  const folderIds = listableFolderIds(visibleFolders, parsed.data.folderId)
  const pageSize = parsed.data.pageSize
  const empty = { items: [], total: 0, page: parsed.data.page, pageSize, totalPages: 1 }
  if (!folderIds.length) return NextResponse.json(empty)
  where.folderId = { $in: folderIds }
  const [all, total] = await em.findAndCount(ReportDashboard, where as Record<string, unknown>, {
    orderBy: { updatedAt: 'DESC', id: 'DESC' } as never,
    limit: pageSize,
    offset: (parsed.data.page - 1) * pageSize,
  })
  const ctx = visibleFolders.ctx

  const visible = all
    .map((d) => {
      const folderRec = visibleFolders.folders.get(d.folderId)
      if (!folderRec) return null
      const perm = resolveArtifactPermission({
        folder: folderRec,
        artifactOwnerUserId: d.ownerUserId,
        ctx,
      })
      if (!perm) return null
      return {
        id: d.id,
        name: d.name,
        description: d.description ?? null,
        folderId: d.folderId,
        ownerUserId: d.ownerUserId,
        visibility: folderRec.kind,
        permission: perm,
        layout: d.layoutJson ?? null,
        parameters: d.parametersJson ?? [],
        filters: parseDashboardFilters(d.filtersJson),
        refreshIntervalMinutes: d.refreshIntervalMinutes ?? null,
        runAsMode: d.runAsMode ?? 'viewer',
        runAsUserId: d.runAsUserId ?? null,
        allowViewAs: d.allowViewAs === true,
        version: d.version,
        lastExecutedAt: d.lastExecutedAt?.toISOString() ?? null,
        createdAt: d.createdAt?.toISOString() ?? null,
        updatedAt: d.updatedAt?.toISOString() ?? null,
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)

  return NextResponse.json({
    items: visible,
    total,
    page: parsed.data.page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  })
}

export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

export const openApi = {
  tag: reportsTag,
  summary: 'Manage dashboards',
  methods: {
    GET: {
      summary: 'List visible dashboards',
      tags: [reportsTag],
      query: listQuerySchema,
      responses: [{ status: 200, description: 'Dashboards visible to the caller (folder ACL applied), with layout (tile kinds, breakpoints), filters, refresh interval and run-as identity' }],
      errors: [{ status: 401, description: 'Authentication required', schema: reportsErrorSchema }],
    },
    POST: { summary: 'Create a dashboard', tags: [reportsTag], responses: [{ status: 201, description: 'Dashboard created' }] },
    PUT: { summary: 'Update a dashboard', tags: [reportsTag], responses: [{ status: 200, description: 'Dashboard updated' }] },
    DELETE: { summary: 'Delete a dashboard', tags: [reportsTag], responses: [{ status: 200, description: 'Dashboard deleted' }] },
  },
}
