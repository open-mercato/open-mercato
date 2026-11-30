import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { z } from 'zod'
import {
  authorizeDatabaseUsageRequest,
  buildDatabaseUsageAuthErrorResponse,
  buildDatabaseUsageJsonResponse,
} from '../../../lib/authorization'
import {
  DatabaseUsageUnavailableError,
  type DatabaseUsageService,
} from '../../../lib/snapshotService'
import { entityIdParamSchema } from '../../../lib/types'

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['database_usage.view'],
  },
}

export async function GET(
  req: Request,
  context: { params?: { id?: string } | Promise<{ id?: string }> } = {},
) {
  const authResult = await authorizeDatabaseUsageRequest(req, ['database_usage.view'])
  if (!authResult.ok) {
    return buildDatabaseUsageAuthErrorResponse(authResult)
  }

  const resolvedParams = context.params ? await context.params : {}
  const parsedId = entityIdParamSchema.safeParse(resolvedParams.id ?? '')
  if (!parsedId.success) {
    return buildDatabaseUsageJsonResponse({ error: 'Entity not found' }, { status: 404 })
  }

  try {
    const service = authResult.container.resolve<DatabaseUsageService>('databaseUsageService')
    const detail = await service.getEntityDetail(parsedId.data)
    if (!detail) {
      return buildDatabaseUsageJsonResponse({ error: 'Entity not found' }, { status: 404 })
    }
    return buildDatabaseUsageJsonResponse(detail, { status: 200 })
  } catch (error) {
    if (error instanceof DatabaseUsageUnavailableError) {
      return buildDatabaseUsageJsonResponse(
        { error: 'Database usage snapshot is currently unavailable.' },
        { status: 503 },
      )
    }
    return buildDatabaseUsageJsonResponse(
      { error: 'Failed to load entity database usage details.' },
      { status: 503 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Get entity database usage details',
  description:
    'Returns storage breakdown, row-estimate metadata, and owning-module retention guidance for one opaque entity identifier from the current snapshot.',
  methods: {
    GET: {
      summary: 'Get entity database usage detail',
      pathParams: z.object({ id: entityIdParamSchema }),
      responses: [
        { status: 200, description: 'Entity database usage detail', schema: z.record(z.string(), z.unknown()) },
      ],
      errors: [
        { status: 401, description: 'Authentication required' },
        { status: 403, description: 'Installation superadmin access required' },
        { status: 404, description: 'Entity or module not found' },
        { status: 503, description: 'No usable snapshot available' },
      ],
    },
  },
}
