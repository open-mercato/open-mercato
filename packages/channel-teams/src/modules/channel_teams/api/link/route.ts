import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createOrmTeamsLinkRepository, findUsableLink, toLinkPreview } from '../../lib/link-tokens'
import {
  errorResponseSchema,
  linkPreviewQuerySchema,
  linkPreviewResponseSchema,
  linkStatusResponseSchema,
} from '../../lib/schemas'

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['channel_teams.connect'],
    rateLimit: { points: 60, duration: 60, keyPrefix: 'channel_teams_link' },
  },
}

const NOT_FOUND = { error: 'not_found' }

/**
 * `?token=` → preview of the pending link the token names, only inside the caller's tenant and
 * organization (uniform 404 otherwise). Without a token → the caller's own link status.
 */
export async function GET(req: Request): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const query = linkPreviewQuerySchema.safeParse({ token: new URL(req.url).searchParams.get('token') ?? undefined })
  const hasToken = new URL(req.url).searchParams.has('token')
  if (hasToken && !query.success) return NextResponse.json(NOT_FOUND, { status: 404 })

  const container = await createRequestContainer()
  const repo = createOrmTeamsLinkRepository((container.resolve('em') as EntityManager).fork())

  if (!auth.orgId) {
    return hasToken
      ? NextResponse.json(NOT_FOUND, { status: 404 })
      : NextResponse.json({ status: 'none', linkId: null, displayName: null, linkedAt: null, updatedAt: null })
  }
  const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }

  if (hasToken) {
    const link = await findUsableLink(repo, scope, query.success ? query.data.token : undefined)
    if (!link) return NextResponse.json(NOT_FOUND, { status: 404 })
    return NextResponse.json(toLinkPreview(link))
  }

  const own = await repo.findByUser(scope, auth.sub)
  return NextResponse.json({
    status: own?.status ?? 'none',
    linkId: own?.id ?? null,
    displayName: own?.displayName ?? null,
    linkedAt: own?.linkedAt ? own.linkedAt.toISOString() : null,
    updatedAt: own ? own.updatedAt.toISOString() : null,
  })
}

export const openApi = {
  tags: ['ChannelTeams'],
  summary: 'Microsoft Teams account link preview / status',
  methods: {
    GET: {
      summary: 'Preview a one-time connect token, or read the caller\'s own Teams link status',
      tags: ['ChannelTeams'],
      query: linkPreviewQuerySchema,
      responses: [
        { status: 200, description: 'Token preview (with `token`) or own link status (without)', schema: linkPreviewResponseSchema.or(linkStatusResponseSchema) },
        { status: 401, description: 'Not authenticated', schema: errorResponseSchema },
        { status: 403, description: 'Missing channel_teams.connect', schema: errorResponseSchema },
        { status: 404, description: 'Token unknown, expired, already used, or from another tenant/organization', schema: errorResponseSchema },
      ],
    },
  },
}
