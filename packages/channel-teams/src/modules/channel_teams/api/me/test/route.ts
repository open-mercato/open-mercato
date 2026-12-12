import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  checkRateLimit,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { isTeamsIntegrationEnabled, loadTeamsCredentials, toCardActivity } from '../../../lib/activity-handler'
import { buildAdaptiveCard } from '../../../lib/adaptive-card'
import { ConnectorError, sendActivity, type ConnectorErrorCategory } from '../../../lib/connector-client'
import { createOrmTeamsLinkRepository } from '../../../lib/link-tokens'
import { errorResponseSchema } from '../../../lib/schemas'

const logger = createLogger('channel_teams').child({ component: 'me-test' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['channel_teams.connect'] },
}

const TEST_RATE_LIMIT = { points: 5, duration: 60, keyPrefix: 'channel_teams_me_test' }
const MAX_LAST_ERROR_CHARS = 500

const testResultSchema = z.object({ ok: z.literal(true) })
const testFailureSchema = z.object({
  ok: z.literal(false),
  result: z.enum(['blocked', 'retryable', 'permanent']),
  error: z.string(),
})

const FAILURES: Record<ConnectorErrorCategory, { status: number; key: string; fallback: string }> = {
  blocked: {
    status: 409,
    key: 'channel_teams.api.errors.testBlocked',
    fallback: 'Teams blocked messages from the bot. Re-add the app in Teams, then reconnect.',
  },
  retryable: {
    status: 503,
    key: 'channel_teams.api.errors.testRetryable',
    fallback: 'Teams is temporarily unavailable. Try again in a moment.',
  },
  permanent: {
    status: 502,
    key: 'channel_teams.api.errors.testPermanent',
    fallback: 'The test message could not be delivered to Teams.',
  },
}

export async function POST(req: Request): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { translate } = await resolveTranslations()

  const noLink = () =>
    NextResponse.json(
      { error: translate('channel_teams.api.errors.noLink', 'Your Microsoft Teams account is not connected.'), code: 'no_link' },
      { status: 404 },
    )
  if (!auth.orgId) return noLink()
  const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }

  const rateLimiter = getCachedRateLimiterService()
  if (rateLimiter) {
    const limited = await checkRateLimit(
      rateLimiter,
      TEST_RATE_LIMIT,
      `${scope.tenantId}:${auth.sub}`,
      translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
      { failClosed: true },
    )
    if (limited) return limited
  }

  const container = await createRequestContainer()
  const repo = createOrmTeamsLinkRepository((container.resolve('em') as EntityManager).fork())
  const link = await repo.findByUser(scope, auth.sub)
  if (!link) return noLink()
  if (link.status !== 'active') {
    return NextResponse.json(
      {
        error: translate(
          'channel_teams.api.errors.linkNotActive',
          'Your Microsoft Teams connection is not active. Reconnect it first.',
        ),
        code: 'link_not_active',
        status: link.status,
      },
      { status: 409 },
    )
  }

  const credentials = await loadTeamsCredentials(container, scope)
  if (!credentials) {
    return NextResponse.json(
      {
        error: translate(
          'channel_teams.api.errors.credentialsMissing',
          'Microsoft Teams credentials are not configured for this organization.',
        ),
        code: 'credentials_missing',
      },
      { status: 409 },
    )
  }
  if (!(await isTeamsIntegrationEnabled(container, scope))) {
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

  const card = buildAdaptiveCard({
    title: translate('channel_teams.test.title', 'Test notification'),
    body: translate('channel_teams.test.body', 'Microsoft Teams notifications from Open Mercato are working.'),
  })

  try {
    await sendActivity({
      credentials: { appId: credentials.appId, clientSecret: credentials.clientSecret, entraTenantId: credentials.entraTenantId },
      scope,
      serviceUrl: link.serviceUrl,
      conversationId: link.conversationId,
      activity: toCardActivity(card),
    })
    return NextResponse.json({ ok: true })
  } catch (error) {
    const connectorError = error instanceof ConnectorError ? error : null
    const category = connectorError?.category ?? 'retryable'
    logger.warn('Teams test message failed', { category, reason: connectorError?.reason ?? 'unexpected' })
    if (category === 'blocked' && connectorError) {
      await repo.update(link, { status: 'blocked', lastError: connectorError.message.slice(0, MAX_LAST_ERROR_CHARS) })
    }
    const failure = FAILURES[category]
    return NextResponse.json(
      { ok: false, result: category, error: translate(failure.key, failure.fallback) },
      { status: failure.status },
    )
  }
}

export const openApi = {
  tags: ['ChannelTeams'],
  summary: 'Send a Microsoft Teams test message',
  methods: {
    POST: {
      summary: 'Send a test Adaptive Card to the current user active Teams chat',
      description: 'Rate limited to 5 requests per minute per user. A blocked outcome marks the link as blocked.',
      tags: ['ChannelTeams'],
      responses: [
        { status: 200, description: 'Delivered', schema: testResultSchema },
        { status: 401, description: 'Not authenticated', schema: errorResponseSchema },
        { status: 403, description: 'Missing channel_teams.connect', schema: errorResponseSchema },
        { status: 404, description: 'No Teams link', schema: errorResponseSchema },
        { status: 409, description: 'Link not active, credentials missing, integration disabled (`integration_disabled`), or Teams blocked the bot (`result: blocked`)', schema: testFailureSchema },
        { status: 429, description: 'Rate limited', schema: errorResponseSchema },
        { status: 502, description: 'Permanent delivery failure', schema: testFailureSchema },
        { status: 503, description: 'Temporary delivery failure', schema: testFailureSchema },
      ],
    },
  },
}
