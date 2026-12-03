import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getAppBaseUrl } from '@open-mercato/shared/lib/url'
import { loadTeamsCredentials } from '../../lib/activity-handler'
import { buildTeamsAppPackage, TeamsAppPackageInputError } from '../../lib/app-package'
import { errorResponseSchema } from '../../lib/schemas'

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['channel_teams.configure'],
    rateLimit: { points: 10, duration: 60, keyPrefix: 'channel_teams_app_package' },
  },
}

const FILE_NAME = 'open-mercato-teams-app.zip'
const DEFAULT_BOT_NAME = 'Open Mercato'

const INPUT_ERRORS = {
  appId: ['channel_teams.api.errors.package.appId', 'The Microsoft App ID is not a valid GUID.'],
  botDisplayName: ['channel_teams.api.errors.package.botDisplayName', 'The bot display name is invalid.'],
  publicBaseUrl: ['channel_teams.api.errors.package.publicBaseUrl', 'The public base URL must be a valid https URL.'],
} as const

export async function GET(req: Request): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { translate } = await resolveTranslations()
  if (!auth.orgId) {
    return NextResponse.json(
      { error: translate('channel_teams.api.errors.organizationRequired', 'Select an organization first.') },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const credentials = await loadTeamsCredentials(container, { tenantId: auth.tenantId, organizationId: auth.orgId })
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

  try {
    const bytes = await buildTeamsAppPackage({
      appId: credentials.appId,
      botDisplayName: credentials.botDisplayName ?? DEFAULT_BOT_NAME,
      publicBaseUrl: credentials.publicBaseUrl ?? getAppBaseUrl(req),
    })
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${FILE_NAME}"`,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'no-store',
      },
    })
  } catch (error) {
    if (error instanceof TeamsAppPackageInputError) {
      const [key, fallback] = INPUT_ERRORS[error.field]
      return NextResponse.json(
        { error: translate(key, fallback), code: 'invalid_package_input', field: error.field },
        { status: 400 },
      )
    }
    throw error
  }
}

export const openApi = {
  tags: ['ChannelTeams'],
  summary: 'Microsoft Teams app package',
  methods: {
    GET: {
      summary: 'Download the Teams app package (manifest.json + icons) for the configured bot',
      tags: ['ChannelTeams'],
      responses: [
        { status: 200, description: 'application/zip attachment' },
        { status: 400, description: 'Stored credentials produce an invalid manifest (for example a non-https public base URL)', schema: errorResponseSchema },
        { status: 401, description: 'Not authenticated', schema: errorResponseSchema },
        { status: 403, description: 'Missing channel_teams.configure', schema: errorResponseSchema },
        { status: 409, description: 'Credentials are not configured', schema: errorResponseSchema },
      ],
    },
  },
}
