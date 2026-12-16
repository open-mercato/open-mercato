import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { executeActionSchema } from '../../../data/validators'
import { actionConflictResponseSchema, actionResultResponseSchema, errorResponseSchema } from '../../openapi'
import {
  NOTIFICATION_RESOURCE_KIND,
  notificationCrudErrorResponse,
  notificationValidationErrorResponse,
  resolveNotificationContext,
  runGuardedNotificationWrite,
} from '../../../lib/routeHelpers'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveNotificationActionHref, toSafeNotificationHref } from '../../../lib/safeHref'

export const metadata = {
  POST: { requireAuth: true },
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const { service, scope, ctx } = await resolveNotificationContext(req)

  const body = await req.json().catch(() => ({}))
  const parsed = executeActionSchema.safeParse(body)
  if (!parsed.success) {
    return notificationValidationErrorResponse(parsed.error)
  }
  const input = parsed.data

  try {
    const guarded = await runGuardedNotificationWrite(
      ctx.container,
      scope,
      req,
      {
        resourceKind: NOTIFICATION_RESOURCE_KIND,
        resourceId: id,
        operation: 'custom',
        payload: input as Record<string, unknown>,
      },
      () => service.executeAction(id, input, {
        ...scope,
        organizationIds: scope.selectionRejected ? [] : scope.organizationIds,
        request: req,
        actorRoles: ctx.auth?.roles,
      }),
    )
    if (!guarded.ok) return guarded.response
    const { notification, result } = guarded.result

    const action = notification.actionData?.actions?.find((a) => a.id === input.actionId)
    const href = toSafeNotificationHref(resolveNotificationActionHref(action?.href, notification.sourceEntityId)) ?? undefined

    return Response.json({
      ok: true,
      result,
      href,
    })
  } catch (error) {
    const errorResponse = notificationCrudErrorResponse(error)
    if (errorResponse) return errorResponse

    const { t } = await resolveTranslations()
    const fallback = t('notifications.error.action', 'Failed to execute action')
    const message = error instanceof Error && error.message ? error.message : fallback
    return Response.json({ error: message }, { status: 400 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Notifications',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Execute notification action',
      requestBody: { schema: executeActionSchema },
      responses: [
        { status: 200, description: 'Action executed successfully', schema: actionResultResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload or action could not execute', schema: errorResponseSchema },
        {
          status: 403,
          description: 'Command authorization failed (`code: notification_action_forbidden`), or a mutation guard refused the request',
          schema: actionConflictResponseSchema,
        },
        { status: 404, description: 'Notification not found', schema: errorResponseSchema },
        {
          status: 409,
          description: 'The action was already executed or changed, or a guard or command reported a conflict',
          schema: actionConflictResponseSchema,
        },
        { status: 422, description: 'A mutation guard refused the action', schema: actionConflictResponseSchema },
        { status: 423, description: 'The notification or target resource is locked', schema: actionConflictResponseSchema },
      ],
    },
  },
}
