import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyTenantPurgePreviewBodySchema } from '../../../../data/validators'
import {
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  readStrictJsonBody,
  resolvePrivacyTenantPurgeRequest,
} from '../../../../lib/access'
import {
  privacyErrorSchema,
  privacyTenantPurgePreviewResponseSchema,
} from '../../../../lib/apiSchemas'
import {
  PRIVACY_TENANT_PURGE_FEATURE,
  PRIVACY_TENANT_PURGE_SERVICE_DI_KEY,
} from '../../../../lib/constants'
import type { PrivacyTenantPurgeService } from '../../../../lib/tenantPurgeService'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [PRIVACY_TENANT_PURGE_FEATURE] },
}

export async function POST(req: Request) {
  const jsonBody = await readStrictJsonBody(req)
  if (!jsonBody.ok) return jsonBody.response

  const parsedBody = privacyTenantPurgePreviewBodySchema.safeParse(jsonBody.body)
  if (!parsedBody.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: parsedBody.error.flatten().fieldErrors,
    })
  }

  const resolved = await resolvePrivacyTenantPurgeRequest(req, parsedBody.data.tenantId)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  try {
    const service = ctx.container.resolve(
      PRIVACY_TENANT_PURGE_SERVICE_DI_KEY,
    ) as PrivacyTenantPurgeService
    const preview = await service.previewTenantPurge({
      actor: ctx.actor,
      tenantId: ctx.tenantId,
    })
    return jsonNoStore(preview)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Tenant Purge',
  summary: 'Preview whole-tenant purge counts and external-store readiness for a soft-deleted tenant',
  methods: {
    POST: {
      summary:
        'Inspect inventoried tables, outside-inventory tables, and external stores for an explicitly selected soft-deleted tenant and issue a 15-minute confirmed preview token',
      requestBody: {
        contentType: 'application/json',
        schema: privacyTenantPurgePreviewBodySchema,
      },
      responses: [
        {
          status: 200,
          description: 'Scoped tenant purge preview with server-issued plan token and confirmation phrase',
          schema: privacyTenantPurgePreviewResponseSchema,
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        {
          status: 403,
          description:
            'Installation superadmin with installation-wide privacy.tenant_purge grant and access to all organizations (including archived) is required',
          schema: privacyErrorSchema,
        },
        { status: 404, description: 'Target tenant not found', schema: privacyErrorSchema },
        {
          status: 422,
          description: 'Validation failed or target tenant is not soft-deleted',
          schema: privacyErrorSchema,
        },
      ],
    },
  },
}
