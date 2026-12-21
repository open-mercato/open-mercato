import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  handlePrivacyRouteError,
  jsonNoStore,
  resolvePrivacyStaffRequest,
} from '../../../../lib/access'
import { privacyErrorSchema, privacyEvidenceSchema } from '../../../../lib/apiSchemas'
import type { PrivacyRequestService } from '../../../../lib/requestService'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['privacy.requests.view', 'privacy.requests.evidence.view'] },
}

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  const resolved = await resolvePrivacyStaffRequest(req, ['privacy.requests.view', 'privacy.requests.evidence.view'])
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const { id } = await context.params

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const evidence = await service.getRestrictedEvidence(ctx.actor, id)
    return jsonNoStore(evidence)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Restricted privacy request intake evidence',
  methods: {
    GET: {
      summary: 'Read audited restricted intake evidence for a privacy request',
      responses: [{ status: 200, description: 'Restricted intake evidence', schema: privacyEvidenceSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing privacy.requests.evidence.view', schema: privacyErrorSchema },
        { status: 404, description: 'Not found', schema: privacyErrorSchema },
      ],
    },
  },
}
