import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../../lib/requestOrganization'
import { AgentRunArtifact } from '../../../../data/entities'
import { getArtifactBytes } from '../../../../lib/runtime/artifactFileStore'
import {
  createRunContentViewer,
  resolveReferencedRunContentAccess,
  runContentForbiddenBody,
} from '../../../../lib/access/runContentAccess'

/**
 * Stream one captured artifact's decrypted bytes (file plane, #12). Org-scoped
 * and gated by the same feature that gates run-trace reads: a cross-org artifact
 * id returns 404 (never the bytes), and the bytes go only to the caller who started
 * the run or a holder of `trace.view_content` (403 otherwise). Mirrors the attachments file route's response
 * hardening (`Content-Security-Policy: default-src 'none'; sandbox`, `nosniff`) and
 * always answers with `Content-Disposition: attachment`, so an agent-authored
 * HTML/SVG artifact is downloaded instead of rendered in the app origin.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.trace.view'] },
}

const idSchema = z.string().uuid()

type RouteContext = { params: Promise<{ id: string }> }

const errorSchema = z.object({ error: z.string() })

export async function GET(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await ctx.params
  const parsedId = idSchema.safeParse(id)
  if (!parsedId.success) return NextResponse.json({ error: 'Artifact not found' }, { status: 404 })

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  const scope = { tenantId: auth.tenantId, organizationId: organizationId ?? undefined }
  const em = (container.resolve('em') as EntityManager).fork()

  const artifact = await em.findOne(AgentRunArtifact, { id: parsedId.data, ...scope, deletedAt: null })
  if (!artifact) return NextResponse.json({ error: 'Artifact not found' }, { status: 404 })

  const [contentVisible] = await resolveReferencedRunContentAccess(
    em,
    createRunContentViewer(container, auth, auth.tenantId),
    [{ runId: artifact.runId, organizationId: artifact.organizationId }],
  )
  if (!contentVisible) return NextResponse.json(runContentForbiddenBody(), { status: 403 })

  const bytes = await getArtifactBytes(
    container as unknown as { resolve<T = unknown>(name: string): T },
    { tenantId: auth.tenantId, organizationId: organizationId ?? '' },
    artifact.storageKey,
  )
  if (!bytes) return NextResponse.json({ error: 'Artifact bytes unavailable' }, { status: 404 })

  const safeName = artifact.fileName.replace(/["\\]/g, '_')
  const headers = new Headers({
    'Content-Type': artifact.mimeType || 'application/octet-stream',
    'Content-Length': String(bytes.length),
    'Content-Disposition': `attachment; filename="${safeName}"`,
    // Agent-authored bytes are untrusted: block any active content + sniffing.
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  })
  return new NextResponse(new Uint8Array(bytes), { status: 200, headers })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Download an agent run file artifact',
  methods: {
    GET: {
      summary: 'Stream a captured artifact’s decrypted bytes',
      description:
        'Streams the decrypted bytes of one AgentRunArtifact. Org-scoped; gated by agent_orchestrator.trace.view, and the caller must have started the run or hold agent_orchestrator.trace.view_content. Always served with an attachment disposition and a sandboxing CSP.',
      responses: [{ status: 200, description: 'Artifact bytes' }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.trace.view, or the caller may not view the content of the run (`code: "run_content_forbidden"`)', schema: errorSchema },
        { status: 404, description: 'Unknown artifact id or bytes unavailable', schema: errorSchema },
      ],
    },
  },
}
