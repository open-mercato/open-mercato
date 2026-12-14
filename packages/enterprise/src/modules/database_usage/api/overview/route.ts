import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { z } from 'zod'
import {
  authorizeDatabaseUsageRequest,
  buildDatabaseUsageAuthErrorResponse,
  buildDatabaseUsageJsonResponse,
} from '../../lib/authorization'
import {
  isDatabaseUsageUnavailableError,
  type DatabaseUsageService,
} from '../../lib/snapshotService'
import { overviewQuerySchema } from '../../lib/types'

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['database_usage.view'],
  },
}

export async function GET(req: Request) {
  const authResult = await authorizeDatabaseUsageRequest(req, ['database_usage.view'])
  if (!authResult.ok) {
    return buildDatabaseUsageAuthErrorResponse(authResult)
  }

  const url = new URL(req.url)
  const parsed = overviewQuerySchema.safeParse({
    metric: url.searchParams.get('metric') ?? undefined,
    q: url.searchParams.get('q') ?? undefined,
    module: url.searchParams.get('module') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })
  if (!parsed.success) {
    return buildDatabaseUsageJsonResponse(
      { error: 'Invalid query parameters', details: parsed.error.flatten().fieldErrors },
      { status: 400 },
    )
  }

  try {
    const service = authResult.container.resolve<DatabaseUsageService>('databaseUsageService')
    const overview = await service.getOverview(parsed.data)
    return buildDatabaseUsageJsonResponse(overview, { status: 200 })
  } catch (error) {
    if (isDatabaseUsageUnavailableError(error)) {
      return buildDatabaseUsageJsonResponse(
        { error: 'Database usage snapshot is currently unavailable.' },
        { status: 503 },
      )
    }
    return buildDatabaseUsageJsonResponse(
      { error: 'Failed to load database usage overview.' },
      { status: 503 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Get installation-wide database usage overview',
  description:
    'Returns cached or freshly collected PostgreSQL storage and row-estimate summaries across enabled modules for installation superadmins. API keys are accepted only when bound to a live installation superadmin, not organization-restricted, and both the key and its owner hold the route feature plus database_usage.automation.',
  methods: {
    GET: {
      summary: 'Get database usage overview',
      query: overviewQuerySchema,
      responses: [
        { status: 200, description: 'Database usage overview', schema: z.record(z.string(), z.unknown()) },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters' },
        { status: 401, description: 'Authentication required' },
        { status: 403, description: 'Installation superadmin access required (API keys also need database_usage.automation)' },
        { status: 404, description: 'Enterprise module disabled' },
        { status: 503, description: 'No usable snapshot available' },
      ],
    },
  },
}
