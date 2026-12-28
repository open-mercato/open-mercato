import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitRunIdSchema } from '../../../../data/validators'
import {
  apiError,
  authorizeRunAction,
  handleErasureTargetAuthError,
  isApiKeyAuth,
  loadAccessibleRun,
  resolveDataExitRequest,
  runDataExitGuards,
} from '../../../../lib/apiContext'
import { dataExitErrorSchema } from '../../../../lib/apiSchemas'
import { isErasureRunKind } from '../../../../lib/constants'
import { createDataExitSubjectErasureService, ErasureBlockedError } from '../../../../lib/subjectErasureService'
import { DataExitError } from '../../../../lib/tableJsonExporter'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

type RouteContext = { params: Promise<{ id: string }> }

export async function POST(req: Request, route: RouteContext) {
  const { id } = await route.params
  if (!dataExitRunIdSchema.safeParse(id).success) return apiError('not_found', 404)
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const run = await loadAccessibleRun(ctx, id)
  if (!run || !isErasureRunKind(run.kind)) return apiError('not_found', 404)

  if (!(await authorizeRunAction(ctx, run, 'retry'))) {
    return apiError('erasure_forbidden', 403)
  }

  const guarded = await runDataExitGuards(ctx, req, {
    resourceId: run.id,
    operation: 'update',
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    payload: { action: 'retry', runId: run.id, kind: run.kind },
  })
  if (!guarded.ok) return guarded.response

  const service = createDataExitSubjectErasureService({ container: ctx.container, em: ctx.em })
  try {
    const result = await service.retryErasure(
      {
        actorUserId: ctx.auth.sub,
        isApiKey: isApiKeyAuth(ctx.auth),
        actorTenantId: ctx.auth.tenantId ?? null,
        actorOrganizationId: ctx.auth.orgId ?? null,
        allowedOrganizationIds: ctx.access.allowedOrganizationIds,
        tenantId: run.tenantId,
        organizationId: run.organizationId ?? null,
        via: 'api',
      },
      run,
    )
    await guarded.afterSuccess()
    return NextResponse.json(result, { status: 202 })
  } catch (error) {
    const authErrorResponse = await handleErasureTargetAuthError(error)
    if (authErrorResponse) return authErrorResponse
    if (error instanceof ErasureBlockedError) {
      return apiError('blocked', 422, {
        errorCode: 'data_exit.erasure.blocked',
        blockers: error.blockers,
      })
    }
    if (error instanceof DataExitError && error.code === 'already_in_progress') {
      return apiError('already_in_progress', 409, { errorCode: 'data_exit.erasure.already_in_progress' })
    }
    if (error instanceof DataExitError && error.code === 'not_retryable') {
      return apiError('not_retryable', 409)
    }
    throw error
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Retry incomplete GDPR subject erasure',
  methods: {
    POST: {
      summary: 'Retry failed, incomplete, and unblocked drivers for an erasure run',
      responses: [
        {
          status: 202,
          description: 'Retry queued',
          schema: z.object({ runId: z.string().uuid(), status: z.literal('queued'), progressJobId: z.string().nullable() }),
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing mode feature or scope', schema: dataExitErrorSchema },
        { status: 404, description: 'Run not found', schema: dataExitErrorSchema },
        { status: 409, description: 'Run is not retryable or another active erasure overlaps', schema: dataExitErrorSchema },
      ],
    },
  },
}
