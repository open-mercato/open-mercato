import { z } from 'zod'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { DATA_EXIT_ACTION_REQUIRED_FEATURE } from '../../../../../../../lib/data-exit-subject-contract'
import { privacyActionReviewSchema } from '../../../../../data/validators'
import {
  actorHasFeature,
  executePrivacyCommand,
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  readExpectedUpdatedAt,
  resolvePrivacyStaffRequest,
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

  const parsed = privacyActionReviewSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return privacyApiError('validation_failed', 422, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const requiredModeFeature = DATA_EXIT_ACTION_REQUIRED_FEATURE[parsed.data.action]
  if (!actorHasFeature(ctx.actor, requiredModeFeature)) {
    return privacyApiError('forbidden', 403, { missingFeature: requiredModeFeature })
  }

  const guard = await runPrivacyGuards(ctx, req, {
    resourceId: id,
    operation: 'update',
    tenantId: ctx.actor.tenantId ?? '',
    organizationId: ctx.actor.organizationId ?? null,
    payload: { action: parsed.data.action, stage: 'review' },
  })
  if (!guard.ok) return guard.response

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const input = {
      actor: ctx.actor,
      requestId: id,
      action: parsed.data.action,
      planReference: parsed.data.planReference,
      expectedUpdatedAt: readExpectedUpdatedAt(req),
    }
    const result = await executePrivacyCommand(ctx, 'privacy.requests.review_action', input, () =>
      service.reviewAction(input),
    )
    await guard.afterSuccess()
    return jsonNoStore(result)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

const reviewResponseSchema = z.object({
  attemptId: z.string().uuid(),
  reviewToken: z.string(),
  phrase: z.string(),
  expiresAt: z.string(),
  requiresIndependentApproval: z.boolean(),
  requestVersion: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Record first explicit confirmation for a privacy request action',
  methods: {
    POST: {
      summary: 'Confirm reviewed plan and issue bounded reviewToken + action phrase',
      requestBody: { contentType: 'application/json', schema: privacyActionReviewSchema },
      responses: [{ status: 200, description: 'Review confirmation token', schema: reviewResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing execute or mode feature', schema: privacyErrorSchema },
        { status: 404, description: 'Not found', schema: privacyErrorSchema },
        { status: 409, description: 'Version or active-action conflict', schema: privacyErrorSchema },
        { status: 422, description: 'Validation or plan blockers', schema: privacyErrorSchema },
      ],
    },
  },
}
