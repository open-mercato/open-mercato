import { NextResponse } from 'next/server'
import { z } from 'zod'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitErasureApproveSchema, dataExitRunIdSchema } from '../../../../data/validators'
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
import { createDataExitSubjectErasureService, ErasureBlockedError } from '../../../../lib/subjectErasureService'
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

  const parsed = dataExitErasureApproveSchema.safeParse(await readJsonSafe(req, {}))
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
    payload: { action: 'approve', runId: run.id, kind: run.kind },
  })
  if (!guarded.ok) return guarded.response

  const service = createDataExitSubjectErasureService({ container: ctx.container, em: ctx.em })
  try {
    const result = await service.approveErasure(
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
      {
        freshPlanHash: parsed.data.freshPlanHash,
        confirmationText: parsed.data.confirmationText,
      },
    )
    await guarded.afterSuccess()
    return NextResponse.json(result, { status: 202 })
  } catch (error) {
    const authErrorResponse = await handleErasureTargetAuthError(error)
    if (authErrorResponse) return authErrorResponse
    if (error instanceof ErasureBlockedError) {
      return apiError('blocked', 422, { errorCode: 'data_exit.erasure.blocked', blockers: error.blockers })
    }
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
      if (error.code === 'plan_stale') return apiError('plan_stale', 409, { errorCode: 'data_exit.erasure.plan_stale' })
      if (error.code === 'not_pending_approval') return apiError('not_pending_approval', 409)
      if (error.code === 'confirmation_mismatch') return apiError('confirmation_mismatch', 422)
    }
    throw error
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Approve pending GDPR subject erasure',
  methods: {
    POST: {
      summary: 'Approve and enqueue a pending GDPR subject erasure run',
      requestBody: { contentType: 'application/json', schema: dataExitErasureApproveSchema },
      responses: [
        {
          status: 202,
          description: 'Erasure approved and queued',
          schema: z.object({ runId: z.string().uuid(), status: z.literal('queued'), progressJobId: z.string().nullable() }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid input', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Self-approval forbidden, API-key approval forbidden, unknown requester, or missing permissions', schema: dataExitErrorSchema },
        { status: 404, description: 'Run not found', schema: dataExitErrorSchema },
        { status: 409, description: 'plan_stale or not_pending_approval', schema: dataExitErrorSchema },
        { status: 410, description: 'Approval expired', schema: dataExitErrorSchema },
        { status: 422, description: 'Blocked or confirmation mismatch', schema: dataExitErrorSchema },
      ],
    },
  },
}
