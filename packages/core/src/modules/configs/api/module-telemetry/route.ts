import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { isLiveInstallationSuperAdmin } from '@open-mercato/core/modules/auth/lib/installationSuperAdmin'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  clearModuleResourceUsageData,
  getModuleResourceUsageReport,
} from '@open-mercato/shared/lib/modules/resource-usage'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  configErrorSchema,
  configsTag,
  moduleTelemetryClearResponseSchema,
  moduleTelemetryResponseSchema,
} from '../openapi'

const PRIVATE_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
} as const

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['configs.system_status.view'] },
  // Clearing telemetry shouldn't itself perturb the very telemetry it just cleared.
  DELETE: { requireAuth: true, requireFeatures: ['configs.manage'], skipModuleResourceUsageTracking: true },
} as const

function canClearModuleTelemetry(): boolean {
  return process.env.NODE_ENV === 'development'
}

async function requireInstallationSuperAdmin(req: Request): Promise<NextResponse | null> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: PRIVATE_NO_STORE_HEADERS },
    )
  }

  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em')
  const isSuperAdmin = await isLiveInstallationSuperAdmin(em, auth)
  if (!isSuperAdmin) {
    return NextResponse.json(
      { error: 'Forbidden' },
      { status: 403, headers: PRIVATE_NO_STORE_HEADERS },
    )
  }

  return null
}

export async function GET(req: Request) {
  const authError = await requireInstallationSuperAdmin(req)
  if (authError) return authError

  return NextResponse.json(
    {
      ...getModuleResourceUsageReport(),
      canClearTelemetry: canClearModuleTelemetry(),
    },
    { headers: PRIVATE_NO_STORE_HEADERS },
  )
}

export async function DELETE(req: Request) {
  const authError = await requireInstallationSuperAdmin(req)
  if (authError) return authError

  if (!canClearModuleTelemetry()) {
    return NextResponse.json(
      { error: 'Clearing module telemetry is only available in development mode.' },
      { status: 403, headers: PRIVATE_NO_STORE_HEADERS },
    )
  }

  clearModuleResourceUsageData()
  return NextResponse.json({ cleared: true }, { headers: PRIVATE_NO_STORE_HEADERS })
}

export const openApi: OpenApiRouteDoc = {
  tag: configsTag,
  summary: 'Module telemetry usage',
  methods: {
    GET: {
      summary: 'Get module resource usage telemetry',
      description: 'Returns in-process module resource attribution for API routes, event subscribers, and queue workers. Restricted to live installation superadmins.',
      responses: [
        { status: 200, description: 'Module resource usage report', schema: moduleTelemetryResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 403, description: 'Forbidden (installation superadmin required)', schema: configErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Clear module telemetry data',
      description: 'Development-only endpoint that clears in-memory module telemetry and local process telemetry files. Restricted to live installation superadmins.',
      responses: [
        { status: 200, description: 'Module telemetry cleared', schema: moduleTelemetryClearResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 403, description: 'Forbidden (installation superadmin required, development mode only)', schema: configErrorSchema },
      ],
    },
  },
}
