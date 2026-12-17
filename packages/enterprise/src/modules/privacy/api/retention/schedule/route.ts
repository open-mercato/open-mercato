import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyRetentionScheduleBodySchema } from '../../../data/validators'
import {
  executePrivacyCommand,
  handlePrivacyRouteError,
  jsonNoStore,
  NO_STORE_HEADERS,
  privacyApiError,
  readStrictJsonBody,
  resolvePrivacyInstallationSuperadminRequest,
  runPrivacyGuards,
} from '../../../lib/access'
import {
  privacyErrorSchema,
  privacyRetentionScheduleResponseSchema,
} from '../../../lib/apiSchemas'
import {
  PRIVACY_DATA_RETENTION_SCHEDULE_ID,
  PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
  PRIVACY_RETENTION_SCHEDULE_FEATURE,
  PRIVACY_RETENTION_SCHEDULE_RESOURCE_KIND,
} from '../../../lib/constants'
import type { PrivacyRetentionRunnerService } from '../../../lib/retentionRunnerService'

export const metadata = {
  PUT: { requireAuth: true, requireFeatures: [PRIVACY_RETENTION_SCHEDULE_FEATURE] },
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

export async function PUT(req: Request) {
  const resolved = await resolvePrivacyInstallationSuperadminRequest(req, {
    requiredFeatures: [PRIVACY_RETENTION_SCHEDULE_FEATURE],
  })
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const jsonBody = await readStrictJsonBody(req, { allowEmpty: true })
  if (!jsonBody.ok) return jsonBody.response

  const parsedBody = privacyRetentionScheduleBodySchema.safeParse(jsonBody.body)
  if (!parsedBody.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: parsedBody.error.flatten().fieldErrors,
    })
  }

  const guard = await runPrivacyGuards(ctx, req, {
    resourceKind: PRIVACY_RETENTION_SCHEDULE_RESOURCE_KIND,
    resourceId: PRIVACY_DATA_RETENTION_SCHEDULE_ID,
    operation: 'update',
    tenantId: ctx.actor.tenantId ?? '',
    organizationId: null,
    payload: {
      scheduleId: PRIVACY_DATA_RETENTION_SCHEDULE_ID,
    },
  })
  if (!guard.ok) return withNoStore(guard.response)

  try {
    const service = ctx.container.resolve(
      PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
    ) as PrivacyRetentionRunnerService
    const commandInput = { actor: ctx.actor }
    const result = await executePrivacyCommand(
      ctx,
      'privacy.retention.schedule.register',
      commandInput,
      () => service.registerSchedule(ctx.actor),
    )
    await guard.afterSuccess()
    return jsonNoStore(result)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Retention',
  summary: 'Idempotently register the installation-wide daily data retention schedule',
  methods: {
    PUT: {
      summary: 'Register or refresh the system-scoped daily privacy-retention schedule (installation superadmin only)',
      requestBody: {
        contentType: 'application/json',
        schema: privacyRetentionScheduleBodySchema,
      },
      responses: [
        {
          status: 200,
          description: 'Idempotent schedule registration status',
          schema: privacyRetentionScheduleResponseSchema,
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        {
          status: 403,
          description: 'Installation superadmin with privacy.retention.schedule is required',
          schema: privacyErrorSchema,
        },
        { status: 422, description: 'Invalid request body', schema: privacyErrorSchema },
        { status: 503, description: 'Scheduler service unavailable', schema: privacyErrorSchema },
      ],
    },
  },
}
