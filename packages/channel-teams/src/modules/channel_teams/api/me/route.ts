import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { loadActiveTeamsCredentials, loadTeamsCredentials } from '../../lib/activity-handler'
import { createOrmTeamsLinkRepository } from '../../lib/link-tokens'
import { errorResponseSchema, linkStatusResponseSchema } from '../../lib/schemas'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['channel_teams.connect'] },
  DELETE: { requireAuth: true, requireFeatures: ['channel_teams.connect'] },
}

const meResponseSchema = linkStatusResponseSchema.extend({
  configured: z.boolean(),
  enabled: z.boolean().describe('Credentials are saved AND the integration is enabled; false means nothing is delivered'),
  botChatUrl: z.string().nullable(),
})

const disconnectResponseSchema = z.object({ ok: z.literal(true) })

export async function GET(req: Request): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const empty = { status: 'none', linkId: null, displayName: null, linkedAt: null, updatedAt: null }
  if (!auth.orgId) return NextResponse.json({ ...empty, configured: false, enabled: false, botChatUrl: null })
  const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }

  const repo = createOrmTeamsLinkRepository((container.resolve('em') as EntityManager).fork())
  const [own, configured, credentials] = await Promise.all([
    repo.findByUser(scope, auth.sub),
    loadTeamsCredentials(container, scope).then((value) => value !== null),
    loadActiveTeamsCredentials(container, scope),
  ])

  return NextResponse.json({
    configured,
    enabled: credentials !== null,
    status: own?.status ?? 'none',
    linkId: own?.id ?? null,
    displayName: own?.displayName ?? null,
    linkedAt: own?.linkedAt ? own.linkedAt.toISOString() : null,
    updatedAt: own ? own.updatedAt.toISOString() : null,
    botChatUrl: credentials ? `https://teams.microsoft.com/l/chat/0/0?users=28:${credentials.appId}` : null,
  })
}

export async function DELETE(req: Request): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { translate } = await resolveTranslations()
  if (!auth.orgId) {
    return NextResponse.json(
      { error: translate('channel_teams.api.errors.noLink', 'Your Microsoft Teams account is not connected.') },
      { status: 404 },
    )
  }
  const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }

  const container = await createRequestContainer()
  const repo = createOrmTeamsLinkRepository((container.resolve('em') as EntityManager).fork())
  const link = await repo.findByUser(scope, auth.sub)
  if (!link) {
    return NextResponse.json(
      { error: translate('channel_teams.api.errors.noLink', 'Your Microsoft Teams account is not connected.'), code: 'no_link' },
      { status: 404 },
    )
  }

  try {
    enforceCommandOptimisticLock({
      resourceKind: 'channel_teams.user_link',
      resourceId: link.id,
      current: link.updatedAt,
      request: req,
    })
  } catch (error) {
    if (error instanceof CrudHttpError) return NextResponse.json(error.body, { status: error.status })
    throw error
  }

  await repo.update(link, { deletedAt: new Date(), linkTokenHash: null, linkTokenExpiresAt: null })
  return NextResponse.json({ ok: true })
}

export const openApi = {
  tags: ['ChannelTeams'],
  summary: 'Own Microsoft Teams connection',
  methods: {
    GET: {
      summary: 'Status of the current user Teams link plus whether the integration is configured',
      tags: ['ChannelTeams'],
      responses: [
        { status: 200, description: 'Link status', schema: meResponseSchema },
        { status: 401, description: 'Not authenticated', schema: errorResponseSchema },
        { status: 403, description: 'Missing channel_teams.connect', schema: errorResponseSchema },
      ],
    },
    DELETE: {
      summary: 'Disconnect the current user from Microsoft Teams',
      description: 'Accepts the optimistic-lock header with the link `updatedAt` from GET.',
      tags: ['ChannelTeams'],
      responses: [
        { status: 200, description: 'Disconnected', schema: disconnectResponseSchema },
        { status: 401, description: 'Not authenticated', schema: errorResponseSchema },
        { status: 403, description: 'Missing channel_teams.connect', schema: errorResponseSchema },
        { status: 404, description: 'No link', schema: errorResponseSchema },
        { status: 409, description: 'Stale optimistic-lock version', schema: errorResponseSchema },
      ],
    },
  },
}
