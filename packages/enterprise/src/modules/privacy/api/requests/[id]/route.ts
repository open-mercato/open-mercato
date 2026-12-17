import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  handlePrivacyRouteError,
  jsonNoStore,
  resolvePrivacyStaffRequest,
} from '../../../lib/access'
import { privacyDetailSchema, privacyErrorSchema } from '../../../lib/apiSchemas'
import type { PrivacyRequestService } from '../../../lib/requestService'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['privacy.requests.view'] },
}

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  const resolved = await resolvePrivacyStaffRequest(req, ['privacy.requests.view'])
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const { id } = await context.params

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const detail = await service.getStaffRequestDetail(ctx.actor, id)
    const capabilities = await service.getDataExitCapabilities({
      tenantId: detail.tenantId,
      organizationId: detail.organizationId,
    })
    return jsonNoStore({ ...detail, dataExitCapabilities: capabilities })
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Privacy request detail',
  methods: {
    GET: {
      summary: 'Read a scoped privacy request case and linked run status',
      responses: [{ status: 200, description: 'Scoped privacy request detail', schema: privacyDetailSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Forbidden', schema: privacyErrorSchema },
        { status: 404, description: 'Not found', schema: privacyErrorSchema },
      ],
    },
  },
}
