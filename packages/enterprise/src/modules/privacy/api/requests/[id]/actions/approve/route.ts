import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { DATA_EXIT_ERASURE_APPROVE_FEATURE } from '../../../../../../../lib/data-exit-subject-contract'
import { privacyActionApproveSchema } from '../../../../../data/validators'
import {
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  readStrictJsonBody,
  resolvePrivacyStaffRequest,
  resolveRequestGuardScope,
  runPrivacyGuards,
} from '../../../../../lib/access'
import { privacyDetailSchema, privacyErrorSchema } from '../../../../../lib/apiSchemas'
import type { PrivacyRequestService } from '../../../../../lib/requestService'

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: ['privacy.requests.view', DATA_EXIT_ERASURE_APPROVE_FEATURE],
  },
}

export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  const resolved = await resolvePrivacyStaffRequest(req, [
    'privacy.requests.view',
    DATA_EXIT_ERASURE_APPROVE_FEATURE,
  ])
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  if (
    ctx.auth.isApiKey ||
    ctx.actor.isApiKey ||
    Boolean(ctx.auth.keyId) ||
    ctx.auth.sub.trim().toLowerCase().startsWith('api_key:')
  ) {
    return privacyApiError('approval_forbidden', 403)
  }
  const { id } = await context.params

  const jsonBody = await readStrictJsonBody(req)
  if (!jsonBody.ok) return jsonBody.response
  const parsed = privacyActionApproveSchema.safeParse(jsonBody.body)
  if (!parsed.success) {
    return privacyApiError('validation_failed', 422, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const guardScope = await resolveRequestGuardScope(ctx, id)
  const guard = await runPrivacyGuards(ctx, req, {
    resourceId: id,
    operation: 'update',
    tenantId: guardScope.tenantId,
    organizationId: guardScope.organizationId,
    payload: { runId: parsed.data.runId, stage: 'approve' },
  })
  if (!guard.ok) return guard.response

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const detail = await service.approveLinkedRun({
      actor: ctx.actor,
      requestId: id,
      runId: parsed.data.runId,
      approvalProof: parsed.data.approvalProof,
    })
    await guard.afterSuccess()
    return jsonNoStore(detail)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Approve linked Data Exit erasure run',
  methods: {
    POST: {
      summary: 'Delegate independent Data Exit approval for the referenced linked run',
      requestBody: { contentType: 'application/json', schema: privacyActionApproveSchema },
      responses: [{ status: 200, description: 'Updated privacy request detail', schema: privacyDetailSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing approval permission, self-approval denied, API-key approver forbidden, or unknown requester', schema: privacyErrorSchema },
        { status: 404, description: 'Not found', schema: privacyErrorSchema },
        { status: 422, description: 'Invalid run reference or approval proof', schema: privacyErrorSchema },
        { status: 503, description: 'Data Exit erasure runner unavailable', schema: privacyErrorSchema },
      ],
    },
  },
}
