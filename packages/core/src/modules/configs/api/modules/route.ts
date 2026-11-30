import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { buildModuleInventory } from '../../lib/module-inventory'
import { configErrorSchema, configsTag, modulesResponseSchema } from '../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['configs.system_status.view'] },
} as const

export async function GET(request: Request) {
  const auth = await getAuthFromRequest(request)
  if (!auth?.sub) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  return NextResponse.json(buildModuleInventory(getModules()), {
    headers: { 'Cache-Control': 'private, no-store' },
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: configsTag,
  summary: 'Enabled modules',
  methods: {
    GET: {
      summary: 'List enabled modules and inactive optional capabilities',
      responses: [
        { status: 200, description: 'Deployment module inventory', schema: modulesResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 403, description: 'Forbidden', schema: configErrorSchema },
      ],
    },
  },
}
