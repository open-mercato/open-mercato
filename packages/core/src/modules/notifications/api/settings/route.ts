import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { notificationDeliveryConfigSchema } from '../../data/validators'
import {
  actionConflictResponseSchema,
  errorResponseSchema,
  notificationSettingsResponseSchema,
  notificationSettingsUpdateResponseSchema,
  scopeErrorResponseSchema,
} from '../openapi'
import {
  resolveNotificationDeliveryConfig,
  isAllowedNotificationAppUrl,
} from '../../lib/deliveryConfig'
import {
  NOTIFICATION_SETTINGS_RESOURCE_KIND,
  runGuardedNotificationWrite,
  requireResolvedNotificationTenantScope,
} from '../../lib/routeHelpers'

import { readNotificationDeliverySettings, saveVersionedNotificationDeliverySettings } from '../../lib/deliverySettings'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['notifications.manage'] },
  POST: { requireAuth: true, requireFeatures: ['notifications.manage'] },
}

const unauthorized = async () => {
  const { t } = await resolveTranslations()
  return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
}

function normalizeScopeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function deriveAuthorizedOrganizationId(scope: OrganizationScope): string | null {
  const selectedId = normalizeScopeId(scope.selectedId)
  if (selectedId) return selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length === 1) {
    return normalizeScopeId(scope.filterIds[0])
  }
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1) {
    return normalizeScopeId(scope.allowedIds[0])
  }
  return null
}

async function resolveValidatedOrganizationScope(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  auth: NonNullable<AuthContext>,
  tenantId: string,
  req: Request,
  t: (key: string, fallback?: string) => string,
): Promise<{
  organizationId: string | null
  organizationIds: string[] | null
}> {
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    tenantId,
  })

  if (
    !organizationScope.tenantId
    || organizationScope.tenantId !== tenantId
    || (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0)
  ) {
    throw forbidden(t('api.errors.forbidden', 'Forbidden'))
  }

  if (organizationScope.selectionRejected === true) {
    if (
      typeof isSelectionRejectedByFeatureScope === 'function'
      && isSelectionRejectedByFeatureScope(organizationScope)
    ) {
      throw forbidden(t('api.errors.forbidden', 'Forbidden'))
    }
    const headers = req.method?.toUpperCase() === 'GET'
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : undefined
    throw new CrudHttpError(
      422,
      {
        error: t(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      headers ? { headers } : undefined,
    )
  }

  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw forbidden(t('api.errors.forbidden', 'Forbidden'))
  }

  const organizationId = deriveAuthorizedOrganizationId(organizationScope)
  if (
    organizationId !== null
    && (
      (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(organizationId))
      || (Array.isArray(organizationScope.filterIds) && !organizationScope.filterIds.includes(organizationId))
    )
  ) {
    throw forbidden(t('api.errors.forbidden', 'Forbidden'))
  }

  const organizationIds = Array.isArray(organizationScope.filterIds)
    ? organizationScope.filterIds
    : organizationId
      ? [organizationId]
      : null

  return { organizationId, organizationIds }
}

export async function GET(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  const principal = normalizeScopeId(auth?.sub)
  if (!auth || !principal) return await unauthorized()

  const tenantId = normalizeScopeId(auth.tenantId) ?? normalizeScopeId(auth.actorTenantId) ?? ''
  const scopeError = await requireResolvedNotificationTenantScope({ tenantId })
  if (scopeError) return scopeError

  const container = await createRequestContainer()
  try {
    await resolveValidatedOrganizationScope(container, auth, tenantId, req, t)
    return NextResponse.json(await readNotificationDeliverySettings(container, tenantId))
  } catch (error) {
    if (isCrudHttpError(error)) return await crudHttpErrorResponse(error)
    return await toRouteErrorResponse(error, {
      request: req,
      module: 'notifications',
      code: 'notifications.settings_load_failed',
      translate: t,
    })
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
  const principal = normalizeScopeId(auth?.sub)
  if (!auth || !principal) return await unauthorized()

  const tenantId = normalizeScopeId(auth.tenantId) ?? normalizeScopeId(auth.actorTenantId) ?? ''
  const scopeError = await requireResolvedNotificationTenantScope({ tenantId })
  if (scopeError) return scopeError

  const container = await createRequestContainer()
  try {
    const { organizationId, organizationIds } = await resolveValidatedOrganizationScope(
      container,
      auth,
      tenantId,
      req,
      t,
    )
    await requireTenantWideWriteAccess({
      container,
      userId: principal,
      tenantId,
      features: ['notifications.manage'],
    })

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

    const instanceConfig = await resolveNotificationDeliveryConfig(container)
    if (!isAllowedNotificationAppUrl(parsed.data.appUrl, instanceConfig)) {
      return NextResponse.json(
        { error: t('notifications.delivery.settings.invalid', 'Invalid delivery settings') },
        { status: 400 },
      )
    }
    const guarded = await runGuardedNotificationWrite(
      container,
      {
        tenantId,
        organizationId,
        organizationIds,
        userId: principal,
      },
      req,
      {
        resourceKind: NOTIFICATION_SETTINGS_RESOURCE_KIND,
        operation: 'update',
        payload: parsed.data as Record<string, unknown>,
      },
      () => saveVersionedNotificationDeliverySettings(container, tenantId, parsed.data, req),
    )
    if (!guarded.ok) return guarded.response
    return NextResponse.json({ ok: true, ...guarded.result })
  } catch (error) {
    if (isCrudHttpError(error)) return await crudHttpErrorResponse(error)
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
      403: {
        description: 'Forbidden — missing notifications.manage access, tenant scope, or authorized organization scope',
        content: { 'application/json': { schema: actionConflictResponseSchema } },
      },
      422: {
        description: 'Selected organization is no longer available',
        content: { 'application/json': { schema: scopeErrorResponseSchema } },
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
      403: {
        description: 'Forbidden — missing tenant scope, empty organization scope, or missing tenant-wide manage access',
        content: { 'application/json': { schema: actionConflictResponseSchema } },
      },
      409: {
        description: 'Settings changed since they were loaded',
        content: { 'application/json': { schema: errorResponseSchema } },
      },
      422: {
        description: 'Selected organization is no longer available',
        content: { 'application/json': { schema: scopeErrorResponseSchema } },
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
