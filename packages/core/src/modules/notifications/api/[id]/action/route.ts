import { executeActionSchema } from '../../../data/validators'
import { actionResultResponseSchema, errorResponseSchema } from '../../openapi'
import {
  NOTIFICATION_RESOURCE_KIND,
  notificationValidationErrorResponse,
  resolveNotificationContext,
  runGuardedNotificationWrite,
} from '../../../lib/routeHelpers'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
<<<<<<< HEAD
import { resolveNotificationActionHref } from '../../../lib/safeHref'
=======
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveNotificationActionHref, toSafeNotificationHref } from '../../../lib/safeHref'
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))

const logger = createLogger('notifications').child({ component: 'api/action' })

export const metadata = {
  POST: { requireAuth: true },
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
<<<<<<< HEAD
  const { id } = await params
  const { service, scope, ctx } = await resolveNotificationContext(req)

  const body = await req.json().catch(() => ({}))
  const parsed = executeActionSchema.safeParse(body)
  if (!parsed.success) {
    return notificationValidationErrorResponse(parsed.error)
  }
  const input = parsed.data
=======
  const pathParams = pathParamsSchema.safeParse(await params)
  if (!pathParams.success) return notificationValidationErrorResponse(pathParams.error)
  const { id } = pathParams.data

  let translateFallback: ((key: string, fallback?: string) => string) | undefined
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))

  try {
    const { service, scope, ctx } = await resolveNotificationContext(req)
    translateFallback = ctx.translate
    if (scope.selectionRejected) {
      return Response.json({
        error: ctx.translate('api.errors.organizationSelectionInvalid', 'Your selected organization is no longer available. Please re-select an organization and try again.'),
        code: 'organization_selection_invalid',
      }, { status: 422 })
    }

    const body = await readJsonSafe<unknown>(req, {})
    const parsed = executeActionSchema.safeParse(body)
    if (!parsed.success) {
      return notificationValidationErrorResponse(parsed.error)
    }
    const input = parsed.data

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
      () => service.executeAction(id, input, scope),
    )
    if (!guarded.ok) return guarded.response
    const { notification, result } = guarded.result

    const action = notification.actionData?.actions?.find((a) => a.id === input.actionId)
    const href = resolveNotificationActionHref(action?.href, notification.sourceEntityId)

    return Response.json({
      ok: true,
      result,
      href,
    })
  } catch (error) {
    if (isCrudHttpError(error)) return await crudHttpErrorResponse(error)

    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection && interceptorRejection.status < 500) {
      logger.warn('Notification action blocked by interceptor', {
        notificationId: id,
        err: error,
      })
      return Response.json(interceptorRejection.body, { status: interceptorRejection.status })
    }

    logger.error('Failed to execute notification action', {
      notificationId: id,
      err: error,
    })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'notifications',
        code: 'notifications.action_execute_failed',
        attributes: { notificationId: id },
      })
    } catch (telemetryError) {
      logger.warn('Failed to report notification action error to telemetry', { err: telemetryError })
    }

    let fallback = 'Failed to execute action'
    if (translateFallback) {
      fallback = translateFallback('notifications.error.action', fallback)
    } else {
      try {
        const { t } = await resolveTranslations()
        fallback = t('notifications.error.action', fallback)
      } catch (translationError) {
        logger.warn('Failed to resolve translations for notification action error', {
          notificationId: id,
          err: translationError,
        })
        try {
          getTelemetryRuntime()?.reportError(translationError, {
            module: 'notifications',
            code: 'notifications.action_error_translation_failed',
            attributes: { notificationId: id },
          })
        } catch (telemetryError) {
          logger.warn('Failed to report notification action translation error to telemetry', { err: telemetryError })
        }
      }
    }
    return Response.json({ error: fallback }, { status: 400 })
  }
}

export const openApi = {
  POST: {
    summary: 'Execute notification action',
    tags: ['Notifications'],
    parameters: [
      {
        name: 'id',
        in: 'path',
        required: true,
        schema: { type: 'string', format: 'uuid' },
      },
    ],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: executeActionSchema,
        },
      },
    },
    responses: {
      200: {
        description: 'Action executed successfully',
        content: {
          'application/json': {
            schema: actionResultResponseSchema,
          },
        },
      },
      400: {
        description: 'Action not found or failed',
        content: {
          'application/json': {
            schema: errorResponseSchema,
          },
        },
      },
    },
  },
}
