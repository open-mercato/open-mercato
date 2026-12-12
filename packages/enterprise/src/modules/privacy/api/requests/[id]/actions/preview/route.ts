import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { DATA_EXIT_ACTION_REQUIRED_FEATURE } from '../../../../../../../lib/data-exit-subject-contract'
import { privacyActionPreviewSchema } from '../../../../../data/validators'
import {
  actorHasFeature,
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  readStrictJsonBody,
  resolvePrivacyStaffRequest,
} from '../../../../../lib/access'
import { privacyErrorSchema, privacyPreviewResponseSchema } from '../../../../../lib/apiSchemas'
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
  const parsed = privacyActionPreviewSchema.safeParse(jsonBody.body)
  if (!parsed.success) {
    return privacyApiError('validation_failed', 422, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const requiredModeFeature = DATA_EXIT_ACTION_REQUIRED_FEATURE[parsed.data.action]
  if (!actorHasFeature(ctx.actor, requiredModeFeature)) {
    return privacyApiError('forbidden', 403, { missingFeature: requiredModeFeature })
  }

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const preview = await service.previewAction({
      actor: ctx.actor,
      requestId: id,
      action: parsed.data.action,
    })
    return jsonNoStore(preview)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Preview Data Exit impact for a privacy request action',
  methods: {
    POST: {
      summary: 'Compute scoped Data Exit preview, retained categories, blockers, and plan reference',
      requestBody: { contentType: 'application/json', schema: privacyActionPreviewSchema },
      responses: [{ status: 200, description: 'Scoped action preview', schema: privacyPreviewResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing execute or runner mode feature', schema: privacyErrorSchema },
        { status: 404, description: 'Not found', schema: privacyErrorSchema },
        { status: 409, description: 'Frozen or already applied conflict', schema: privacyErrorSchema },
        { status: 422, description: 'Subject unverified or action not allowed', schema: privacyErrorSchema },
        { status: 503, description: 'Data Exit unavailable', schema: privacyErrorSchema },
      ],
    },
  },
}
