import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { privacyRetentionPreviewBodySchema } from '../../../data/validators'
import {
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  readStrictJsonBody,
  resolvePrivacyInstallationSuperadminRequest,
  resolvePrivacyRetentionRequest,
} from '../../../lib/access'
import {
  privacyErrorSchema,
  privacyRetentionPreviewUnionResponseSchema,
} from '../../../lib/apiSchemas'
import {
  PRIVACY_RETENTION_MANAGE_FEATURE,
  PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
} from '../../../lib/constants'
import type { PrivacyRetentionRunnerService } from '../../../lib/retentionRunnerService'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [PRIVACY_RETENTION_MANAGE_FEATURE] },
}

export async function POST(req: Request) {
  const jsonBody = await readStrictJsonBody(req, { allowEmpty: true })
  if (!jsonBody.ok) return jsonBody.response

  const parsedBody = privacyRetentionPreviewBodySchema.safeParse(jsonBody.body)
  if (!parsedBody.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: parsedBody.error.flatten().fieldErrors,
    })
  }

  const { tenantId: bodyTenantId, scope } = parsedBody.data
  if (scope === 'installation' && bodyTenantId) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: {
        tenantId: ['Cannot specify tenantId when previewing installation-wide retention.'],
      },
    })
  }

  let useInstallationScope = scope === 'installation'
  if (!useInstallationScope && !bodyTenantId && !scope) {
    const auth = await getAuthFromRequest(req)
    if (auth && auth.sub && !auth.tenantId && !auth.isApiKey) {
      useInstallationScope = true
    }
  }

  if (useInstallationScope) {
    const resolved = await resolvePrivacyInstallationSuperadminRequest(req, {
      requiredFeatures: [PRIVACY_RETENTION_MANAGE_FEATURE],
    })
    if (!resolved.ok) return resolved.response
    const { ctx } = resolved

    try {
      const service = ctx.container.resolve(
        PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
      ) as PrivacyRetentionRunnerService
      const preview = await service.previewInstallationRetention({ actor: ctx.actor })
      return jsonNoStore(preview)
    } catch (error) {
      return handlePrivacyRouteError(error)
    }
  }

  const resolved = await resolvePrivacyRetentionRequest(req, {
    requestedTenantId: bodyTenantId ?? null,
    allowIneligibleTenantCheck: true,
  })
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  try {
    const service = ctx.container.resolve(
      PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
    ) as PrivacyRetentionRunnerService
    const preview = await service.previewTenantRetention({
      actor: ctx.actor,
      tenantId: ctx.tenantId,
    })
    return jsonNoStore(preview)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Retention',
  summary: 'Preview age-based data retention impact without mutating records',
  methods: {
    POST: {
      summary: 'Dry-run configured retention rules and issue a 15-minute scoped plan token',
      requestBody: {
        contentType: 'application/json',
        schema: privacyRetentionPreviewBodySchema,
      },
      responses: [
        {
          status: 200,
          description: 'Scoped retention preview with server-issued plan token and per-class dry-run counts',
          schema: privacyRetentionPreviewUnionResponseSchema,
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        {
          status: 403,
          description: 'Missing privacy.retention.manage or tenant-wide all-organization scope',
          schema: privacyErrorSchema,
        },
        { status: 404, description: 'Target tenant not found', schema: privacyErrorSchema },
        { status: 422, description: 'Validation error or ineligible tenant', schema: privacyErrorSchema },
      ],
    },
  },
}
