import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  resolvePrivacyPortalRequest,
} from '../../../../lib/access'
import { privacyErrorSchema, privacyPortalReceiptSchema } from '../../../../lib/apiSchemas'
import type { PrivacyRequestService } from '../../../../lib/requestService'
import { serializePortalReceipt } from '../../../../lib/serialize'

export const metadata = {
  GET: { requireCustomerAuth: true, requireCustomerFeatures: ['portal.privacy_requests.submit'] },
}

export async function GET(req: Request, context: { params: Promise<{ receipt: string }> }) {
  const resolved = await resolvePrivacyPortalRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const { receipt } = await context.params

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const row = await service.getPortalRequestByReceipt({
      tenantId: ctx.customerAuth.tenantId,
      organizationId: ctx.customerAuth.orgId,
      customerUserId: ctx.customerAuth.sub,
      receipt: receipt.trim(),
    })
    if (!row) {
      return privacyApiError('not_found', 404)
    }
    return jsonNoStore(serializePortalReceipt(row))
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests (Portal)',
  summary: 'Customer portal privacy receipt lookup',
  methods: {
    GET: {
      summary: 'Read coarse status of the signed-in customer own removal receipt',
      responses: [{ status: 200, description: 'Portal receipt status', schema: privacyPortalReceiptSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing portal.privacy_requests.submit', schema: privacyErrorSchema },
        { status: 404, description: 'Unknown or foreign receipt', schema: privacyErrorSchema },
      ],
    },
  },
}
