import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyTenantPurgeApplyBodySchema } from '../../../../data/validators'
import {
  executePrivacyCommand,
  handlePrivacyRouteError,
  jsonNoStore,
  NO_STORE_HEADERS,
  privacyApiError,
  readStrictJsonBody,
  resolvePrivacyTenantPurgeRequest,
  runPrivacyGuards,
} from '../../../../lib/access'
import {
  privacyErrorSchema,
  privacyTenantPurgeApplyResponseSchema,
} from '../../../../lib/apiSchemas'
import {
  PRIVACY_TENANT_PURGE_FEATURE,
  PRIVACY_TENANT_PURGE_OPERATION_RESOURCE_KIND,
  PRIVACY_TENANT_PURGE_SERVICE_DI_KEY,
  type PrivacyOperationTriggerSource,
} from '../../../../lib/constants'
import type { PrivacyTenantPurgeService } from '../../../../lib/tenantPurgeService'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [PRIVACY_TENANT_PURGE_FEATURE] },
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

  const parsedBody = privacyTenantPurgeApplyBodySchema.safeParse(jsonBody.body)
  if (!parsedBody.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: parsedBody.error.flatten().fieldErrors,
    })
  }

  const resolved = await resolvePrivacyTenantPurgeRequest(req, parsedBody.data.tenantId)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const triggerSource: PrivacyOperationTriggerSource =
    req.headers.get('x-om-privacy-source')?.trim().toLowerCase() === 'cli'
      ? 'manual_cli'
      : 'manual_api'

  const guard = await runPrivacyGuards(ctx, req, {
    resourceKind: PRIVACY_TENANT_PURGE_OPERATION_RESOURCE_KIND,
    resourceId: ctx.tenantId,
    operation: 'create',
    tenantId: ctx.actor.tenantId ?? ctx.tenantId,
    organizationId: null,
    payload: {
      tenantId: ctx.tenantId,
      triggerSource,
    },
  })
  if (!guard.ok) return withNoStore(guard.response)

  try {
    const service = ctx.container.resolve(
      PRIVACY_TENANT_PURGE_SERVICE_DI_KEY,
    ) as PrivacyTenantPurgeService
    const commandInput = {
      actor: ctx.actor,
      tenantId: ctx.tenantId,
      planHash: parsedBody.data.planHash,
      confirmationText: parsedBody.data.confirmationText,
      triggerSource,
    }
    const result = await executePrivacyCommand(
      ctx,
      'privacy.tenant_purge.apply',
      commandInput,
      () => service.applyTenantPurge(commandInput),
    )
    await guard.afterSuccess()
    return jsonNoStore(result, 202)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Tenant Purge',
  summary: 'Confirm and queue a whole-tenant purge from a fresh preview plan token',
  methods: {
    POST: {
      summary:
        'Verify installation superadmin authorization, soft-delete marker, fresh plan token, and typed confirmation phrase, then atomically claim and enqueue tenant purge',
      requestBody: {
        contentType: 'application/json',
        schema: privacyTenantPurgeApplyBodySchema,
      },
      responses: [
        {
          status: 202,
          description: 'Tenant purge operation accepted and queued',
          schema: privacyTenantPurgeApplyResponseSchema,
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
          status: 409,
          description: 'Expired/stale/mismatched plan token or active purge operation already in progress',
          schema: privacyErrorSchema,
        },
        {
          status: 422,
          description: 'Validation failed, confirmation phrase mismatch, blocked plan, or ineligible live/restored tenant',
          schema: privacyErrorSchema,
        },
      ],
    },
  },
}
