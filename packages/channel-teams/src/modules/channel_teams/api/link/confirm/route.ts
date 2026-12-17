import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isTeamsIntegrationEnabled, loadTeamsCredentials, sendConnectedCard, translateBotMessages } from '../../../lib/activity-handler'
import { sendActivity } from '../../../lib/connector-client'
import { confirmLinkToken, createOrmTeamsLinkRepository, findUsableLink } from '../../../lib/link-tokens'
import { errorResponseSchema, linkConfirmBodySchema, linkConfirmResponseSchema } from '../../../lib/schemas'

const logger = createLogger('channel_teams').child({ component: 'link-confirm' })

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: ['channel_teams.connect'],
    rateLimit: { points: 20, duration: 60, keyPrefix: 'channel_teams_link_confirm' },
  },
}

const NOT_FOUND = { error: 'not_found' }

/**
 * Binds the Teams chat that received the one-time token to the logged-in OM user, within the
 * caller's own tenant and organization only. Single use; replaces the caller's previous link.
 */
export async function POST(req: Request): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.orgId || auth.isApiKey) return NextResponse.json(NOT_FOUND, { status: 404 })

  let payload: unknown
  try {
    payload = await req.json()
  } catch {
    payload = null
  }
  const body = linkConfirmBodySchema.safeParse(payload)
  if (!body.success) return NextResponse.json(NOT_FOUND, { status: 404 })

  const container = await createRequestContainer()
  const repo = createOrmTeamsLinkRepository((container.resolve('em') as EntityManager).fork())
  const scope = { tenantId: auth.tenantId, organizationId: auth.orgId, userId: auth.sub }

  if (!(await isTeamsIntegrationEnabled(container, scope))) {
    // Keep the uniform 404 for tokens outside the caller's scope; only a token that would link gets the hint.
    if (!(await findUsableLink(repo, scope, body.data.token))) return NextResponse.json(NOT_FOUND, { status: 404 })
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        error: translate(
          'channel_teams.api.errors.integrationDisabled',
          'Microsoft Teams is turned off for this organization. An administrator must enable the integration.',
        ),
        code: 'integration_disabled',
      },
      { status: 409 },
    )
  }

  let result: Awaited<ReturnType<typeof confirmLinkToken>>
  try {
    result = await confirmLinkToken(repo, scope, body.data.token, {
      beforeClaim: (link) =>
        enforceCommandOptimisticLock({
          resourceKind: 'channel_teams.user_link',
          resourceId: link.id,
          current: link.updatedAt,
          request: req,
        }),
    })
  } catch (error) {
    if (error instanceof CrudHttpError) return NextResponse.json(error.body, { status: error.status })
    throw error
  }
  if (!result.ok) {
    return result.reason === 'conflict'
      ? NextResponse.json({ error: 'already_linked' }, { status: 409 })
      : NextResponse.json(NOT_FOUND, { status: 404 })
  }
  const link = result.link

  try {
    const credentials = await loadTeamsCredentials(container, scope)
    if (credentials) {
      const { translate } = await resolveTranslations()
      await sendConnectedCard({ sendActivity }, { scope, credentials }, link, translateBotMessages(translate))
    }
  } catch (error) {
    logger.warn('Teams connected confirmation could not be sent', { error: error instanceof Error ? error.name : 'unknown' })
  }

  return NextResponse.json({
    ok: true,
    linkId: link.id,
    status: 'active',
    displayName: link.displayName ?? null,
    linkedAt: (link.linkedAt ?? new Date()).toISOString(),
    updatedAt: link.updatedAt.toISOString(),
  })
}

export const openApi = {
  tags: ['ChannelTeams'],
  summary: 'Confirm a Microsoft Teams account link',
  methods: {
    POST: {
      summary: 'Bind the Teams chat that received a one-time connect token to the current user',
      description:
        'Accepts the optimistic-lock header with the preview `updatedAt`. The token is single use and valid for 30 minutes; a previous link of the caller is replaced.',
      tags: ['ChannelTeams'],
      requestBody: { schema: linkConfirmBodySchema },
      responses: [
        { status: 200, description: 'Linked', schema: linkConfirmResponseSchema },
        { status: 401, description: 'Not authenticated', schema: errorResponseSchema },
        { status: 403, description: 'Missing channel_teams.connect', schema: errorResponseSchema },
        { status: 404, description: 'Token unknown, malformed, expired, already used, or from another tenant/organization', schema: errorResponseSchema },
        { status: 409, description: 'Teams account already linked to another user, integration disabled (`integration_disabled`), or stale optimistic-lock version', schema: errorResponseSchema },
      ],
    },
  },
}
