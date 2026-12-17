import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getAppBaseUrl } from '@open-mercato/shared/lib/url'
import {
  handleBotRequest,
  loadActiveTeamsCredentials,
  translateBotMessages,
  BOT_ENDPOINT_MAX_BODY_BYTES,
} from '../../../../lib/activity-handler'
import { sendActivity } from '../../../../lib/connector-client'
import { createOrmTeamsLinkRepository } from '../../../../lib/link-tokens'

/**
 * Bot Framework messaging endpoint, one per (tenant, organization). Unauthenticated at the platform
 * layer: the Bot Connector JWT, verified against THIS path scope's appId, is the auth (fail-closed).
 */
export const metadata = {
  path: '/channel_teams/bot/[tenantId]/[organizationId]',
  POST: {
    requireAuth: false,
    rateLimit: { points: 120, duration: 60, keyPrefix: 'channel_teams_bot' },
  },
}

type RouteContext = {
  params: Promise<{ tenantId: string; organizationId: string }> | { tenantId: string; organizationId: string }
}

export async function POST(req: Request, { params }: RouteContext): Promise<Response> {
  const resolvedParams = await params
  const container = await createRequestContainer()
  const result = await handleBotRequest(req, resolvedParams, {
    loadCredentials: (scope) => loadActiveTeamsCredentials(container, scope),
    getRepository: () => createOrmTeamsLinkRepository((container.resolve('em') as EntityManager).fork()),
    sendActivity,
    getMessages: async () => translateBotMessages((await resolveTranslations()).translate),
    connectBaseUrl: (credentials) => credentials.publicBaseUrl ?? getAppBaseUrl(req),
  })
  return NextResponse.json(result.body, { status: result.status })
}

export const openApi = {
  tags: ['ChannelTeams'],
  summary: 'Microsoft Teams bot messaging endpoint',
  methods: {
    POST: {
      summary: 'Receive a Bot Framework activity (JWT-verified, fail-closed)',
      description:
        'Set as the Azure Bot messaging endpoint. Handles installationUpdate, conversationUpdate and message activities in personal chats: captures the conversation reference and sends a one-time account-connect link.',
      tags: ['ChannelTeams'],
      responses: [
        { status: 200, description: 'Activity accepted (handled or ignored)' },
        { status: 400, description: 'Malformed activity, or a serviceUrl outside the allowlist' },
        { status: 401, description: 'Authentication failed (missing/invalid token, unknown scope, integration disabled, or tenant mismatch)' },
        { status: 413, description: `Request body exceeds ${BOT_ENDPOINT_MAX_BODY_BYTES} bytes` },
        { status: 415, description: 'Content-Type is not application/json' },
        { status: 429, description: 'Rate limited' },
      ],
    },
  },
}
