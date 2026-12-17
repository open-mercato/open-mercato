import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getAppBaseUrl } from '@open-mercato/shared/lib/url'
import { TeamsUserLink } from '../../data/entities'
import { isTeamsIntegrationEnabled, loadTeamsCredentials } from '../../lib/activity-handler'
import { errorResponseSchema } from '../../lib/schemas'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['channel_teams.configure'] },
}

const APP_PACKAGE_FILE_NAME = 'open-mercato-teams-app.zip'

const setupResponseSchema = z.object({
  configured: z.boolean(),
  enabled: z.boolean().describe('Integration switch; while false the bot endpoint, linking, test message and delivery are off'),
  messagingEndpoint: z.string(),
  appPackageFileName: z.string(),
  links: z.object({ active: z.number().int(), pending: z.number().int(), blocked: z.number().int() }),
})

export async function GET(req: Request): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.orgId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('channel_teams.api.errors.organizationRequired', 'Select an organization first.') },
      { status: 400 },
    )
  }
  const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }

  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  const [credentials, enabled] = await Promise.all([
    loadTeamsCredentials(container, scope),
    isTeamsIntegrationEnabled(container, scope),
  ])
  const baseUrl = (credentials?.publicBaseUrl ?? getAppBaseUrl(req)).replace(/\/+$/, '')

  const countByStatus = (status: 'active' | 'pending' | 'blocked') =>
    em.count(TeamsUserLink, { ...scope, status, deletedAt: null })
  const [active, pending, blocked] = await Promise.all([
    countByStatus('active'),
    countByStatus('pending'),
    countByStatus('blocked'),
  ])

  return NextResponse.json({
    configured: credentials !== null,
    enabled,
    messagingEndpoint: `${baseUrl}/api/channel_teams/bot/${scope.tenantId}/${scope.organizationId}`,
    appPackageFileName: APP_PACKAGE_FILE_NAME,
    links: { active, pending, blocked },
  })
}

export const openApi = {
  tags: ['ChannelTeams'],
  summary: 'Microsoft Teams setup details',
  methods: {
    GET: {
      summary: 'Bot messaging endpoint, credentials status and link counts for the current organization',
      description: 'Never returns the client secret.',
      tags: ['ChannelTeams'],
      responses: [
        { status: 200, description: 'Setup details', schema: setupResponseSchema },
        { status: 400, description: 'No organization selected', schema: errorResponseSchema },
        { status: 401, description: 'Not authenticated', schema: errorResponseSchema },
        { status: 403, description: 'Missing channel_teams.configure', schema: errorResponseSchema },
      ],
    },
  },
}
