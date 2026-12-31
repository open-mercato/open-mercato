import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import { resolveRequestContext } from '@open-mercato/shared/lib/api/context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NOTIFICATION_ACTION_COMMAND_NOT_ALLOWED_ERROR_CODE } from '@open-mercato/shared/modules/notifications/types'
import { resolveNotificationService, type NotificationService } from './notificationService'
import { actionConflictResponseSchema } from '../api/openapi'

/**
 * Mutation-guard resource kind for notification rows.
 */
export const NOTIFICATION_RESOURCE_KIND = 'notifications.notification'

/**
 * Mutation-guard resource kind for notification delivery settings.
 */
export const NOTIFICATION_SETTINGS_RESOURCE_KIND = 'notifications.settings'

/**
 * Mutation-guard resource kind for a user's channel preferences.
 */
export const NOTIFICATION_PREFERENCE_RESOURCE_KIND = 'notifications.preference'

/**
 * Notification scope context for service calls
 */
export interface NotificationScope {
  tenantId: string
  organizationId: string | null
  organizationIds?: string[] | null
  selectionRejected?: boolean
  userId: string | null
}

/**
 * Resolved notification context from a request
 */
export interface NotificationRequestContext {
  service: NotificationService
  scope: NotificationScope
  ctx: Awaited<ReturnType<typeof resolveRequestContext>>['ctx']
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length ? `${issue.path.join('.')}: ` : ''
      return `${path}${issue.message}`
    })
    .join('; ')
}

export async function notificationValidationErrorResponse(error: z.ZodError): Promise<Response> {
  const { t } = await resolveTranslations()
  const prefix = t('api.errors.invalidPayload', 'Invalid request body')
  const details = formatZodIssues(error)
  return Response.json(
    { error: details ? `${prefix}: ${details}` : prefix },
    { status: 400 },
  )
}

export type NotificationActionsPayload = { actions?: Array<{ commandId?: string | null }> | null }

/**
 * Reject an API-supplied action that carries a `commandId`.
 *
 * Command-backed actions run with the clicking user's identity, so only server code may attach
 * them, from the notification type definition. Called after payload validation and before the
 * mutation guard or the service write.
 */
export async function rejectNotificationActionCommands(
  data: NotificationActionsPayload,
): Promise<Response | null> {
  if (!data.actions?.some((action) => action.commandId)) return null
  const { t } = await resolveTranslations()
  return Response.json(
    {
      error: t(
        'notifications.error.actionCommandNotAllowed',
        'Notification actions created through the API cannot run commands',
      ),
      code: NOTIFICATION_ACTION_COMMAND_NOT_ALLOWED_ERROR_CODE,
    },
    { status: 400 },
  )
}

export function notificationCrudErrorResponse(error: unknown): Response | null {
  if (!isCrudHttpError(error)) return null
  return Response.json(error.body ?? { error: 'Notification request failed' }, {
    status: error.status,
    ...(error.headers ? { headers: error.headers } : {}),
  })
}

/**
 * Machine-readable discriminator for the tenant-scope rejection, mirroring
 * `ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE`. Without it a client cannot tell an unresolved scope
 * apart from an ordinary permission denial, since both are a 403 carrying only a message.
 */
export const TENANT_SCOPE_REQUIRED_ERROR_CODE = 'tenant_scope_required'

/**
 * Fail closed when a request cannot be resolved to a tenant.
 *
 * `resolveNotificationContext` falls back to `''` when neither the organization scope nor the auth
 * context yields a tenant — reachable for a genuinely tenant-less principal such as an unscoped
 * super-admin API key. `notifications.tenant_id` is a NOT NULL uuid, so that `''` makes the driver
 * reject every read and write built from the scope; dropping the tenant predicate instead would
 * leave `recipientUserId` as the only thing keeping a read inside one tenant.
 *
 * Unlike the audit-log read guard there is no `isSuperAdmin` escape hatch: notification rows are
 * per-recipient and per-tenant, so there is no cross-tenant read mode to preserve.
 *
 * Plain truthiness is deliberate — it matches the `?? ''` sentinel and also rejects a null or
 * omitted tenant reaching this helper from a caller that builds its own scope.
 */
export async function requireResolvedNotificationTenantScope(
  scope: { tenantId?: string | null },
): Promise<Response | null> {
  if (scope.tenantId) return null
  const { t } = await resolveTranslations()
  return Response.json(
    {
      error: t('api.errors.forbidden', 'Forbidden'),
      code: TENANT_SCOPE_REQUIRED_ERROR_CODE,
    },
    { status: 403 },
  )
}

/**
 * Resolve notification service and scope from a request.
 * Centralizes the common pattern used across all notification API routes.
 */
export async function resolveNotificationContext(req: Request): Promise<NotificationRequestContext> {
  const { ctx } = await resolveRequestContext(req)
  const organizationScope = await resolveOrganizationScopeForRequest({
    container: ctx.container,
    auth: ctx.auth,
    request: req,
    ...(ctx.selectedOrganizationId === undefined
      ? {}
      : { selectedId: ctx.selectedOrganizationId }),
  })
  const tenantId = organizationScope.tenantId ?? ctx.auth?.tenantId ?? ''
  const organizationId = organizationScope.selectedId
  const organizationIds = organizationScope.filterIds
  ctx.organizationScope = organizationScope
  ctx.selectedOrganizationId = organizationId
  ctx.organizationIds = organizationIds
  return {
    service: resolveNotificationService(ctx.container),
    scope: {
      tenantId,
      // The *creator's* org (the shared resolver already falls back to the caller's own org when
      // nothing is selected), and the push strategy later scopes the recipient's device lookup to
      // it. Same-org and self-notify (the common paths) match; a cross-org notify — an admin in
      // org A notifying a user whose devices live in org B — won't match the recipient's devices,
      // so push is silently dropped for that case. Same for a deliberate all-organizations
      // selection, which stays tenant-level (org=null) and so only reaches null-org devices.
      // In-app delivery is unaffected. If cross-org push is ever required, scope the device
      // lookup by the recipient's org instead.
      organizationId,
      organizationIds,
      ...(organizationScope.selectionRejected ? { selectionRejected: true } : {}),
      userId: ctx.auth?.sub ?? null,
    },
    ctx,
  }
}

export type GuardedNotificationContext =
  | ({ ok: true } & NotificationRequestContext)
  | { ok: false; response: Response }

/**
 * Resolve the notification context and reject the request when it has no tenant.
 *
 * Writes are structurally safe because every one of them funnels through
 * `runGuardedNotificationWrite`. Reads have no such choke point, so they resolve their context
 * through this wrapper instead: a route that forgets to check cannot compile past the discriminated
 * result, which makes the guard impossible to skip by omission rather than by convention.
 */
export async function resolveGuardedNotificationContext(req: Request): Promise<GuardedNotificationContext> {
  const resolved = await resolveNotificationContext(req)
  const tenantScopeGuard = await requireResolvedNotificationTenantScope(resolved.scope)
  if (tenantScopeGuard) return { ok: false, response: tenantScopeGuard }
  return { ok: true, ...resolved }
}

/**
 * Mutation-guard options for a notification write.
 */
export interface NotificationMutationGuardOptions {
  resourceKind: string
  resourceId?: string | null
  operation: 'create' | 'update' | 'delete' | 'custom'
  payload?: Record<string, unknown> | null
}

export type GuardedNotificationWriteResult<T> =
  | { ok: true; result: T }
  | { ok: false; response: Response }

/**
 * Run a notification write through the mutation guard lifecycle.
 * Validates before the mutation, performs the write, then runs after-success
 * hooks only when the write succeeded and the guard requested them. Returns the
 * guard's own block response when validation fails so authorization behavior and
 * conflict shapes are preserved.
 */
export async function runGuardedNotificationWrite<T>(
  container: AwilixContainer,
  scope: NotificationScope,
  req: Request,
  options: NotificationMutationGuardOptions,
  write: () => Promise<T>,
  getResourceId?: (result: T) => string,
): Promise<GuardedNotificationWriteResult<T>> {
  const tenantScopeGuard = await requireResolvedNotificationTenantScope(scope)
  if (tenantScopeGuard) {
    return { ok: false, response: tenantScopeGuard }
  }

  const guarded = await runRouteMutationGuards({
    container,
    req,
    auth: {
      userId: scope.userId ?? '',
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    },
    input: {
      resourceKind: options.resourceKind,
      resourceId: options.resourceId ?? null,
      operation: options.operation,
      mutationPayload: options.payload ?? null,
    },
  })
  if (!guarded.ok) {
    return { ok: false, response: guarded.response }
  }

  const result = await write()

  if (getResourceId) {
    await guarded.runAfterSuccess(getResourceId(result))
  } else {
    await guarded.runAfterSuccess()
  }

  return { ok: true, result }
}

/**
 * Create a POST handler for bulk notification creation routes.
 * Used by batch, role, and feature notification endpoints.
 */
export function createBulkNotificationRoute<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  serviceMethod: 'createBatch' | 'createForRole' | 'createForFeature'
) {
  return async function POST(req: Request) {
    const { service, scope, ctx } = await resolveNotificationContext(req)

    const body = await req.json().catch(() => ({}))
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      return notificationValidationErrorResponse(parsed.error)
    }
    const commandRejection = await rejectNotificationActionCommands(parsed.data as NotificationActionsPayload)
    if (commandRejection) return commandRejection

    try {
      const guarded = await runGuardedNotificationWrite(
        ctx.container,
        scope,
        req,
        {
          resourceKind: NOTIFICATION_RESOURCE_KIND,
          operation: 'create',
          payload: parsed.data as Record<string, unknown>,
        },
        () => service[serviceMethod](parsed.data as never, scope),
      )
      if (!guarded.ok) return guarded.response
      const notifications = guarded.result

      return Response.json({
        ok: true,
        count: notifications.length,
        ids: notifications.map((n) => n.id),
      }, { status: 201 })
    } catch (error) {
      const errorResponse = notificationCrudErrorResponse(error)
      if (errorResponse) return errorResponse
      throw error
    }
  }
}

/**
 * Create OpenAPI spec for bulk notification creation routes.
 */
export function createBulkNotificationOpenApi<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  summary: string,
  description?: string
) {
  return {
    POST: {
      summary,
      description,
      tags: ['Notifications'],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema,
          },
        },
      },
      responses: {
        201: {
          description: 'Notifications created',
          content: {
            'application/json': {
              schema: z.object({
                ok: z.boolean(),
                count: z.number(),
                ids: z.array(z.string().uuid()),
              }),
            },
          },
        },
        400: {
          description: `Invalid payload, or an action carries a \`commandId\` (code: ${NOTIFICATION_ACTION_COMMAND_NOT_ALLOWED_ERROR_CODE})`,
          content: {
            'application/json': {
              schema: actionConflictResponseSchema,
            },
          },
        },
      },
    },
  }
}

/**
 * Create a PUT handler for single notification action routes.
 * Used by read and dismiss endpoints.
 */
export function createSingleNotificationActionRoute(
  serviceMethod: 'markAsRead' | 'dismiss'
) {
  return async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params
    const { service, scope, ctx } = await resolveNotificationContext(req)

    try {
      const guarded = await runGuardedNotificationWrite(
        ctx.container,
        scope,
        req,
        {
          resourceKind: NOTIFICATION_RESOURCE_KIND,
          resourceId: id,
          operation: 'update',
        },
        () => service[serviceMethod](id, scope),
      )
      if (!guarded.ok) return guarded.response
    } catch (error) {
      const errorResponse = notificationCrudErrorResponse(error)
      if (errorResponse) return errorResponse
      throw error
    }

    return Response.json({ ok: true })
  }
}

/**
 * Create OpenAPI spec for single notification action routes.
 */
export function createSingleNotificationActionOpenApi(
  summary: string,
  description: string
) {
  return {
    PUT: {
      summary,
      tags: ['Notifications'],
      parameters: [
        {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        },
      ],
      responses: {
        200: {
          description,
          content: {
            'application/json': {
              schema: z.object({ ok: z.boolean() }),
            },
          },
        },
      },
    },
  }
}
