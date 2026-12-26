import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { notificationDeliveryConfigSchema } from '../../data/validators'
import {
  errorResponseSchema,
  notificationSettingsResponseSchema,
  notificationSettingsUpdateResponseSchema,
} from '../openapi'
import {
  DEFAULT_NOTIFICATION_DELIVERY_CONFIG,
  resolveNotificationDeliveryConfig,
  saveNotificationDeliveryConfig,
} from '../../lib/deliveryConfig'
import {
  NOTIFICATION_SETTINGS_RESOURCE_KIND,
  runGuardedNotificationWrite,
} from '../../lib/routeHelpers'

<<<<<<< HEAD
=======
import { readNotificationDeliverySettings, saveVersionedNotificationDeliverySettings } from '../../lib/deliverySettings'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'

>>>>>>> 6129772e7a (fix(auth): require all-organization access for tenant-wide settings writes (#13902) (#14303))
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['notifications.manage'] },
  POST: { requireAuth: true, requireFeatures: ['notifications.manage'] },
}

const unauthorized = async () => {
  const { t } = await resolveTranslations()
  return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) return await unauthorized()

  const container = await createRequestContainer()
  try {
    const settings = await resolveNotificationDeliveryConfig(container, {
      defaultValue: DEFAULT_NOTIFICATION_DELIVERY_CONFIG,
    })
    return NextResponse.json({ settings })
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) return await unauthorized()

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json(
      { error: t('api.errors.invalidPayload', 'Invalid request body') },
      { status: 400 }
    )
  }

  const parsed = notificationDeliveryConfigSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: t('notifications.delivery.settings.invalid', 'Invalid delivery settings') },
      { status: 400 }
    )
  }

  // Unlike the other write routes this one does not go through `resolveNotificationContext`, so it
  // never sees the organization scope's `actorTenantId` fallback. A super-admin scoped away from
  // their own tenant has `auth.tenantId === null` with the real tenant preserved in `actorTenantId`,
  // and delivery settings are instance-global anyway — reading it here keeps that caller working
  // while a genuinely tenant-less principal still fails the guard below.
  const actorTenantId = (auth as { actorTenantId?: string | null }).actorTenantId ?? null

  const container = await createRequestContainer()
  try {
<<<<<<< HEAD
=======
    await requireTenantWideWriteAccess({
      container,
      userId: auth.sub,
      tenantId,
      features: ['notifications.manage'],
    })
    const instanceConfig = await resolveNotificationDeliveryConfig(container)
    if (!isAllowedNotificationAppUrl(parsed.data.appUrl, instanceConfig)) {
      return NextResponse.json(
        { error: t('notifications.delivery.settings.invalid', 'Invalid delivery settings') },
        { status: 400 },
      )
    }
>>>>>>> 6129772e7a (fix(auth): require all-organization access for tenant-wide settings writes (#13902) (#14303))
    const guarded = await runGuardedNotificationWrite(
      container,
      {
        tenantId: auth.tenantId ?? actorTenantId ?? '',
        organizationId: auth.orgId ?? null,
        userId: auth.sub ?? null,
      },
      req,
      {
        resourceKind: NOTIFICATION_SETTINGS_RESOURCE_KIND,
        operation: 'update',
        payload: parsed.data as Record<string, unknown>,
      },
      async () => {
        await saveNotificationDeliveryConfig(container, parsed.data)
        return resolveNotificationDeliveryConfig(container, {
          defaultValue: DEFAULT_NOTIFICATION_DELIVERY_CONFIG,
        })
      },
    )
    if (!guarded.ok) return guarded.response
    return NextResponse.json({ ok: true, settings: guarded.result })
  } catch (error) {
<<<<<<< HEAD
=======
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const conflict = notificationCrudErrorResponse(error)
    if (conflict) return conflict
>>>>>>> 6129772e7a (fix(auth): require all-organization access for tenant-wide settings writes (#13902) (#14303))
    return await toRouteErrorResponse(error, {
      request: req,
      module: 'notifications',
      code: 'notifications.settings_save_failed',
      translate: t,
    })
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

export const openApi = {
  GET: {
    summary: 'Get notification delivery settings',
    tags: ['Notifications'],
    responses: {
      200: {
        description: 'Current delivery settings',
        content: {
          'application/json': {
            schema: notificationSettingsResponseSchema,
          },
        },
      },
      401: {
        description: 'Unauthorized',
        content: {
          'application/json': {
            schema: errorResponseSchema,
          },
        },
      },
    },
  },
  POST: {
    summary: 'Update notification delivery settings',
    tags: ['Notifications'],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: notificationDeliveryConfigSchema,
        },
      },
    },
    responses: {
      200: {
        description: 'Delivery settings updated',
        content: {
          'application/json': {
            schema: notificationSettingsUpdateResponseSchema,
          },
        },
      },
      400: {
        description: 'Invalid request body',
        content: {
          'application/json': {
            schema: errorResponseSchema,
          },
        },
      },
      401: {
        description: 'Unauthorized',
        content: {
          'application/json': {
            schema: errorResponseSchema,
          },
        },
      },
      500: {
        description: 'Internal error',
        content: {
          'application/json': {
            schema: errorResponseSchema,
          },
        },
      },
    },
  },
}
