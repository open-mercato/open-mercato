import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  privacyRetentionSettingsQuerySchema,
  privacyRetentionSettingsUpdateSchema,
} from '../../data/validators'
import {
  executePrivacyCommand,
  handlePrivacyRouteError,
  jsonNoStore,
  NO_STORE_HEADERS,
  privacyApiError,
  readExpectedUpdatedAt,
  readStrictJsonBody,
  resolvePrivacyRetentionRequest,
  runPrivacyGuards,
} from '../../lib/access'
import {
  privacyErrorSchema,
  privacyOptimisticLockConflictSchema,
  privacyRetentionSettingsResponseSchema,
  privacyRetentionSettingsUpdateBodySchema,
} from '../../lib/apiSchemas'
import {
  PRIVACY_RETENTION_MANAGE_FEATURE,
  PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
  PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY,
} from '../../lib/constants'
import type { PrivacyRetentionSettingsService } from '../../lib/retentionSettingsService'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [PRIVACY_RETENTION_MANAGE_FEATURE] },
  PUT: { requireAuth: true, requireFeatures: [PRIVACY_RETENTION_MANAGE_FEATURE] },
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

export async function GET(req: Request) {
  const parsedQuery = privacyRetentionSettingsQuerySchema.safeParse(
    Object.fromEntries(new URL(req.url).searchParams),
  )
  const requestedTenantId = parsedQuery.success ? (parsedQuery.data.tenantId ?? null) : null
  const resolved = await resolvePrivacyRetentionRequest(req, { requestedTenantId })
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  if (!parsedQuery.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: parsedQuery.error.flatten().fieldErrors,
    })
  }

  try {
    const service = ctx.container.resolve(PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY) as PrivacyRetentionSettingsService
    const snapshot = await service.getSettings({
      actor: ctx.actor,
      tenantId: ctx.tenantId,
    })
    return jsonNoStore(snapshot)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export async function PUT(req: Request) {
  const parsedQuery = privacyRetentionSettingsQuerySchema.safeParse(
    Object.fromEntries(new URL(req.url).searchParams),
  )
  const queryTenantId = parsedQuery.success ? (parsedQuery.data.tenantId ?? null) : null
  const initialResolved = await resolvePrivacyRetentionRequest(req, { requestedTenantId: queryTenantId })
  if (!initialResolved.ok) return initialResolved.response

  if (!parsedQuery.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: parsedQuery.error.flatten().fieldErrors,
    })
  }

  const jsonBody = await readStrictJsonBody(req)
  if (!jsonBody.ok) return jsonBody.response

  const parsedBody = privacyRetentionSettingsUpdateSchema.safeParse(jsonBody.body)
  if (!parsedBody.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: parsedBody.error.flatten().fieldErrors,
    })
  }

  if (
    parsedQuery.data.tenantId
    && parsedBody.data.tenantId
    && parsedQuery.data.tenantId !== parsedBody.data.tenantId
  ) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: { tenantId: ['Query and body tenantId must match.'] },
    })
  }

  let ctx = initialResolved.ctx
  if (parsedBody.data.tenantId && parsedBody.data.tenantId !== ctx.tenantId) {
    const targetResolved = await resolvePrivacyRetentionRequest(req, {
      requestedTenantId: parsedBody.data.tenantId,
    })
    if (!targetResolved.ok) return targetResolved.response
    ctx = targetResolved.ctx
  }

  const guard = await runPrivacyGuards(ctx, req, {
    resourceKind: PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
    resourceId: ctx.tenantId,
    operation: 'update',
    tenantId: ctx.tenantId,
    organizationId: null,
    payload: {
      days: parsedBody.data.days,
    },
  })
  if (!guard.ok) return withNoStore(guard.response)

  const guardedDaysParsed = privacyRetentionSettingsUpdateSchema.shape.days.safeParse(guard.payload.days)
  if (!guardedDaysParsed.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: guardedDaysParsed.error.flatten().fieldErrors,
    })
  }

  try {
    const service = ctx.container.resolve(PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY) as PrivacyRetentionSettingsService
    const commandInput = {
      actor: ctx.actor,
      tenantId: ctx.tenantId,
      days: guardedDaysParsed.data,
      expectedUpdatedAt: readExpectedUpdatedAt(req),
    }
    const snapshot = await executePrivacyCommand(
      ctx,
      'privacy.retention.settings.update',
      commandInput,
      () => service.updateSettings({ ...commandInput, request: req }),
    )
    await guard.afterSuccess()
    return jsonNoStore(snapshot)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Retention',
  summary: 'Tenant data retention settings',
  methods: {
    GET: {
      summary: 'Read tenant-scoped data retention settings for all registered privacy classes',
      query: privacyRetentionSettingsQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Registered retention classes and per-tenant configured days',
          schema: privacyRetentionSettingsResponseSchema,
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
        { status: 422, description: 'Invalid query parameters', schema: privacyErrorSchema },
      ],
    },
    PUT: {
      summary: 'Atomically update tenant-scoped data retention settings with optimistic concurrency control',
      query: privacyRetentionSettingsQuerySchema,
      requestBody: {
        contentType: 'application/json',
        schema: privacyRetentionSettingsUpdateBodySchema,
      },
      responses: [
        {
          status: 200,
          description: 'Updated retention settings snapshot with new updatedAt version',
          schema: privacyRetentionSettingsResponseSchema,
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
          description: 'Optimistic lock conflict (stale or concurrent write)',
          schema: privacyOptimisticLockConflictSchema,
        },
        {
          status: 422,
          description: 'Validation failed (unknown settingKey, non-integer, or below class minimum such as 90-day action-log floor)',
          schema: privacyErrorSchema,
        },
        {
          status: 503,
          description: 'Configuration service unavailable',
          schema: privacyErrorSchema,
        },
      ],
    },
  },
}
