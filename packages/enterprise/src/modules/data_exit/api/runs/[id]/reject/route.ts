import { NextResponse } from 'next/server'
import { z } from 'zod'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitErasureRejectSchema, dataExitRunIdSchema } from '../../../../data/validators'
import {
  apiError,
  handleErasureTargetAuthError,
  hasScopeFeatures,
  isApiKeyAuth,
  loadAccessibleRun,
  requiredFeaturesForErasureMode,
  resolveDataExitRequest,
  runDataExitGuards,
} from '../../../../lib/apiContext'
import { dataExitErrorSchema } from '../../../../lib/apiSchemas'
import { isErasureRunKind } from '../../../../lib/constants'
import { createDataExitSubjectErasureService } from '../../../../lib/subjectErasureService'
import { DataExitError } from '../../../../lib/tableJsonExporter'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.subject_erasure_approve'] },
}

type RouteContext = { params: Promise<{ id: string }> }

export async function POST(req: Request, route: RouteContext) {
  const { id } = await route.params
  if (!dataExitRunIdSchema.safeParse(id).success) return apiError('not_found', 404)
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  if (isApiKeyAuth(ctx.auth)) {
    return apiError('api_key_approval_forbidden', 403, { errorCode: 'data_exit.erasure.api_key_approval_forbidden' })
  }

  const parsed = dataExitErasureRejectSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return apiError('validation_failed', 400, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const run = await loadAccessibleRun(ctx, id)
  if (!run || !isErasureRunKind(run.kind)) return apiError('not_found', 404)

  const mode = run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
  const required = [
    'data_exit.subject_erasure_approve',
    ...requiredFeaturesForErasureMode(mode, run.erasurePolicy ?? 'strict'),
  ]
  const allowed = await hasScopeFeatures(
    ctx,
    { tenantId: run.tenantId, organizationId: run.organizationId ?? null },
    required,
  )
  if (!allowed) return apiError('erasure_forbidden', 403)

  const guarded = await runDataExitGuards(ctx, req, {
    resourceId: run.id,
    operation: 'update',
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    payload: { action: 'reject', runId: run.id, reasonCode: parsed.data.reasonCode },
  })
  if (!guarded.ok) return guarded.response

  const service = createDataExitSubjectErasureService({ container: ctx.container, em: ctx.em })
  try {
    const result = await service.rejectErasure(
      {
        actorUserId: ctx.auth.sub,
        isApiKey: false,
        actorTenantId: ctx.auth.tenantId ?? null,
        actorOrganizationId: ctx.auth.orgId ?? null,
        allowedOrganizationIds: ctx.access.allowedOrganizationIds,
        tenantId: run.tenantId,
        organizationId: run.organizationId ?? null,
        via: 'api',
      },
      run,
      { reasonCode: parsed.data.reasonCode },
    )
    await guarded.afterSuccess()
    return NextResponse.json(result, { status: 200 })
  } catch (error) {
    const authErrorResponse = await handleErasureTargetAuthError(error)
    if (authErrorResponse) return authErrorResponse
    if (error instanceof DataExitError) {
      if (error.code === 'api_key_approval_forbidden') {
        return apiError('api_key_approval_forbidden', 403, { errorCode: 'data_exit.erasure.api_key_approval_forbidden' })
      }
      if (error.code === 'self_approval_forbidden') {
        return apiError('self_approval_forbidden', 403, { errorCode: 'data_exit.erasure.self_approval_forbidden' })
      }
      if (error.code === 'not_pending_approval') return apiError('not_pending_approval', 409)
    }
    throw error
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Reject pending GDPR subject erasure',
  methods: {
    POST: {
      summary: 'Reject and cancel a pending GDPR subject erasure run',
      requestBody: { contentType: 'application/json', schema: dataExitErasureRejectSchema },
      responses: [
        {
          status: 200,
          description: 'Erasure rejected and cancelled',
          schema: z.object({ runId: z.string().uuid(), status: z.literal('cancelled') }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid input', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Self-rejection forbidden, API-key rejection forbidden, or missing permissions', schema: dataExitErrorSchema },
        { status: 404, description: 'Run not found', schema: dataExitErrorSchema },
        { status: 409, description: 'Run not pending approval', schema: dataExitErrorSchema },
      ],
    },
  },
}
