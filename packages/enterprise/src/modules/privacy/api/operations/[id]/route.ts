import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  handlePrivacyRouteError,
  jsonNoStore,
  resolvePrivacyOperationActorRequest,
} from '../../../lib/access'
import {
  privacyErrorSchema,
  privacyOperationStatusResponseSchema,
} from '../../../lib/apiSchemas'
import { PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY } from '../../../lib/constants'
import type { PrivacyRetentionRunnerService } from '../../../lib/retentionRunnerService'

export const metadata = {
  GET: { requireAuth: true },
}

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  const resolved = await resolvePrivacyOperationActorRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const { id } = await context.params

  try {
    const service = ctx.container.resolve(
      PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
    ) as PrivacyRetentionRunnerService
    const status = await service.getOperationStatus({
      actor: ctx.actor,
      operationId: id,
    })
    return jsonNoStore(status)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Retention',
  summary: 'Read scoped privacy governance operation status',
  methods: {
    GET: {
      summary: 'Read redacted status, counts, and unresolved-store codes for a governance operation within caller scope',
      responses: [
        {
          status: 200,
          description: 'Scoped privacy governance operation status',
          schema: privacyOperationStatusResponseSchema,
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        {
          status: 403,
          description: 'Missing governance permission or all-organization scope',
          schema: privacyErrorSchema,
        },
        { status: 404, description: 'Operation not found or outside caller scope', schema: privacyErrorSchema },
      ],
    },
  },
}
