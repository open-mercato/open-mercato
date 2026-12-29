import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { checkMcpHealth } from '../../lib/mcp-health'
import { reportAiAssistantError } from '../../lib/report-ai-assistant-error'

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
    const searchService = tryResolve<{
      isStrategyAvailable: (strategy: string) => Promise<boolean> | boolean
    }>(container, 'searchService')
    if (!searchService) {
      return {
        available: false,
        driver: null,
        url: meilisearchHost,
      }
    }
    const available = Boolean(await searchService.isStrategyAvailable('fulltext'))
    return {
      available,
      driver: available ? 'meilisearch' : null,
      url: meilisearchHost,
    }
  } catch (error) {
    logger.warn('AI Health — Search health check failed', { err: error })
    reportAiAssistantError(error, 'ai_assistant.health_search_failed')
    return {
      available: false,
      driver: null,
      url: meilisearchHost,
    }
  } finally {
    if (container && typeof container.dispose === 'function') {
      try {
        await container.dispose()
      } catch (disposeError) {
        logger.warn('AI Health — Failed to dispose request container', { err: disposeError })
        reportAiAssistantError(disposeError, 'ai_assistant.health_container_dispose_failed')
      }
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
      mcpHealth: { healthy: mcpHealth.healthy, tools: mcpHealth.tools },
      search: { available: search.available, driver: search.driver },
    })
  } catch (error) {
    logger.error('AI Health — Error', { err: error })
    const { translate } = await resolveTranslations()
    return toRouteErrorResponse(error, {
      request: req,
      module: 'ai_assistant',
      code: 'ai_assistant.health_failed',
      translate,
      body: (message) => ({ error: translate('ai_assistant.errors.healthCheckFailed'), message }),
    })
  }
}
