import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { dataExitEstimateRequestSchema } from '../../data/validators'
import { apiError, authorizeScope, resolveDataExitRequest } from '../../lib/apiContext'
import { dataExitErrorSchema, dataExitEstimateResponseSchema } from '../../lib/apiSchemas'
import { computeDataExitEstimate } from '../../lib/estimateService'

const logger = createLogger('data_exit').child({ component: 'api.estimate' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

export async function POST(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const parsed = dataExitEstimateRequestSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return apiError('validation_failed', 400, { fieldErrors: parsed.error.flatten().fieldErrors })
  const authorized = await authorizeScope(ctx, parsed.data)
  if (!authorized.ok) return authorized.response
  try {
    const result = await computeDataExitEstimate(ctx.container, {
      scope: authorized.scope,
      moduleIds: parsed.data.moduleIds ?? null,
      includeFiles: parsed.data.includeFiles,
      partSizeBytes: parsed.data.partSizeBytes,
    })
    return NextResponse.json(
      parsed.data.profile && parsed.data.profile !== 'standard'
        ? { ...result, profile: parsed.data.profile }
        : result,
    )
  } catch (error) {
    logger.error('Data exit estimate failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.estimate_failed' })
    return apiError('estimate_failed', 500)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Dry-run estimate of a data exit',
  methods: {
    POST: {
      summary: 'Estimate a data exit',
      description:
        'Counts records, files and bytes per module for the requested scope without writing anything. Requires data_exit.view plus the scope feature (export_organization or export_tenant). Counts marked exact=false come from planner statistics.',
      requestBody: { contentType: 'application/json', schema: dataExitEstimateRequestSchema },
      responses: [{ status: 200, description: 'Per-module estimate', schema: dataExitEstimateResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid input or no tenant context', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing scope feature or organization access', schema: dataExitErrorSchema },
        { status: 404, description: 'Organization not found in the tenant', schema: dataExitErrorSchema },
      ],
    },
  },
}
