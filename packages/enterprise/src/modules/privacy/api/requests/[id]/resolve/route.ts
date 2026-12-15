import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyResolveSubjectsSchema } from '../../../../data/validators'
import {
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  readStrictJsonBody,
  resolvePrivacyStaffRequest,
} from '../../../../lib/access'
import { privacyErrorSchema, privacyResolveResponseSchema } from '../../../../lib/apiSchemas'
import type { PrivacyRequestService } from '../../../../lib/requestService'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['privacy.requests.review'] },
}

export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  const resolved = await resolvePrivacyStaffRequest(req, ['privacy.requests.review'])
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const { id } = await context.params

  const jsonBody = await readStrictJsonBody(req)
  if (!jsonBody.ok) return jsonBody.response
  const parsed = privacyResolveSubjectsSchema.safeParse(jsonBody.body)
  if (!parsed.success) {
    return privacyApiError('validation_failed', 422, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const result = await service.resolveSubjectsForRequest(ctx.actor, id, parsed.data.identifiers)
    return jsonNoStore(result)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Resolve candidate subjects for a privacy request',
  methods: {
    POST: {
      summary: 'Resolve scoped subject candidates through Data Exit',
      requestBody: { contentType: 'application/json', schema: privacyResolveSubjectsSchema },
      responses: [{ status: 200, description: 'Resolved candidates', schema: privacyResolveResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Forbidden', schema: privacyErrorSchema },
        { status: 404, description: 'Not found', schema: privacyErrorSchema },
        { status: 422, description: 'Validation failed', schema: privacyErrorSchema },
        { status: 503, description: 'Data Exit unavailable', schema: privacyErrorSchema },
      ],
    },
  },
}
