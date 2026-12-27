<<<<<<< HEAD
=======
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { handleOpenCodeHealth } from '../../lib/opencode-handlers'

const logger = createLogger('ai_assistant')

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'AI assistant health check',
  methods: {
    GET: { summary: 'Check OpenCode and MCP connection status' },
  },
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['ai_assistant.view'] },
}

/**
 * GET /api/ai_assistant/health
 *
 * Returns OpenCode and MCP connection status.
 */
export async function GET(req: NextRequest) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const health = await handleOpenCodeHealth()
    return NextResponse.json({
      status: health.status,
      opencode: health.opencode ? { healthy: health.opencode.healthy } : undefined,
      mcp: Object.fromEntries(Object.entries(health.mcp ?? {}).map(([name, value]) => [name, { status: value.status }])),
      mcpHealth: health.mcpHealth ? { healthy: health.mcpHealth.healthy, tools: health.mcpHealth.tools } : undefined,
      search: health.search ? { available: health.search.available, driver: health.search.driver } : undefined,
    })
  } catch (error) {
    logger.error('AI Health — Error', { err: error })
<<<<<<< HEAD
    return NextResponse.json(
      { error: 'Failed to check health', message: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    )
=======
    const { translate } = await resolveTranslations()
    return toRouteErrorResponse(error, {
      request: req,
      module: 'ai_assistant',
      code: 'ai_assistant.health_failed',
      translate,
      body: (message) => ({ error: translate('ai_assistant.errors.healthCheckFailed'), message }),
    })
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  }
}
