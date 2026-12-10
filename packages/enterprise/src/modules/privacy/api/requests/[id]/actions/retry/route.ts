import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyActionRetrySchema } from '../../../../../data/validators'
import {
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  resolvePrivacyStaffRequest,
  runPrivacyGuards,
} from '../../../../../lib/access'
import { privacyDetailSchema, privacyErrorSchema } from '../../../../../lib/apiSchemas'
import type { PrivacyRequestService } from '../../../../../lib/requestService'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['privacy.requests.execute'] },
}

export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  const resolved = await resolvePrivacyStaffRequest(req, ['privacy.requests.execute'])
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const { id } = await context.params

  const parsed = privacyActionRetrySchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return privacyApiError('validation_failed', 422, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const guard = await runPrivacyGuards(ctx, req, {
    resourceId: id,
    operation: 'update',
    tenantId: ctx.actor.tenantId ?? '',
    organizationId: ctx.actor.organizationId ?? null,
    payload: { stage: 'retry', runId: parsed.data.runId ?? null },
  })
  if (!guard.ok) return guard.response

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const detail = await service.retryLinkedRun({
      actor: ctx.actor,
      requestId: id,
      runId: parsed.data.runId,
    })
    await guard.afterSuccess()
    return jsonNoStore(detail)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Retry an incomplete linked Data Exit run',
  methods: {
    POST: {
      summary: 'Delegate retry for an incomplete linked Data Exit run',
      requestBody: { contentType: 'application/json', schema: privacyActionRetrySchema },
      responses: [{ status: 200, description: 'Updated privacy request detail', schema: privacyDetailSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Forbidden', schema: privacyErrorSchema },
        { status: 404, description: 'Not found', schema: privacyErrorSchema },
        { status: 422, description: 'Retry unavailable', schema: privacyErrorSchema },
      ],
    },
  },
}
