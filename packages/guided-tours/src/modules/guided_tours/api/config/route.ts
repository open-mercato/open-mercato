import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { FeatureTogglesService } from '@open-mercato/core/modules/feature_toggles/lib/feature-flag-check'
import { metadata as moduleMetadata } from '../../index'
import { getGuidedTourConfig } from '../../lib/config'
import {
  guidedToursConfigResponseSchema,
  type GuidedToursConfigResponse,
} from '../../data/validators'

export const STANDALONE_TOGGLE_ID = 'guided_tours.standalone'
export const VIEW_FEATURE_ID = 'guided_tours.view'

const logger = createLogger('guided_tours').child({ component: 'config-api' })

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' }

type Container = Awaited<ReturnType<typeof createRequestContainer>>

function tryResolve<T>(container: Container, name: string): T | null {
  try {
    return container.resolve(name) as T
  } catch {
    return null
  }
}

async function resolveStandaloneEnabled(
  container: Container,
  auth: { sub?: string | null; tenantId: string | null; orgId: string | null },
): Promise<boolean> {
  if (!auth.tenantId || !auth.sub) return false
  const toggles = tryResolve<FeatureTogglesService>(container, 'featureTogglesService')
  if (!toggles) return false
  const rbac = tryResolve<RbacService>(container, 'rbacService')
  if (!rbac) return false
  try {
    const toggle = await toggles.getBoolConfig(STANDALONE_TOGGLE_ID, auth.tenantId)
    if (!toggle.ok || toggle.value !== true) return false
    return await rbac.userHasAllFeatures(auth.sub, [VIEW_FEATURE_ID], {
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
    })
  } catch (error) {
    logger.warn('Failed to resolve standalone guided tours availability', { error })
    return false
  }
}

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
