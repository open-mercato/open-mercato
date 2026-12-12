import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { metadata as moduleMetadata } from '../../index'
import { getGuidedTourConfig } from '../../lib/config'
import { resolveStandaloneEnabled } from '../../lib/standalone-access'
import {
  guidedToursConfigResponseSchema,
  type GuidedToursConfigResponse,
} from '../../data/validators'

export { STANDALONE_TOGGLE_ID, VIEW_FEATURE_ID } from '../../lib/standalone-access'

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' }

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE_HEADERS })
  }
  const config = getGuidedTourConfig()
  const moduleVersion = moduleMetadata.version ?? '0.0.0'
  const body: GuidedToursConfigResponse = config.enabled
    ? {
        enabled: true,
        embedded: {
          enabled: config.embeddedEnabled,
          allowedOrigins: config.embeddedEnabled ? config.allowedOrigins : [],
          navAllowlist: config.embeddedEnabled ? config.navAllowlist : [],
        },
        standalone: { enabled: await resolveStandaloneEnabled(await createRequestContainer(), auth) },
        anchorTimeoutMs: config.anchorTimeoutMs,
        moduleVersion,
      }
    : {
        enabled: false,
        embedded: { enabled: false, allowedOrigins: [], navAllowlist: [] },
        standalone: { enabled: false },
        anchorTimeoutMs: config.anchorTimeoutMs,
        moduleVersion,
      }
  return NextResponse.json(body, { headers: NO_STORE_HEADERS })
}

export const metadata = {
  GET: { requireAuth: true },
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Guided Tours',
  summary: 'Guided tours runtime configuration',
  methods: {
    GET: {
      summary: 'Get guided tours runtime configuration',
      description:
        'Returns the effective guided tours configuration for the current user: module and embedded flags, allowed origins, navigation allowlist and standalone availability.',
      responses: [
        { status: 200, description: 'Guided tours configuration', schema: guidedToursConfigResponseSchema },
      ],
      errors: [{ status: 401, description: 'Unauthorized' }],
    },
  },
}
