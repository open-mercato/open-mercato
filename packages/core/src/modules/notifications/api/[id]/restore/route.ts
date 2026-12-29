import { z } from 'zod'
import { restoreNotificationSchema } from '../../../data/validators'
import {
  NOTIFICATION_RESOURCE_KIND,
  notificationValidationErrorResponse,
  resolveNotificationContext,
  runGuardedNotificationWrite,
} from '../../../lib/routeHelpers'

export const metadata = {
  PUT: { requireAuth: true },
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const { service, scope, ctx } = await resolveNotificationContext(req)

  const body = await req.json().catch(() => ({}))
  const parsed = restoreNotificationSchema.safeParse(body)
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
      operation: 'update',
      payload: input as Record<string, unknown>,
    },
    () => service.restoreDismissed(id, input.status, scope),
  )
  if (!guarded.ok) return guarded.response

  const restored = guarded.result
  const toIsoOrNull = (value: Date | string | null | undefined): string | null => {
    if (!value) return null
    return value instanceof Date ? value.toISOString() : String(value)
  }

  return Response.json({
    ok: true,
    ...(restored
      ? {
          status: restored.status,
          actionTaken: restored.actionTaken ?? null,
          readAt: toIsoOrNull(restored.readAt),
          actionedAt: toIsoOrNull(restored.actionedAt),
        }
      : {}),
  })
}

export const openApi = {
  PUT: {
    summary: 'Restore dismissed notification',
    description: 'Undo a dismissal and restore a notification to read or unread. A notification whose action was already executed is restored as actioned, whatever status is requested.',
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
      required: false,
      content: {
        'application/json': {
          schema: restoreNotificationSchema,
        },
      },
    },
    responses: {
      200: {
        description: 'Notification restored',
        content: {
          'application/json': {
            schema: z.object({
              ok: z.boolean(),
              status: z.enum(['unread', 'read', 'actioned', 'dismissed']).optional(),
              actionTaken: z.string().nullable().optional(),
              readAt: z.string().nullable().optional(),
              actionedAt: z.string().nullable().optional(),
            }),
          },
        },
      },
    },
  },
}
