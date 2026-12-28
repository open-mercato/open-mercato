import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitRunIdSchema } from '../../../../data/validators'
import {
  apiError,
  handleErasureTargetAuthError,
  hasScopeFeatures,
  isApiKeyAuth,
  loadAccessibleRun,
  requiredFeaturesForErasureMode,
  resolveDataExitRequest,
} from '../../../../lib/apiContext'
import { dataExitErasurePreviewResponseSchema, dataExitErrorSchema } from '../../../../lib/apiSchemas'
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

  const service = createDataExitSubjectErasureService({ container: ctx.container, em: ctx.em })
  try {
    const preview = await service.approvalPreview(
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
    )
    return NextResponse.json(preview)
  } catch (error) {
    const authErrorResponse = await handleErasureTargetAuthError(error)
    if (authErrorResponse) return authErrorResponse
    if (error instanceof DataExitError) {
      if (error.code === 'api_key_approval_forbidden') {
        return apiError('api_key_approval_forbidden', 403, { errorCode: 'data_exit.erasure.api_key_approval_forbidden' })
      }
      if (error.code === 'approval_requester_unknown') {
        return apiError('approval_requester_unknown', 403, { errorCode: 'data_exit.erasure.approval_requester_unknown' })
      }
      if (error.code === 'self_approval_forbidden') {
        return apiError('self_approval_forbidden', 403, { errorCode: 'data_exit.erasure.self_approval_forbidden' })
      }
      if (error.code === 'approval_expired') return apiError('approval_expired', 410)
      if (error.code === 'not_pending_approval') return apiError('not_pending_approval', 409)
      if (error.code === 'not_found') return apiError('not_found', 404)
    }
    throw error
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Fresh approval preview for a pending erasure run',
  methods: {
    POST: {
      summary: 'Generate a fresh approver-bound impact preview for a pending erasure run',
      description:
        'Loads the sealed target from the stored run without echoing lookup values, computes a fresh dry-run impact preview, and returns an approver-bound freshPlanHash.',
      responses: [{ status: 200, description: 'Fresh approval preview', schema: dataExitErasurePreviewResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Self-approval forbidden, API-key approval forbidden, unknown requester, or missing mode/approval feature', schema: dataExitErrorSchema },
        { status: 404, description: 'Run not found', schema: dataExitErrorSchema },
        { status: 409, description: 'Run not pending approval', schema: dataExitErrorSchema },
        { status: 410, description: 'Approval window expired', schema: dataExitErrorSchema },
      ],
    },
  },
}
