import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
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
    return NextResponse.json(health)
  } catch (error) {
    logger.error('AI Health — Error', { err: error })
    return toRouteErrorResponse(error, {
      request: req,
      module: 'ai_assistant',
      code: 'ai_assistant.health_failed',
      body: (message) => ({ error: 'Failed to check health', message }),
    })
  }
}
