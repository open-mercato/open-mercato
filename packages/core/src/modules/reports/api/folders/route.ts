import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { resolveReportsRequestAccess } from '../../lib/access'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { deleteByIdAction } from '../../lib/crud-delete'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ReportFolder, ReportFolderShare } from '../../data/entities'
import { canShareFolder, canViewFolder, resolveFolderPermission, type FolderAclContext } from '../../lib/folder-acl'
import { hasReportFeature } from '../../lib/feature-access'
import { reportsTag, reportsErrorSchema } from '../openapi'

const listQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    kind: z.enum(['private', 'public']).optional(),
    parentFolderId: z.string().uuid().optional(),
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
    entity: ReportFolder,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: 'reports:folder' },
  actions: {
    create: {
      commandId: 'reports.folder.create',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: ({ result }) => ({ id: String((result as { folderId: string }).folderId) }),
      status: 201,
    },
    update: {
      commandId: 'reports.folder.update',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: () => ({ ok: true }),
    },
    delete: deleteByIdAction('reports.folder.delete', { booleanFlags: ['withSchedules'] }),
  },
})

async function ensureMyReportsRoot(opts: {
  em: EntityManager
  userId: string
  tenantId: string
  organizationId: string | null
}): Promise<void> {
  if (!opts.organizationId) return
  const existing = await opts.em.findOne(ReportFolder, {
    tenantId: opts.tenantId,
    organizationId: opts.organizationId,
    parentFolderId: null,
    kind: 'private',
    ownerUserId: opts.userId,
    deletedAt: null,
  } as Record<string, unknown>)
  if (existing) return
  const folder = opts.em.create(ReportFolder, {
    organizationId: opts.organizationId,
    tenantId: opts.tenantId,
    parentFolderId: null,
    ownerUserId: opts.userId,
    kind: 'private',
    name: 'My Reports',
    position: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  opts.em.persist(folder)
  await opts.em.flush()
}

/** Name, else email, of each folder owner: one batched, decrypted lookup. */
async function resolveOwnerLabels(
  em: EntityManager,
  ownerIds: Array<string | null>,
  scope: { tenantId: string; organizationId: string | null },
): Promise<Map<string, string>> {
  const ids = Array.from(new Set(ownerIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
  const labels = new Map<string, string>()
  if (!ids.length) return labels
  const users = await findWithDecryption(
    em,
    User,
    { id: { $in: ids }, tenantId: scope.tenantId } as Record<string, unknown>,
    {} as Record<string, unknown>,
    scope,
  )
  for (const user of users) {
    const name = typeof user.name === 'string' && user.name.trim() ? user.name.trim() : null
    const email = typeof user.email === 'string' && user.email ? user.email : null
    const label = name ?? email
    if (label) labels.set(user.id, label)
  }
  return labels
}

export async function GET(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { auth, access, container, em } = resolved
  const organizationId = access.organizationId

  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse({
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
    kind: url.searchParams.get('kind') ?? undefined,
    parentFolderId: url.searchParams.get('parentFolderId') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }, { status: 400 })
  }


  const userFeatures = access.userFeatures

  await ensureMyReportsRoot({
    em,
    userId: access.userId,
    tenantId: access.tenantId,
    organizationId,
  })

  const folders = await em.find(
    ReportFolder,
    {
      tenantId: access.tenantId,
      organizationId,
      deletedAt: null,
      ...(parsed.data.kind ? { kind: parsed.data.kind } : {}),
      ...(parsed.data.parentFolderId ? { parentFolderId: parsed.data.parentFolderId } : {}),
    } as Record<string, unknown>,
    { orderBy: { kind: 'ASC', position: 'ASC', name: 'ASC' } },
  )

  const folderIds = folders.map((f) => f.id)
  const shares = folderIds.length
    ? await em.find(ReportFolderShare, { folderId: { $in: folderIds } } as Record<string, unknown>)
    : []
  const ctx: FolderAclContext = {
    userId: access.userId,
    roleIds: access.roleIds,
    userFeatures,
    shares: shares.map((s) => ({
      id: s.id,
      folderId: s.folderId,
      principalType: s.principalType,
      principalId: s.principalId,
      permission: s.permission,
    })),
  }

  const visible = folders
    .map((f) => {
      const rec = {
        id: f.id,
        kind: f.kind,
        ownerUserId: f.ownerUserId ?? null,
        organizationId: f.organizationId,
        tenantId: f.tenantId,
      }
      const perm = resolveFolderPermission(rec, ctx)
      if (!perm) return null
      if (!canViewFolder(rec, ctx)) return null
      return {
        id: f.id,
        parentFolderId: f.parentFolderId ?? null,
        kind: f.kind,
        ownerUserId: f.ownerUserId ?? null,
        ownedByViewer: f.kind === 'private' && f.ownerUserId === access.userId,
        name: f.name,
        position: f.position,
        permission: perm,
        canShare: hasReportFeature(userFeatures, 'reports.share') && canShareFolder(rec, ctx),
        createdAt: f.createdAt?.toISOString() ?? null,
        updatedAt: f.updatedAt?.toISOString() ?? null,
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)

  const total = visible.length
  const start = (parsed.data.page - 1) * parsed.data.pageSize
  const pageItems = visible.slice(start, start + parsed.data.pageSize)
  const ownerLabels = await resolveOwnerLabels(
    em,
    pageItems.filter((folder) => folder.kind === 'private' && !folder.ownedByViewer).map((folder) => folder.ownerUserId),
    { tenantId: access.tenantId, organizationId },
  )
  // Another user's private folders all carry their default names ("My Reports"); the owner
  // label tells an administrator which is whose.
  // An owner that no longer resolves (user removed) still gets a label, so the folder does not
  // pass for the viewer's own "My Reports".
  const missingOwnerLabel = ownerLabels.size < pageItems.length ? (await resolveTranslations()).translate('reports.folders.removedOwner', 'removed user') : null
  const items = pageItems.map((folder) => ({
    ...folder,
    ownerLabel: folder.kind === 'private' && !folder.ownedByViewer && folder.ownerUserId ? ownerLabels.get(folder.ownerUserId) ?? missingOwnerLabel : null,
  }))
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
  summary: 'Manage report folders',
  methods: {
    GET: {
      summary: 'List visible folders',
      tags: [reportsTag],
      query: listQuerySchema,
      responses: [{ status: 200, description: 'Folders visible to the caller. Another user\'s private folder carries `ownerLabel` (name, else email, else a translated "removed user").' }],
      errors: [
        { status: 401, description: 'Authentication required', schema: reportsErrorSchema },
        { status: 400, description: 'Invalid query', schema: reportsErrorSchema },
      ],
    },
    POST: {
      summary: 'Create a folder',
      tags: [reportsTag],
      responses: [{ status: 201, description: 'Folder created' }],
    },
    PUT: {
      summary: 'Update a folder',
      tags: [reportsTag],
      responses: [{ status: 200, description: 'Folder updated' }],
    },
    DELETE: {
      summary: 'Soft-delete a folder',
      description:
        'Soft-deletes the folder with its sub-folders, the reports and dashboards inside them and the schedules and snapshot captures of those reports. Refused with 409 `folder_has_active_schedules` while any of those schedules or snapshots is enabled, unless `withSchedules=true` (query or body) confirms deleting them too. Undoable: undo restores exactly the rows the delete took.',
      tags: [reportsTag],
      responses: [{ status: 200, description: 'Folder deleted' }],
      errors: [
        { status: 403, description: 'No edit permission on the folder' },
        { status: 404, description: 'Folder not found' },
        { status: 409, description: '`folder_has_active_schedules`: pass `withSchedules=true` to delete them with the folder' },
      ],
    },
  },
}
