import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyRetentionApplyBodySchema } from '../../../data/validators'
import {
  executePrivacyCommand,
  handlePrivacyRouteError,
  jsonNoStore,
  NO_STORE_HEADERS,
  privacyApiError,
  readStrictJsonBody,
  resolvePrivacyRetentionRequest,
  runPrivacyGuards,
} from '../../../lib/access'
import {
  privacyErrorSchema,
  privacyRetentionApplyResponseSchema,
} from '../../../lib/apiSchemas'
import {
  PRIVACY_RETENTION_MANAGE_FEATURE,
  PRIVACY_RETENTION_OPERATION_RESOURCE_KIND,
  PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
  type PrivacyOperationTriggerSource,
} from '../../../lib/constants'
import type { PrivacyRetentionRunnerService } from '../../../lib/retentionRunnerService'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [PRIVACY_RETENTION_MANAGE_FEATURE] },
}

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers)
  for (const [key, value] of Object.entries(NO_STORE_HEADERS)) {
    headers.set(key, value)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export async function POST(req: Request) {
  const jsonBody = await readStrictJsonBody(req)
  if (!jsonBody.ok) return jsonBody.response

  const parsedBody = privacyRetentionApplyBodySchema.safeParse(jsonBody.body)
  if (!parsedBody.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: parsedBody.error.flatten().fieldErrors,
    })
  }

  const resolved = await resolvePrivacyRetentionRequest(req, {
    requestedTenantId: parsedBody.data.tenantId ?? null,
    allowIneligibleTenantCheck: true,
  })
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const triggerSource: PrivacyOperationTriggerSource =
    req.headers.get('x-om-privacy-source')?.trim().toLowerCase() === 'cli'
      ? 'manual_cli'
      : 'manual_api'

  const guard = await runPrivacyGuards(ctx, req, {
    resourceKind: PRIVACY_RETENTION_OPERATION_RESOURCE_KIND,
    resourceId: ctx.tenantId,
    operation: 'create',
    tenantId: ctx.tenantId,
    organizationId: null,
    payload: {
      tenantId: ctx.tenantId,
      triggerSource,
    },
  })
  if (!guard.ok) return withNoStore(guard.response)

  try {
    const service = ctx.container.resolve(
      PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
    ) as PrivacyRetentionRunnerService
    const commandInput = {
      actor: ctx.actor,
      tenantId: ctx.tenantId,
      planHash: parsedBody.data.planHash,
      triggerSource,
    }
    const result = await executePrivacyCommand(
      ctx,
      'privacy.retention.apply',
      commandInput,
      () => service.applyTenantRetention(commandInput),
    )
    await guard.afterSuccess()
    return jsonNoStore(result, 202)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Retention',
  summary: 'Queue a confirmed tenant data retention run from a fresh preview plan token',
  methods: {
    POST: {
      summary: 'Validate a scoped retention preview token and enqueue execution on privacy-retention',
      requestBody: {
        contentType: 'application/json',
        schema: privacyRetentionApplyBodySchema,
      },
      responses: [
        {
          status: 202,
          description: 'Retention operation accepted and queued',
          schema: privacyRetentionApplyResponseSchema,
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
        {
          status: 409,
          description: 'Expired/stale/mismatched plan token or active retention operation already in progress',
          schema: privacyErrorSchema,
        },
        { status: 422, description: 'Validation error, blocked plan, or ineligible tenant', schema: privacyErrorSchema },
      ],
    },
  },
}
