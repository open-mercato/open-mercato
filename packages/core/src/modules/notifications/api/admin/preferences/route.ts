import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { assertActorCanAccessUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveNotificationPreferenceService, type NotificationPreferenceScope } from '../../../lib/notificationPreferenceService'
import {
  runGuardedNotificationWrite,
  notificationValidationErrorResponse,
  NOTIFICATION_PREFERENCE_RESOURCE_KIND,
} from '../../../lib/routeHelpers'
import { PREFERENCE_UPDATED_EVENT, emitNotificationEvent } from '../../../events'
import {
  adminPreferencesQuerySchema,
  adminUpdatePreferencesSchema,
  notificationPreferenceItemSchema,
} from '../../../data/validators'
import { errorResponseSchema, scopeErrorResponseSchema } from '../../openapi'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['notifications.manage_user_preferences'] },
  PUT: { requireAuth: true, requireFeatures: ['notifications.manage_user_preferences'] },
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

function resolveActorScopedOrganizationId(scope: OrganizationScope): string | null {
  const selectedId = normalizeScopeId(scope.selectedId)
  if (selectedId) return selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length > 0) {
    return normalizeScopeId(scope.filterIds[0])
  }
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length > 0) {
    return normalizeScopeId(scope.allowedIds[0])
  }
  return null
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

type AuthorizedTargetUserResult =
  | {
      ok: true
      organizationId: string | null
      organizationIds: string[] | null
    }
  | {
      ok: false
      response: NextResponse
    }

/**
 * Authorize the acting admin to manage a target user's preferences. Returns either the resolved
 * authorized organization scope for downstream guards/events, or a fail-closed error response.
 * Gates, mirroring the platform's user-management and organization-scope enforcement:
 *   - Fail closed on empty, tenant-mismatched, or rejected organization selection before looking
 *     up the target user (prevents existence oracles and stale-selection fallback).
 *   - 404 when the user does not exist in the acting tenant (existence/tenant check — the shared
 *     `assertActorCanAccessUserTarget` delegates silently on a fully-missing target).
 *   - Standard org scoping via `assertActorCanAccessUserTarget` using the resolved authorized
 *     organization scope instead of raw home `auth.orgId` (403 out-of-org / 404 cross-tenant,
 *     super-admin and `__all__` bypass).
 */
async function authorizeTargetUser(
  container: AwilixContainer,
  em: EntityManager,
  auth: AuthContext & { sub: string; tenantId: string },
  req: Request,
  targetUserId: string,
): Promise<AuthorizedTargetUserResult> {
  const { t } = await resolveTranslations()
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    tenantId: auth.tenantId,
  })

  if (
    !organizationScope.tenantId
    || organizationScope.tenantId !== auth.tenantId
    || (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0)
  ) {
    return {
      ok: false,
      response: NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 }),
    }
  }

  if (organizationScope.selectionRejected === true) {
    if (
      typeof isSelectionRejectedByFeatureScope === 'function'
      && isSelectionRejectedByFeatureScope(organizationScope)
    ) {
      return {
        ok: false,
        response: NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 }),
      }
    }
    const headers = req.method?.toUpperCase() === 'GET'
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : undefined
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: t(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422, ...(headers ? { headers } : {}) },
      ),
    }
  }

  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return {
      ok: false,
      response: NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 }),
    }
  }

  const actorOrganizationId = resolveActorScopedOrganizationId(organizationScope)
  if (
    actorOrganizationId !== null
    && (
      (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(actorOrganizationId))
      || (Array.isArray(organizationScope.filterIds) && !organizationScope.filterIds.includes(actorOrganizationId))
    )
  ) {
    return {
      ok: false,
      response: NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 }),
    }
  }

  const user = await findOneWithDecryption(
    em,
    User,
    { id: targetUserId, tenantId: auth.tenantId, deletedAt: null },
    undefined,
    { tenantId: auth.tenantId, organizationId: null },
  )
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: t('notifications.preferences.userNotFound', 'User not found') },
        { status: 404 },
      ),
    }
  }

  try {
    const rbacService = container.resolve('rbacService') as RbacService
    await assertActorCanAccessUserTarget({
      em,
      rbacService,
      actorUserId: auth.sub,
      tenantId: auth.tenantId,
      organizationId: actorOrganizationId,
      targetUserId,
      organizationScope,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return { ok: false, response: await crudHttpErrorResponse(err) }
    }
    throw err
  }

  const targetOrganizationId = normalizeScopeId(user.organizationId)
  const organizationId = targetOrganizationId ?? deriveAuthorizedOrganizationId(organizationScope)
  const organizationIds = organizationId
    ? (Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.includes(organizationId)
        ? organizationScope.filterIds
        : [organizationId])
    : (Array.isArray(organizationScope.filterIds) ? organizationScope.filterIds : null)

  return { ok: true, organizationId, organizationIds }
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  const actorUserId = normalizeScopeId(auth?.sub)
  const tenantId = normalizeScopeId(auth?.tenantId)
  if (!auth || !actorUserId || !tenantId) return await unauthorized()

  const url = new URL(req.url)
  const parsed = adminPreferencesQuerySchema.safeParse({ userId: url.searchParams.get('userId') ?? undefined })
  if (!parsed.success) return notificationValidationErrorResponse(parsed.error)

  const container = await createRequestContainer()
  try {
    const em = container.resolve('em') as EntityManager
    const authorized = await authorizeTargetUser(
      container,
      em,
      { ...auth, sub: actorUserId, tenantId },
      req,
      parsed.data.userId,
    )
    if (!authorized.ok) return authorized.response
    const service = resolveNotificationPreferenceService(container)
    const scope: NotificationPreferenceScope = { tenantId, userId: parsed.data.userId }
    const rows = await service.listForUser(scope)
    const items = rows.map((row) => ({
      notificationTypeId: row.notificationTypeId,
      channel: row.channel,
      enabled: row.enabled,
    }))
    return NextResponse.json({ items })
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') await disposable.dispose()
  }
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  const actorUserId = normalizeScopeId(auth?.sub)
  const tenantId = normalizeScopeId(auth?.tenantId)
  if (!auth || !actorUserId || !tenantId) return await unauthorized()

  const parsed = adminUpdatePreferencesSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return notificationValidationErrorResponse(parsed.error)

  const container = await createRequestContainer()
  try {
    const em = container.resolve('em') as EntityManager
    const authorized = await authorizeTargetUser(
      container,
      em,
      { ...auth, sub: actorUserId, tenantId },
      req,
      parsed.data.userId,
    )
    if (!authorized.ok) return authorized.response
    const service = resolveNotificationPreferenceService(container)
    const scope: NotificationPreferenceScope = { tenantId, userId: parsed.data.userId }
    const guarded = await runGuardedNotificationWrite(
      container,
      {
        tenantId,
        organizationId: authorized.organizationId,
        organizationIds: authorized.organizationIds,
        userId: actorUserId,
      },
      req,
      {
        resourceKind: NOTIFICATION_PREFERENCE_RESOURCE_KIND,
        resourceId: parsed.data.userId,
        operation: 'update',
        payload: parsed.data as Record<string, unknown>,
      },
      () =>
        service.setPreferences(
          scope,
          parsed.data.preferences.map((p) => ({ typeId: p.notificationTypeId, channel: p.channel, enabled: p.enabled })),
        ),
    )
    if (!guarded.ok) return guarded.response

    // Skip the event on no-op writes (nothing actually changed).
    if (guarded.result > 0) {
      await emitNotificationEvent(PREFERENCE_UPDATED_EVENT, {
        tenantId,
        organizationId: authorized.organizationId,
        userId: parsed.data.userId,
      }, organizationEventScope({ tenantId, organizationId: authorized.organizationId }))
    }

    return NextResponse.json({ ok: true })
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') await disposable.dispose()
  }
}

export const openApi = {
  GET: {
    summary: "Get a user's notification preferences (admin)",
    description: "Returns a target user's stored channel preferences. Requires notifications.manage_user_preferences.",
    tags: ['Notifications'],
    parameters: [{ name: 'userId', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } }],
    responses: {
      200: {
        description: 'Stored preferences',
        content: { 'application/json': { schema: z.object({ items: z.array(notificationPreferenceItemSchema) }) } },
      },
      400: { description: 'Invalid query parameters', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden — empty, unauthorized, or out-of-scope organization/user', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'User not found', content: { 'application/json': { schema: errorResponseSchema } } },
      422: { description: 'Selected organization is unavailable', content: { 'application/json': { schema: scopeErrorResponseSchema } } },
    },
  },
  PUT: {
    summary: "Update a user's notification preferences (admin)",
    description: "Bulk-updates a target user's channel preferences. Requires notifications.manage_user_preferences.",
    tags: ['Notifications'],
    requestBody: { required: true, content: { 'application/json': { schema: adminUpdatePreferencesSchema } } },
    responses: {
      200: { description: 'Preferences updated', content: { 'application/json': { schema: z.object({ ok: z.boolean() }) } } },
      400: { description: 'Invalid request body', content: { 'application/json': { schema: errorResponseSchema } } },
      401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Forbidden — empty, unauthorized, or out-of-scope organization/user', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'User not found', content: { 'application/json': { schema: errorResponseSchema } } },
      422: { description: 'Selected organization is unavailable', content: { 'application/json': { schema: scopeErrorResponseSchema } } },
    },
  },
}
