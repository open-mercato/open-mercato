import { NextResponse } from 'next/server'
import { z } from 'zod'
import { ReportEmbed } from '../../../data/entities'
import { resolveReportsRequestAccess } from '../../../lib/access'
import { listEmbedHosts } from '../../../lib/embed-hosts-registry'
import { resolveEmbedHost } from '../../../lib/embed-spots'
import { buildEmbedRenderItems, embedBelongsToHost } from '../../../lib/embed-render'
import { createEmbedArtifactLoader } from '../../../lib/embed-access'
import { hasReportFeature } from '../../../lib/feature-access'
import { reportsTag, reportsErrorSchema } from '../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
}

const renderQuerySchema = z.object({
  /** Host spot id (canonical, alias, or one of the host's placement spots). */
  spot: z.string().min(1).max(200).optional(),
  /** Resource kind of the host page (`customers.company`), used when `spot` is absent. */
  entity: z.string().min(1).max(120).optional(),
  /** Only embeds of this placement; all placements when omitted. */
  placement: z.enum(['bottom']).optional(),
  /** Record id (informational; bindings resolve on the record the page already loaded). */
  recordId: z.string().max(200).optional(),
})

const MAX_EMBEDS_PER_SPOT = 50

export async function GET(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  const url = new URL(req.url)
  const parsed = renderQuerySchema.safeParse({
    spot: url.searchParams.get('spot') ?? undefined,
    entity: url.searchParams.get('entity') ?? undefined,
    placement: url.searchParams.get('placement') ?? undefined,
    recordId: url.searchParams.get('recordId') ?? undefined,
  })
  if (!parsed.success || (!parsed.data.spot && !parsed.data.entity)) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'spot or entity is required' } }, { status: 400 })
  }
  const canManage = hasReportFeature(access.userFeatures, 'reports.embed.manage')
  const hosts = await listEmbedHosts()
  const host = resolveEmbedHost(hosts, { spot: parsed.data.spot, entity: parsed.data.entity })
  if (!host) return NextResponse.json({ host: null, canManage, embeds: [] })

  const rows = await em.find(
    ReportEmbed,
    {
      tenantId: access.tenantId,
      organizationId: access.organizationId,
      hostSpotId: { $in: [host.spotId, ...host.aliases] },
      enabled: true,
      deletedAt: null,
    } as Record<string, unknown>,
    { orderBy: { position: 'ASC', createdAt: 'ASC' }, limit: MAX_EMBEDS_PER_SPOT },
  )
  const embeds = await buildEmbedRenderItems({
    embeds: rows.filter((row) => embedBelongsToHost(row, host)),
    host,
    placement: parsed.data.placement ?? null,
    hasFeature: (feature) => hasReportFeature(access.userFeatures, feature),
    loader: createEmbedArtifactLoader(em, access),
  })
  return NextResponse.json({ host, canManage, embeds })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Render payload of a record-page embed spot',
  methods: {
    GET: {
      summary: 'List the embeds of a host spot the viewer may see, ready to render',
      description:
        'One batched call per host spot and placement. Returns the resolved host (bindable fields, placements), whether the caller may customise embeds (`reports.embed.manage`), and every enabled embed that passes its visibility `requiredFeatures` and whose report / dashboard the caller can open (folder ACL) — hidden embeds are dropped, never returned as errors. Each item carries title, placement, size, collapsed default, bindings, the visibility condition (evaluated on the loaded record by the client), the report definition (type, chart config, columns) or the dashboard tile layout with its reports\' definitions. Cards then run lazily through the run endpoints with `tier: interactive` and `embedId`.',
      tags: [reportsTag],
      query: renderQuerySchema,
      responses: [{ status: 200, description: '`{ host, canManage, embeds }`' }],
      errors: [
        { status: 400, description: 'Neither spot nor entity given', schema: reportsErrorSchema },
        { status: 401, description: 'Authentication required', schema: reportsErrorSchema },
      ],
    },
  },
}
