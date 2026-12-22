import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../lib/access'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { deleteByIdAction } from '../../lib/crud-delete'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { ReportEmbed } from '../../data/entities'
import { createEmbedArtifactLoader } from '../../lib/embed-access'
import { readEmbedPlacement, readEmbedSize } from '../../lib/embed-render'
import { readEmbedVisibility } from '../../lib/embed-visibility'
import { reportsTag, reportsErrorSchema } from '../openapi'

const listQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    /** Filter by widget spot id (e.g. `crud-form:customers.person:fields`). */
    spot: z.string().min(1).max(200).optional(),
    /** Filter by host entity id (e.g. `customers.person`). */
    hostEntityId: z.string().min(1).max(120).optional(),
    /** When `true` / `1`, hide rows where `enabled = false`. `false` / `0` keeps them. */
    enabledOnly: z
      .string()
      .optional()
      .transform((value) => (value === undefined ? undefined : parseBooleanToken(value) ?? undefined)),
  })
  .passthrough()

const routeMetadata = {
  // GET is open to all viewers so widgets can fetch their config.
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
  POST: { requireAuth: true, requireFeatures: ['reports.embed.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['reports.embed.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['reports.embed.manage'] },
}

export const metadata = routeMetadata

/** Embeds are per-page configuration: a tenant holds a few hundred at most. */
const MAX_EMBEDS_SCANNED = 1000

const rawBodySchema = z.object({}).passthrough()
type CrudInput = Record<string, unknown>

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: ReportEmbed,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: 'reports:embed' },
  actions: {
    create: {
      commandId: 'reports.embed.create',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: ({ result }) => {
        const created = result as { embedId: string; collapsed?: boolean; unindexedFields?: string[] }
        return { id: String(created.embedId), collapsed: created.collapsed === true, unindexedFields: created.unindexedFields ?? [] }
      },
      status: 201,
    },
    update: {
      commandId: 'reports.embed.update',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: () => ({ ok: true }),
    },
    delete: deleteByIdAction('reports.embed.delete'),
  },
})

export async function GET(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  const organizationId = access.organizationId

  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse({
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
    id: url.searchParams.get('id') ?? undefined,
    spot: url.searchParams.get('spot') ?? undefined,
    hostEntityId: url.searchParams.get('hostEntityId') ?? undefined,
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
  if (parsed.data.spot) where.hostSpotId = parsed.data.spot
  if (parsed.data.hostEntityId) where.hostEntityId = parsed.data.hostEntityId
  if (parsed.data.enabledOnly) where.enabled = true

  const candidates = await em.find(ReportEmbed, where as Record<string, unknown>, {
    orderBy: { position: 'ASC', createdAt: 'ASC' },
    limit: MAX_EMBEDS_SCANNED,
  })
  const loader = createEmbedArtifactLoader(em, access)
  const viewable = new Map<string, boolean>()
  const visible: ReportEmbed[] = []
  for (const embed of candidates) {
    const key = `${embed.artifactType}:${embed.artifactId}`
    let canView = viewable.get(key)
    if (canView === undefined) {
      const loaded = embed.artifactType === 'dashboard'
        ? await loader.loadDashboard(embed.artifactId)
        : await loader.loadReport(embed.artifactId)
      canView = loaded?.canView === true
      viewable.set(key, canView)
    }
    if (canView) visible.push(embed)
  }
  const total = visible.length
  const offset = (parsed.data.page - 1) * parsed.data.pageSize
  const items = visible.slice(offset, offset + parsed.data.pageSize).map((e) => {
    const visibility = readEmbedVisibility(e.visibilityJson)
    return {
      id: e.id,
      hostSpotId: e.hostSpotId,
      hostEntityId: e.hostEntityId,
      artifactType: e.artifactType,
      artifactId: e.artifactId,
      paramBindings: e.paramBindingsJson ?? {},
      displayTitle: e.displayTitle ?? null,
      position: e.position,
      enabled: e.enabled,
      placement: readEmbedPlacement(e.placement),
      size: readEmbedSize(e.size),
      collapsed: e.collapsed === true,
      visibility: visibility.requiredFeatures || visibility.condition ? visibility : null,
      createdAt: e.createdAt?.toISOString() ?? null,
      updatedAt: e.updatedAt?.toISOString() ?? null,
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
  summary: 'Manage record-page embeds',
  methods: {
    GET: {
      summary: 'List embeds, optionally filtered by spot and host entity',
      description:
        'Authoring list of embeds (the record pages use `GET /api/reports/embeds/render`). Embeds whose report / dashboard the caller cannot open (folder ACL) are omitted. `enabledOnly` accepts `true`/`1`/`false`/`0`.',
      tags: [reportsTag],
      query: listQuerySchema,
      responses: [{ status: 200, description: 'Embed list (paged)' }],
      errors: [{ status: 401, description: 'Authentication required', schema: reportsErrorSchema }],
    },
    POST: { summary: 'Create an embed', tags: [reportsTag], responses: [{ status: 201, description: 'Embed created' }] },
    PUT: { summary: 'Update an embed', tags: [reportsTag], responses: [{ status: 200, description: 'Embed updated' }] },
    DELETE: { summary: 'Delete an embed', tags: [reportsTag], responses: [{ status: 200, description: 'Embed deleted' }] },
  },
}
