import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { EXAMPLE_TODO_SUMMARY_SERVICE } from '../../../di'
import type { TodoSummaryService } from '../../../lib/todoSummaryCache'
import { mapExampleScopeError, resolveExampleRequestScope } from '../../_orgScope'
import { exampleErrorSchema, exampleTag } from '../../openapi'

const logger = createLogger('example').child({ component: 'todo-summary-route' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['example.todos.view'] },
}

/**
 * Read side of the module-owned Todo cache.
 *
 * The scope comes from the session, never from the query string: a caller-supplied
 * tenant or organization would become part of the cache key and let one caller both
 * populate and read another scope's entry.
 */
export async function GET(request: Request) {
  try {
    const auth = await getAuthFromRequest(request)
    if (!auth?.sub || !auth.tenantId) return Response.json({ error: 'Unauthorized' }, { status: 401 })

    const container = await createRequestContainer()
    const resolvedScope = await resolveExampleRequestScope({
      container,
      auth,
      request,
      allowAllOrganizations: false,
    })
    if (!resolvedScope.organizationId) {
      return Response.json({ error: 'Organization scope required' }, { status: 400 })
    }

    const service = container.resolve<TodoSummaryService>(EXAMPLE_TODO_SUMMARY_SERVICE)
    const { summary, cacheHit } = await service.read({
      tenantId: resolvedScope.tenantId,
      organizationId: resolvedScope.organizationId,
    })

    return Response.json({
      total: summary.total,
      done: summary.done,
      open: summary.open,
      cacheHit,
    })
  } catch (error) {
    const scopeResponse = await mapExampleScopeError(error)
    if (scopeResponse) return scopeResponse
    logger.error('Failed to resolve todo summary', { err: error })
    return Response.json({ error: 'Internal server error' }, { status: 500 })
  }
}

const todoSummaryResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  open: z.number().int().nonnegative(),
  cacheHit: z.boolean(),
})

const todoSummaryGetDoc: OpenApiMethodDoc = {
  summary: 'Todo count summary for the current scope',
  description:
    'Cache-aside aggregate of todo counts for the session tenant and organization. `cacheHit` reports whether the response was served from the module cache.',
  tags: [exampleTag],
  responses: [
    { status: 200, description: 'Scoped todo counts.', schema: todoSummaryResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Organization scope required', schema: exampleErrorSchema },
    { status: 401, description: 'Authentication required', schema: exampleErrorSchema },
    { status: 403, description: 'Organization scope forbidden', schema: exampleErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: exampleErrorSchema },
    { status: 500, description: 'Unexpected server error', schema: exampleErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: exampleTag,
  summary: 'Example todo summary',
  methods: {
    GET: todoSummaryGetDoc,
  },
}
