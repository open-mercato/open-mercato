import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { checkMcpHealth } from '../../lib/mcp-health'

const logger = createLogger('ai_assistant')

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'AI assistant health check',
  methods: {
    GET: { summary: 'Check MCP and search service connection status' },
  },
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['ai_assistant.view'] },
}

type SearchHealth = {
  available: boolean
  driver: string | null
  url: string | null
}

async function checkSearchHealth(meilisearchHost: string | null): Promise<SearchHealth> {
  let container: Awaited<ReturnType<typeof createRequestContainer>> | null = null
  try {
    container = await createRequestContainer()
    const searchService = container.resolve<{
      isStrategyAvailable: (strategy: string) => Promise<boolean> | boolean
    }>('searchService')
    const available = Boolean(await searchService.isStrategyAvailable('fulltext'))
    return {
      available,
      driver: available ? 'meilisearch' : null,
      url: meilisearchHost,
    }
  } catch {
    return {
      available: false,
      driver: null,
      url: meilisearchHost,
    }
  } finally {
    if (container && typeof container.dispose === 'function') {
      await container.dispose().catch(() => undefined)
    }
  }
}

/**
 * GET /api/ai_assistant/health
 *
 * Returns MCP server and search service connection status.
 */
export async function GET(req: NextRequest, ctx?: { auth?: AuthContext | null }) {
  const auth = ctx && 'auth' in ctx ? ctx.auth : await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const mcpUrl =
      process.env.MCP_URL?.trim() || `http://localhost:${process.env.MCP_DEV_PORT?.trim() || '3001'}`
    const meilisearchHost = process.env.MEILISEARCH_HOST?.trim() || null
    const [mcpHealth, search] = await Promise.all([
      checkMcpHealth(mcpUrl),
      checkSearchHealth(meilisearchHost),
    ])

    return NextResponse.json({
      status: 'ok',
      healthy: true,
      mcpUrl,
      mcpHealth,
      search,
    })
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
