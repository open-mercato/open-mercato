import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyActionConfirmSchema } from '../../../../../data/validators'
import {
  executePrivacyCommand,
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  readExpectedUpdatedAt,
  readStrictJsonBody,
  resolvePrivacyStaffRequest,
  resolveRequestGuardScope,
  runPrivacyGuards,
} from '../../../../../lib/access'
import { privacyErrorSchema } from '../../../../../lib/apiSchemas'
import type { PrivacyRequestService } from '../../../../../lib/requestService'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['privacy.requests.execute'] },
}

export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  const resolved = await resolvePrivacyStaffRequest(req, ['privacy.requests.execute'])
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const { id } = await context.params

  const jsonBody = await readStrictJsonBody(req)
  if (!jsonBody.ok) return jsonBody.response
  const parsed = privacyActionConfirmSchema.safeParse(jsonBody.body)
  if (!parsed.success) {
    return privacyApiError('validation_failed', 422, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const guardScope = await resolveRequestGuardScope(ctx, id)
  const guard = await runPrivacyGuards(ctx, req, {
    resourceId: id,
    operation: 'update',
    tenantId: guardScope.tenantId,
    organizationId: guardScope.organizationId,
    payload: { stage: 'confirm' },
  })
  if (!guard.ok) return guard.response

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const input = {
      actor: ctx.actor,
      requestId: id,
      reviewToken: parsed.data.reviewToken,
      confirmation: parsed.data.confirmation,
      expectedUpdatedAt: readExpectedUpdatedAt(req),
    }
    const result = await executePrivacyCommand(ctx, 'privacy.requests.confirm_action', input, () =>
      service.confirmAction(input),
    )
    await guard.afterSuccess()
    return jsonNoStore(
      {
        attemptId: result.attemptId,
        runId: result.runId,
        status: result.status,
        linkedRunStatus: result.linkedRunStatus,
      },
      202,
    )
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

const confirmResponseSchema = z.object({
  attemptId: z.string().uuid(),
  runId: z.string().uuid().nullable(),
  status: z.string(),
  linkedRunStatus: z.string().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Final confirmation and Data Exit handoff',
  methods: {
    POST: {
      summary: 'Consume reviewToken with action-specific confirmation phrase and dispatch Data Exit run',
      requestBody: { contentType: 'application/json', schema: privacyActionConfirmSchema },
      responses: [{ status: 202, description: 'Dispatch accepted', schema: confirmResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing execute or mode feature', schema: privacyErrorSchema },
        { status: 404, description: 'Not found', schema: privacyErrorSchema },
        { status: 409, description: 'Token, version, scope, or active-attempt conflict', schema: privacyErrorSchema },
        { status: 422, description: 'Phrase mismatch or validation failed', schema: privacyErrorSchema },
        { status: 503, description: 'Data Exit unavailable', schema: privacyErrorSchema },
      ],
    },
  },
}
