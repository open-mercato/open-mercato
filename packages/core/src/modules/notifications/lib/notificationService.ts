import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, sql } from 'kysely'
import { isOrganizationAccessAllowed } from '@open-mercato/shared/lib/auth/organizationAccess'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { Notification, type NotificationStatus } from '../data/entities'
import {
  createCustomerUserNotificationSchema,
  type CreateNotificationInput,
  type CreateBatchNotificationInput,
  type CreateCustomerUserNotificationInput,
  type CreateRoleNotificationInput,
  type CreateFeatureNotificationInput,
  type ExecuteActionInput,
} from '../data/validators'
import {
  NOTIFICATION_ACTION_ALREADY_EXECUTED_ERROR_CODE,
  NOTIFICATION_ACTION_FORBIDDEN_ERROR_CODE,
  type NotificationAction,
  type NotificationPollData,
  type NotificationTypeAction,
} from '@open-mercato/shared/modules/notifications/types'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { NOTIFICATION_EVENTS, NOTIFICATION_SSE_EVENTS } from './events'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  buildNotificationEntity,
  emitNotificationCreated,
  type NotificationContentInput,
  type NotificationTenantContext,
} from './notificationFactory'
import { toNotificationDto } from './notificationMapper'
import { buildNotificationReadScopeSql, buildNotificationReadScopeWhere } from './notificationScope'
import {
  getRecipientUserIdsForFeature,
  getRecipientUserIdsForRole,
  getScopedCustomerUserRecipientIds,
  getScopedNotificationRecipientUserIds,
} from './notificationRecipients'
import { IN_APP_CHANNEL } from './strategies/in-app-delivery-strategy'
import { assertSafeNotificationHref, sanitizeNotificationActions } from './safeHref'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getNotificationType } from './notification-type-registry'
import { getNotificationTypeOverrides, type NotificationTypeOverrides } from './typeOverrides'
import { getNotificationDeliveryStrategies } from './deliveryStrategies'
import { resolveEffectiveChannels } from './shouldDeliver'
import {
  createNotificationPreferenceService,
  type NotificationPreferenceService,
} from './notificationPreferenceService'
import { inAppVisibleFilter, inAppVisibleSql, isInAppVisible } from './notificationVisibility'

const logger = createLogger('notifications').child({ component: 'service' })
const FEATURE_AUTHORIZATION_BATCH_SIZE = 200

function debug(message: string, ...details: unknown[]): void {
  logger.debug(message, details.length ? { details } : undefined)
}

function getDb(em: EntityManager): Kysely<any> {
  return em.getKysely<any>()
}

const UNIQUE_NOTIFICATION_ACTIVE_STATUSES: NotificationStatus[] = ['unread', 'read', 'actioned']
const NOTIFICATION_RESOURCE_KIND = 'notifications.notification'
const builtInCommandGuardKinds = new Map([
  ['staff.leave-requests.accept', 'staff.leave_request'],
  ['staff.leave-requests.reject', 'staff.leave_request'],
  ['workflows.tasks.complete', 'workflows.user_task'],
])

function normalizeOrgScope(organizationId: string | null | undefined): string | null {
  return organizationId ?? null
}

async function invalidateNotificationCache(
  container: NotificationServiceDeps['container'],
  ctx: Pick<NotificationServiceContext, 'tenantId' | 'organizationId'>,
  reason: string,
  notificationId?: string,
): Promise<void> {
  if (!container) return
  await invalidateCrudCache(
    container as Parameters<typeof invalidateCrudCache>[0],
    NOTIFICATION_RESOURCE_KIND,
    {
      id: notificationId,
      tenantId: ctx.tenantId,
      organizationId: normalizeOrgScope(ctx.organizationId),
    },
    ctx.tenantId,
    reason,
  )
}

async function assertNotificationRecipientsInScope(
  em: EntityManager,
  recipientUserIds: string[],
  ctx: NotificationServiceContext,
): Promise<void> {
  const scopedRecipientUserIds = await getScopedNotificationRecipientUserIds(
    getDb(em),
    ctx.tenantId,
    normalizeOrgScope(ctx.organizationId),
    recipientUserIds,
  )

  if (scopedRecipientUserIds.length !== recipientUserIds.length) {
    throw new CrudHttpError(404, { error: 'Notification recipient not found' })
  }
}

async function customerRecipientNotFound(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(404, {
    error: translate('notifications.error.recipientNotFound', 'Notification recipient not found'),
  })
}

async function assertCustomerUserRecipientsInScope(
  em: EntityManager,
  recipientCustomerUserIds: string[],
  ctx: NotificationServiceContext,
): Promise<void> {
  const organizationId = normalizeOrgScope(ctx.organizationId)
  if (!organizationId) {
    throw await customerRecipientNotFound()
  }
  const scopedRecipientIds = await getScopedCustomerUserRecipientIds(
    getDb(em),
    ctx.tenantId,
    organizationId,
    recipientCustomerUserIds,
  )

  if (scopedRecipientIds.length !== recipientCustomerUserIds.length) {
    throw await customerRecipientNotFound()
  }
}

function actionAlreadyExecuted(): CrudHttpError {
  return new CrudHttpError(409, {
    error: 'Notification action already executed',
    code: NOTIFICATION_ACTION_ALREADY_EXECUTED_ERROR_CODE,
  })
}

async function actionForbidden(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(403, {
    error: translate('notifications.error.actionForbidden', 'You are not allowed to run this notification action'),
    code: NOTIFICATION_ACTION_FORBIDDEN_ERROR_CODE,
  })
}

/**
 * The command action the notification's registered type declares for a stored action: same action
 * id (across `actions` and `optionalActions`) and same `commandId`. Anything else is not dispatched.
 */
function findDeclaredCommandAction(type: string, action: NotificationAction): NotificationTypeAction | null {
  const definition = getNotificationType(type)
  if (!definition) return null
  const declared = [...definition.actions, ...(definition.optionalActions ?? [])]
    .find((candidate) => candidate.id === action.id)
  if (!declared?.commandId || declared.commandId !== action.commandId) return null
  return declared
}

function applyNotificationContent(
  notification: Notification,
  input: NotificationContentInput,
  recipientUserId: string,
  ctx: NotificationTenantContext,
  channels: string[] | null,
) {
  const actions = sanitizeNotificationActions(input.actions)
  const linkHref = assertSafeNotificationHref(input.linkHref)

  notification.recipientUserId = recipientUserId
  notification.type = input.type
  notification.titleKey = input.titleKey
  notification.bodyKey = input.bodyKey
  notification.titleVariables = input.titleVariables
  notification.bodyVariables = input.bodyVariables
  notification.title = input.title || input.titleKey || ''
  notification.body = input.body
  notification.icon = input.icon
  notification.severity = input.severity ?? 'info'
  notification.actionData = actions
    ? {
        actions,
        primaryActionId: input.primaryActionId,
      }
    : null
  notification.sourceModule = input.sourceModule
  notification.sourceEntityType = input.sourceEntityType
  notification.sourceEntityId = input.sourceEntityId
  notification.linkHref = linkHref
  notification.groupKey = input.groupKey
  notification.channels = channels
  notification.expiresAt = input.expiresAt ? new Date(input.expiresAt) : null
  notification.tenantId = ctx.tenantId
  notification.organizationId = normalizeOrgScope(ctx.organizationId)
  notification.status = 'unread'
  notification.readAt = null
  notification.actionedAt = null
  notification.dismissedAt = null
  notification.actionTaken = null
  notification.actionResult = null
  notification.createdAt = new Date()
}

async function findScopedNotificationOrThrow(
  em: EntityManager,
  notificationId: string,
  ctx: NotificationServiceContext,
): Promise<Notification> {
  const notification = await findOneWithDecryption(
    em,
    Notification,
    {
      id: notificationId,
      recipientUserId: ctx.userId,
      tenantId: ctx.tenantId,
    },
    undefined,
    {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId ?? null,
    },
  )
  if (!notification) {
    throw new CrudHttpError(404, { error: 'Notification not found' })
  }
  return notification
}

// Recipient-targeted browser events without an organization use the SSE bridge's legacy
// audience (tenant plus recipients). Their wildcard subscribers still receive no routing scope.
function notificationSseScope(source: NotificationTenantContext) {
  return source.organizationId == null ? undefined : organizationEventScope(source)
}

async function emitNotificationSseEvents(
  eventBus: { emit: (event: string, payload: unknown, options?: ReturnType<typeof organizationEventScope>) => Promise<void> },
  notifications: Notification[],
  ctx: NotificationServiceContext,
): Promise<void> {
  // Live bell updates only for notifications actually delivered to the in-app channel; the others
  // exist as records but must not bump anyone's badge/inbox.
  const visible = notifications.filter((notification) => isInAppVisible(notification.channels, notification.expiresAt))
  if (visible.length === 0) return

  const visibleRecipientUserIds = Array.from(new Set(visible.map((n) => n.recipientUserId)))
  await eventBus.emit(NOTIFICATION_SSE_EVENTS.BATCH_CREATED, {
    tenantId: ctx.tenantId,
    organizationId: normalizeOrgScope(ctx.organizationId),
    recipientUserIds: visibleRecipientUserIds,
    count: visible.length,
  }, notificationSseScope(ctx))

  for (const notification of visible) {
    await eventBus.emit(NOTIFICATION_SSE_EVENTS.CREATED, {
      tenantId: notification.tenantId,
      organizationId: notification.organizationId ?? null,
      recipientUserId: notification.recipientUserId,
      notification: toNotificationDto(notification),
    }, notificationSseScope(notification))
  }
}

type NotificationWrite = {
  notification: Notification
  refreshed: boolean
}

async function createOrRefreshNotification(
  em: EntityManager,
  input: NotificationContentInput,
  recipientUserId: string,
  ctx: NotificationTenantContext,
  channels: string[] | null,
): Promise<NotificationWrite> {
  if (input.groupKey && input.groupKey.trim().length > 0) {
    const orgScope = normalizeOrgScope(ctx.organizationId) ?? 'global'
    const lockKey = `notifications:${ctx.tenantId}:${orgScope}:${recipientUserId}:${input.type}:${input.groupKey}`
    try {
      const db = getDb(em)
      await sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`.execute(db)
    } catch {
      // If advisory locks are unavailable, continue with best-effort dedupe.
    }

    const existing = await em.findOne(Notification, {
      recipientUserId,
      tenantId: ctx.tenantId,
      organizationId: normalizeOrgScope(ctx.organizationId),
      type: input.type,
      groupKey: input.groupKey,
      status: { $in: UNIQUE_NOTIFICATION_ACTIVE_STATUSES },
    }, {
      orderBy: { createdAt: 'desc' },
    })

    if (existing) {
      applyNotificationContent(existing, input, recipientUserId, ctx, channels)
      return { notification: existing, refreshed: true }
    }
  }

  return { notification: buildNotificationEntity(em, input, recipientUserId, ctx, channels), refreshed: false }
}

export interface NotificationServiceContext {
  tenantId: string
  organizationId?: string | null
  organizationIds?: string[] | null
  userId?: string | null
  request?: Request
  actorRoles?: string[]
}

export type CreateFeatureNotificationServiceInput = CreateFeatureNotificationInput & {
  restrictRecipientsToOrganization?: boolean
  /**
   * Features a recipient must hold besides `requiredFeature` (wildcard-aware RBAC).
   * Checked by the organization-restricted fan-out, so it requires
   * `restrictRecipientsToOrganization: true`; without it the fan-out is skipped.
   */
  additionalRequiredFeatures?: string[]
}

export type CreateBatchNotificationOptions = {
  skipExistingGroup?: boolean
}

export interface NotificationService {
  create(input: CreateNotificationInput, ctx: NotificationServiceContext): Promise<Notification>
  createBatch(input: CreateBatchNotificationInput, ctx: NotificationServiceContext, options?: CreateBatchNotificationOptions): Promise<Notification[]>
  createForRole(input: CreateRoleNotificationInput, ctx: NotificationServiceContext): Promise<Notification[]>
  createForFeature(input: CreateFeatureNotificationServiceInput, ctx: NotificationServiceContext): Promise<Notification[]>
  /**
   * Creates in-app (portal bell) notifications for customer portal users. Recipients must be active,
   * non-deleted `customer_users` of the context tenant and organization; any other id rejects the
   * whole call with 404. Rows are stored with `channels: ['in_app']` and never dispatched to email or
   * push, so only the live SSE events (`notifications.notification.created` / `batch_created`) fire.
   */
  createForCustomerUsers?(
    input: CreateCustomerUserNotificationInput,
    ctx: NotificationServiceContext,
  ): Promise<Notification[]>
  markAsRead(notificationId: string, ctx: NotificationServiceContext): Promise<Notification>
  markAllAsRead(ctx: NotificationServiceContext): Promise<number>
  dismiss(notificationId: string, ctx: NotificationServiceContext): Promise<Notification>
  restoreDismissed(
    notificationId: string,
    status: 'read' | 'unread' | undefined,
    ctx: NotificationServiceContext
  ): Promise<Notification>
  executeAction(
    notificationId: string,
    input: ExecuteActionInput,
    ctx: NotificationServiceContext
  ): Promise<{ notification: Notification; result: unknown }>
  getUnreadCount(ctx: NotificationServiceContext): Promise<number>
  getPollData(ctx: NotificationServiceContext, since?: string): Promise<NotificationPollData>
  cleanupExpired(): Promise<number>
  deleteBySource(
    sourceEntityType: string,
    sourceEntityId: string,
    ctx: NotificationServiceContext
  ): Promise<number>
  deleteByGroupKey?(
    type: string,
    groupKey: string,
    ctx: NotificationServiceContext
  ): Promise<number>
}

export interface NotificationServiceDeps {
  em: EntityManager
  eventBus: { emit: (event: string, payload: unknown, options?: ReturnType<typeof organizationEventScope>) => Promise<void> }
  commandBus?: {
    execute: (
      commandId: string,
      options: { input: unknown; ctx: unknown; metadata?: unknown }
    ) => Promise<{ result: unknown }>
  }
  container?: { resolve: (name: string) => unknown }
}

export function createNotificationService(deps: NotificationServiceDeps): NotificationService {
  const { em: rootEm, eventBus, commandBus, container } = deps

  /**
   * Whether the clicking user holds every feature a declared notification action requires.
   * Fails closed: no user, no container, or a failing RBAC check denies the action.
   */
  const userHoldsActionFeatures = async (
    requiredFeatures: string[] | undefined,
    scopeCtx: NotificationServiceContext,
  ): Promise<boolean> => {
    if (!requiredFeatures || requiredFeatures.length === 0) return true
    if (!scopeCtx.userId || !container) return false
    try {
      const rbacService = container.resolve('rbacService') as {
        userHasAllFeatures: (
          userId: string,
          features: string[],
          scope: { tenantId: string | null; organizationId: string | null },
        ) => Promise<boolean>
      }
      const allowed = await rbacService.userHasAllFeatures(
        scopeCtx.userId,
        requiredFeatures,
        { tenantId: scopeCtx.tenantId, organizationId: scopeCtx.organizationId ?? null },
      )
      return allowed === true
    } catch (err) {
      getTelemetryRuntime()?.reportError(err, {
        module: 'notifications',
        code: 'notifications.action_feature_check_failed',
      })
      return false
    }
  }

  /**
   * Resolves the authoritative delivery-channel set for one recipient at create time — the single
   * gate that folds per-send target, per-type eligibility, registered strategies, and the
   * recipient's per-channel preferences (`nonOptOut` bypasses opt-out). Stored on the row and
   * replayed by the dispatcher; `in_app` membership also drives bell/inbox visibility.
   *
   * Returns `null` (⇒ "all channels", legacy behavior) when no delivery strategies are registered
   * (e.g. a minimal bootstrap/test), so notifications never become silently undeliverable/invisible
   * in an environment that simply hasn't wired the seam.
   */
  const resolveChannelsFor = async (
    content: NotificationContentInput,
    recipientUserId: string,
    scopeCtx: NotificationServiceContext,
    preferences: NotificationPreferenceService = createNotificationPreferenceService({ em: rootEm.fork() }),
    typeOverrides?: NotificationTypeOverrides | null,
  ): Promise<string[] | null> => {
    const registeredChannels = getNotificationDeliveryStrategies().map((strategy) => strategy.id)
    if (registeredChannels.length === 0) return null
    // Treat an empty target as "no restriction" (all channels) rather than "no deliverable channel":
    // a programmatic caller that computed an empty array should not silently black-hole the
    // notification. The HTTP layer rejects an empty `channels` outright (see validators.ts).
    const targetChannels = content.channels && content.channels.length > 0 ? content.channels : null
    const overrides = typeOverrides === undefined
      ? (await getNotificationTypeOverrides(rootEm.fork(), scopeCtx.tenantId, [content.type])).get(content.type) ?? null
      : typeOverrides
    return resolveEffectiveChannels({
      typeId: content.type,
      type: getNotificationType(content.type),
      scope: { tenantId: scopeCtx.tenantId, userId: recipientUserId },
      targetChannels,
      registeredChannels,
      preferences,
      channelsOverride: overrides?.channels ?? null,
      nonOptOutOverride: overrides?.nonOptOut ?? null,
    })
  }

  /**
   * Broadcast counterpart of {@link resolveChannelsFor}: resolves the channel set for every recipient
   * up front, BEFORE the write transaction opens, reusing a single forked EM / preference service
   * across the whole set. This keeps the preference reads out of the write transaction (matching
   * `create`, which resolves before its transaction) and avoids one EM fork per recipient on large
   * role/feature broadcasts.
   */
  const resolveChannelsForRecipients = async (
    content: NotificationContentInput,
    recipientUserIds: string[],
    scopeCtx: NotificationServiceContext,
  ): Promise<Array<{ recipientUserId: string; channels: string[] | null }>> => {
    const preferences = createNotificationPreferenceService({ em: rootEm.fork() })
    // Stored overrides are per-type (not per-recipient) — read once for the whole broadcast.
    const typeOverrides =
      (await getNotificationTypeOverrides(rootEm.fork(), scopeCtx.tenantId, [content.type])).get(content.type) ?? null
    const resolved: Array<{ recipientUserId: string; channels: string[] | null }> = []
    for (const recipientUserId of recipientUserIds) {
      resolved.push({
        recipientUserId,
        channels: await resolveChannelsFor(content, recipientUserId, scopeCtx, preferences, typeOverrides),
      })
    }
    return resolved
  }

  const publishBatch = async (writes: NotificationWrite[], ctx: NotificationServiceContext): Promise<Notification[]> => {
    const notifications = writes.map(({ notification }) => notification)
    await invalidateNotificationCache(container, ctx, 'created')
    for (const { notification, refreshed } of writes) {
      await emitNotificationCreated(eventBus, notification, ctx, refreshed)
    }
    await emitNotificationSseEvents(eventBus, notifications, ctx)
    return notifications
  }

  return {
    async create(input, ctx) {
      const { recipientUserId, ...content } = input
      const channels = await resolveChannelsFor(content, recipientUserId, ctx)
      const writeEm = rootEm.fork()
      const { notification, refreshed } = await writeEm.transactional(async (tx) => {
        await assertNotificationRecipientsInScope(tx, [recipientUserId], ctx)
        const write = await createOrRefreshNotification(tx, content, recipientUserId, ctx, channels)
        await tx.flush()
        return write
      })

      await invalidateNotificationCache(container, ctx, 'created')
      await emitNotificationCreated(eventBus, notification, ctx, refreshed)
      if (isInAppVisible(notification.channels, notification.expiresAt)) {
        await eventBus.emit(NOTIFICATION_SSE_EVENTS.CREATED, {
          tenantId: notification.tenantId,
          organizationId: notification.organizationId ?? null,
          recipientUserId: notification.recipientUserId,
          notification: toNotificationDto(notification),
        }, notificationSseScope(notification))
      }

      return notification
    },

    async createBatch(input, ctx, options) {
      if (options?.skipExistingGroup && !input.groupKey?.trim()) {
        throw new Error('[internal] Notification group key is required for deduplicated batch delivery')
      }
      const recipientUserIds = Array.from(new Set(input.recipientUserIds))
      if (options?.skipExistingGroup) recipientUserIds.sort((left, right) => left.localeCompare(right))
      const { recipientUserIds: _recipientUserIds, ...content } = input
      const writes: NotificationWrite[] = []
      const resolved = await resolveChannelsForRecipients(content, recipientUserIds, ctx)
      const writeEm = rootEm.fork()

      await writeEm.transactional(async (tx) => {
        await assertNotificationRecipientsInScope(tx, recipientUserIds, ctx)
        for (const { recipientUserId, channels } of resolved) {
          if (options?.skipExistingGroup) {
            const organizationId = normalizeOrgScope(ctx.organizationId)
            const lockKey = `notifications:${ctx.tenantId}:${organizationId ?? 'global'}:${recipientUserId}:${content.type}:${content.groupKey}`
            await sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`.execute(getDb(tx))
            const existing = await tx.findOne(Notification, {
              recipientUserId,
              tenantId: ctx.tenantId,
              organizationId,
              type: content.type,
              groupKey: content.groupKey,
            })
            if (existing) continue
          }
          writes.push(await createOrRefreshNotification(tx, content, recipientUserId, ctx, channels))
        }
        await tx.flush()
      })

      if (options?.skipExistingGroup && writes.length === 0) return []
      return publishBatch(writes, ctx)
    },

    async createForRole(input, ctx) {
      const em = rootEm.fork()

      const db = getDb(em)
      const roleRecipientUserIds = await getRecipientUserIdsForRole(db, ctx.tenantId, input.roleId)
      let recipientUserIds = roleRecipientUserIds
      const organizationId = ctx.organizationId
      if (organizationId && roleRecipientUserIds.length > 0) {
        if (container) {
          const rbac = container.resolve('rbacService') as Pick<RbacService, 'filterUsersByOrganizationAccess'>
          recipientUserIds = await rbac.filterUsersByOrganizationAccess(roleRecipientUserIds, {
            tenantId: ctx.tenantId,
            organizationId,
          })
        } else {
          recipientUserIds = await getScopedNotificationRecipientUserIds(db, ctx.tenantId, organizationId, roleRecipientUserIds)
        }
      }
      if (recipientUserIds.length === 0) {
        return []
      }

      const { roleId: _roleId, ...content } = input
      const writes: NotificationWrite[] = []
      const uniqueRecipientUserIds = Array.from(new Set(recipientUserIds))
      const resolved = await resolveChannelsForRecipients(content, uniqueRecipientUserIds, ctx)
      const writeEm = rootEm.fork()

      await writeEm.transactional(async (tx) => {
        for (const { recipientUserId, channels } of resolved) {
          writes.push(await createOrRefreshNotification(tx, content, recipientUserId, ctx, channels))
        }
        await tx.flush()
      })

      return publishBatch(writes, ctx)
    },

    async createForCustomerUsers(input, ctx) {
      const parsed = createCustomerUserNotificationSchema.parse(input)
      const { recipientCustomerUserIds, ...content } = parsed
      const uniqueRecipientIds = Array.from(new Set(recipientCustomerUserIds))
      const channels = [IN_APP_CHANNEL]
      const notifications: Notification[] = []
      const writeEm = rootEm.fork()

      await writeEm.transactional(async (tx) => {
        await assertCustomerUserRecipientsInScope(tx, uniqueRecipientIds, ctx)
        for (const recipientId of uniqueRecipientIds) {
          const { notification } = await createOrRefreshNotification(tx, content, recipientId, ctx, channels)
          notifications.push(notification)
        }
        await tx.flush()
      })

      await invalidateNotificationCache(container, ctx, 'created')
      await emitNotificationSseEvents(eventBus, notifications, ctx)

      return notifications
    },

    async createForFeature(input, ctx) {
      const em = rootEm.fork()
      const db = getDb(em)
      const recipientUserIds = await getRecipientUserIdsForFeature(db, ctx.tenantId, input.requiredFeature)

      if (recipientUserIds.length === 0) {
        debug('No users found with feature:', input.requiredFeature, 'in tenant:', ctx.tenantId)
        return []
      }

      const additionalRequiredFeatures = input.additionalRequiredFeatures ?? []
      if (additionalRequiredFeatures.length > 0 && !input.restrictRecipientsToOrganization) {
        logger.warn('Feature fan-out with additional required features skipped because it is not organization-restricted', {
          tenantId: ctx.tenantId,
          requiredFeature: input.requiredFeature,
        })
        return []
      }

      let authorizedRecipientUserIds = recipientUserIds
      if (input.restrictRecipientsToOrganization ?? Boolean(ctx.organizationId)) {
        const uniqueCandidateUserIds = Array.from(new Set(recipientUserIds))
        if (!ctx.organizationId) {
          logger.warn('Organization-restricted feature fan-out skipped because organization scope is missing', {
            tenantId: ctx.tenantId,
            requiredFeature: input.requiredFeature,
          })
          return []
        }

        if (!container) {
          logger.warn('Organization-restricted feature fan-out skipped because the DI container is unavailable', {
            tenantId: ctx.tenantId,
            organizationId: ctx.organizationId,
            requiredFeature: input.requiredFeature,
          })
          return []
        }

        try {
          const rbacService = container.resolve('rbacService') as Pick<RbacService, 'filterUsersByOrganizationFeatures'>
          const allowedRecipientUserIds: string[] = []
          const requiredFeatures = [input.requiredFeature, ...additionalRequiredFeatures]
          const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
          for (let offset = 0; offset < uniqueCandidateUserIds.length; offset += FEATURE_AUTHORIZATION_BATCH_SIZE) {
            const candidates = uniqueCandidateUserIds.slice(offset, offset + FEATURE_AUTHORIZATION_BATCH_SIZE)
            const allowed = await rbacService.filterUsersByOrganizationFeatures(candidates, scope, requiredFeatures)
            allowedRecipientUserIds.push(...allowed)
          }
          authorizedRecipientUserIds = allowedRecipientUserIds
        } catch (err) {
          logger.warn('Organization-restricted feature fan-out skipped because RBAC filtering failed', {
            tenantId: ctx.tenantId,
            organizationId: ctx.organizationId,
            requiredFeature: input.requiredFeature,
            err,
          })
          getTelemetryRuntime()?.reportError(err, {
            module: 'notifications',
            code: 'notifications.feature_fanout_authorization_failed',
          })
          return []
        }

        if (authorizedRecipientUserIds.length === 0) {
          debug('No users found with feature in organization:', input.requiredFeature, ctx.organizationId)
          return []
        }
      }

      debug('Creating notifications for', authorizedRecipientUserIds.length, 'user(s) with feature:', input.requiredFeature)

      const {
        requiredFeature: _requiredFeature,
        restrictRecipientsToOrganization: _restrictRecipientsToOrganization,
        additionalRequiredFeatures: _additionalRequiredFeatures,
        ...content
      } = input
      const writes: NotificationWrite[] = []
      const uniqueRecipientUserIds = Array.from(new Set(authorizedRecipientUserIds))
      const resolved = await resolveChannelsForRecipients(content, uniqueRecipientUserIds, ctx)
      const writeEm = rootEm.fork()

      await writeEm.transactional(async (tx) => {
        for (const { recipientUserId, channels } of resolved) {
          writes.push(await createOrRefreshNotification(tx, content, recipientUserId, ctx, channels))
        }
        await tx.flush()
      })

      return publishBatch(writes, ctx)
    },

    async markAsRead(notificationId, ctx) {
      const em = rootEm.fork()
      const notification = await findScopedNotificationOrThrow(em, notificationId, ctx)

      if (notification.status === 'unread') {
        notification.status = 'read'
        notification.readAt = new Date()
        await em.flush()

        await invalidateNotificationCache(container, ctx, 'updated', notification.id)
        await eventBus.emit(NOTIFICATION_EVENTS.READ, {
          notificationId: notification.id,
          userId: ctx.userId,
          tenantId: ctx.tenantId,
        }, organizationEventScope(notification))
      }

      return notification
    },

    async markAllAsRead(ctx) {
      const em = rootEm.fork()
      let update = getDb(em)
        .updateTable('notifications')
        .set({ status: 'read', read_at: sql`now()` })
        .where('recipient_user_id', '=', ctx.userId)
        .where('tenant_id', '=', ctx.tenantId)
        .where('status', '=', 'unread')
        .where(inAppVisibleSql())

      const organizationScope = buildNotificationReadScopeSql(ctx)
      if (organizationScope) {
        update = update.where(organizationScope)
      } else if (ctx.organizationId) {
        update = update.where('organization_id', '=', ctx.organizationId)
      }

      // Use the rows this statement changed so concurrent requests do not emit duplicate events.
      const updatedRows = await update.returning('id').execute() as Array<{ id: string }>
      if (!updatedRows.length) return 0

      await invalidateNotificationCache(container, ctx, 'updated')

      const notifications = await findWithDecryption(em, Notification, {
        id: { $in: updatedRows.map((row) => row.id) },
        tenantId: ctx.tenantId,
        recipientUserId: ctx.userId,
      }, undefined, {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId ?? null,
      })

      for (const notification of notifications) {
        await eventBus.emit(NOTIFICATION_EVENTS.READ, {
          notificationId: notification.id,
          userId: ctx.userId,
          tenantId: ctx.tenantId,
        }, organizationEventScope(notification))

        await eventBus.emit(NOTIFICATION_SSE_EVENTS.CREATED, {
          tenantId: notification.tenantId,
          organizationId: notification.organizationId ?? null,
          recipientUserId: notification.recipientUserId,
          notification: toNotificationDto(notification),
        }, notificationSseScope(notification))
      }

      return updatedRows.length
    },

    async dismiss(notificationId, ctx) {
      const em = rootEm.fork()
      const notification = await findScopedNotificationOrThrow(em, notificationId, ctx)

      notification.status = 'dismissed'
      notification.dismissedAt = new Date()
      await em.flush()

      await invalidateNotificationCache(container, ctx, 'updated', notification.id)
      await eventBus.emit(NOTIFICATION_EVENTS.DISMISSED, {
        notificationId: notification.id,
        userId: ctx.userId,
        tenantId: ctx.tenantId,
      }, organizationEventScope(notification))

      return notification
    },

    async restoreDismissed(notificationId, status, ctx) {
      const em = rootEm.fork()
      const notification = await findScopedNotificationOrThrow(em, notificationId, ctx)

      if (notification.status !== 'dismissed') {
        return notification
      }

      // A dismissed notification whose action already ran comes back as `actioned`,
      // whatever the caller asked for: `actioned_at` outlives the dismissal.
      const targetStatus: NotificationStatus = notification.actionedAt != null ? 'actioned' : status ?? 'read'
      notification.status = targetStatus
      notification.dismissedAt = null

      if (targetStatus === 'unread') {
        notification.readAt = null
      } else if (!notification.readAt) {
        notification.readAt = new Date()
      }

      await em.flush()

      await invalidateNotificationCache(container, ctx, 'updated', notification.id)
      await eventBus.emit(NOTIFICATION_EVENTS.RESTORED, {
        notificationId: notification.id,
        userId: ctx.userId,
        tenantId: ctx.tenantId,
        status: targetStatus,
      }, organizationEventScope(notification))

      return notification
    },

    async executeAction(notificationId, input, ctx) {
      const em = rootEm.fork()
      const notification = await findScopedNotificationOrThrow(em, notificationId, ctx)

      const actionData = notification.actionData
      const action = actionData?.actions?.find((a) => a.id === input.actionId)

      if (!action) {
        throw new Error('Action not found')
      }

      // Reject an already-actioned notification before dispatching the command,
      // so a retry or double-click cannot re-run the side effect. `actioned_at` is
      // the durable marker: `status` is overwritten by a dismissal.
      if (notification.status === 'actioned' || notification.actionedAt != null) {
        throw actionAlreadyExecuted()
      }

      let target: {
        userId: string
        resourceKind: string
        resourceId: string
        operation: 'create' | 'update' | 'delete'
        authorize: NonNullable<NotificationTypeAction['mutationGuard']>['authorize']
      } | undefined
      const targetOrganizationId = notification.organizationId ?? null
      const targetOrganizationIds = targetOrganizationId ? [targetOrganizationId] : []
      const targetOrganizationScope = {
        tenantId: ctx.tenantId,
        selectedId: targetOrganizationId,
        filterIds: targetOrganizationIds,
        allowedIds: targetOrganizationIds,
      }
      const commandInput: Record<string, unknown> = {
        ...input.payload,
        id: notification.sourceEntityId,
      }

      if (action.commandId) {
        const declared = findDeclaredCommandAction(notification.type, action)
        const allowedOrganizationIds = ctx.organizationIds === undefined
          ? (ctx.organizationId ? [ctx.organizationId] : [])
          : ctx.organizationIds
        if (!declared || !ctx.userId || !ctx.tenantId || !container || !commandBus
          || targetOrganizationId !== (ctx.organizationId ?? null)
          || !isOrganizationAccessAllowed({ isSuperAdmin: false, allowedOrganizationIds, targetOrganizationId })
          || !(await userHoldsActionFeatures(declared.requiredFeatures, { ...ctx, organizationId: targetOrganizationId }))) {
          throw await actionForbidden()
        }
        const sourceKind = notification.sourceEntityType?.replace(/:/g, '.').trim()
        const builtInKind = builtInCommandGuardKinds.get(action.commandId)
        const resourceKind = (declared.mutationGuard?.resourceKind ?? builtInKind)?.trim()
        const resourceId = notification.sourceEntityId
        const operation = declared.mutationGuard?.operation ?? 'update'
        if (!resourceKind || !resourceId) throw await actionForbidden()
        if (builtInKind && (sourceKind !== builtInKind || resourceKind !== builtInKind || operation !== 'update')) {
          throw await actionForbidden()
        }

        target = { userId: ctx.userId, resourceKind, resourceId, operation, authorize: declared.mutationGuard?.authorize }
      }

      const actionedAt = new Date()
      const previousStatus = notification.status
      const previousActionedAt = notification.actionedAt ?? null
      const previousActionTaken = notification.actionTaken ?? null

      // Atomically claim the notification so only one concurrent request can run
      // the side-effecting command. The conditional UPDATE matches only while the
      // notification has not been actioned yet; a losing request updates 0 rows.
      const claim = getDb(em)
        .updateTable('notifications' as any)
        .set({
          status: 'actioned',
          actioned_at: actionedAt,
          action_taken: input.actionId,
        } as any)
        .where('id' as any, '=', notification.id)
        .where('recipient_user_id' as any, '=', ctx.userId as any)
        .where('tenant_id' as any, '=', ctx.tenantId)
        .where('status' as any, '!=', 'actioned')
        .where('actioned_at' as any, 'is', null)
        .where(sql<boolean>`action_data is not distinct from ${JSON.stringify(actionData ?? null)}::jsonb`)
      const scopedClaim = target
        ? claim
          .where('type', '=', notification.type)
          .where('organization_id', 'is not distinct from', targetOrganizationId)
          .where('source_entity_type', 'is not distinct from', notification.sourceEntityType ?? null)
          .where('source_entity_id', 'is not distinct from', notification.sourceEntityId ?? null)
        : claim
      const claimResult = (await scopedClaim.executeTakeFirst()) as { numUpdatedRows?: bigint | number } | undefined

      if (Number(claimResult?.numUpdatedRows ?? 0) === 0) {
        throw actionAlreadyExecuted()
      }

      // The claim is provisional: if the side-effecting command fails, the action
      // never actually completed, so release the claim to its prior state. This
      // lets the user retry the action instead of the notification being locked as
      // `actioned` forever. The claim is owned through its own `actioned_at` and
      // `action_taken`, not through `status`: a dismissal that lands while the
      // command runs overwrites `status`, and the release must still clear the
      // claim then — while leaving that dismissal in place.
      const releaseClaim = async () => {
        await getDb(em)
          .updateTable('notifications' as any)
          .set({
            status: sql`case when status = 'actioned' then ${previousStatus} else status end`,
            actioned_at: previousActionedAt,
            action_taken: previousActionTaken,
          } as any)
          .where('id' as any, '=', notification.id)
          .where('recipient_user_id' as any, '=', ctx.userId as any)
          .where('tenant_id' as any, '=', ctx.tenantId)
          .where('actioned_at' as any, '=', actionedAt)
          .where('action_taken' as any, '=', input.actionId)
          .executeTakeFirst()
      }

      let result: unknown = null

      if (target && action.commandId && commandBus && container) {
        const commandCtx: CommandRuntimeContext = {
          container: container as CommandRuntimeContext['container'],
          auth: {
            sub: target.userId,
            tenantId: ctx.tenantId,
            orgId: targetOrganizationId,
            ...(ctx.actorRoles ? { roles: ctx.actorRoles } : {}),
          },
          organizationScope: targetOrganizationScope,
          selectedOrganizationId: targetOrganizationId,
          organizationIds: targetOrganizationIds,
          request: ctx.request,
        }

        let commandResult: { result: unknown }
        let targetGuard: Awaited<ReturnType<typeof runRouteMutationGuards>>
        try {
          if (target.authorize) {
            const authorized = await target.authorize(target.resourceId, commandCtx).catch((error: unknown) => {
              getTelemetryRuntime()?.reportError(error, {
                module: 'notifications',
                code: 'notifications.action_target_authorization_failed',
              })
              return false
            })
            if (!authorized) throw await actionForbidden()
          }
          targetGuard = await runRouteMutationGuards({
            container: commandCtx.container,
            req: ctx.request ?? { method: 'POST', headers: new Headers() },
            legacyOperation: target.operation,
            auth: {
              userId: target.userId,
              tenantId: ctx.tenantId,
              organizationId: targetOrganizationId,
              organizationScope: targetOrganizationScope,
            },
            input: {
              resourceKind: target.resourceKind,
              resourceId: target.resourceId,
              operation: target.operation,
              mutationPayload: commandInput,
            },
          })
          if (!targetGuard.ok) throw new CrudHttpError(targetGuard.errorStatus, targetGuard.errorBody)
          commandResult = await commandBus.execute(action.commandId, {
            input: { ...commandInput, ...targetGuard.modifiedPayload, id: target.resourceId },
            ctx: commandCtx,
            metadata: {
              tenantId: ctx.tenantId,
              organizationId: targetOrganizationId,
              resourceKind: 'notifications',
            },
          })
        } catch (err) {
          // Never let a rollback failure mask the original command error — the
          // caller needs the real failure to decide whether to retry.
          try {
            await releaseClaim()
          } catch (releaseErr) {
            debug('failed to release notification action claim', releaseErr)
          }
          throw err
        }

        result = commandResult.result
        await targetGuard.runAfterSuccess()
      }

      notification.status = 'actioned'
      notification.actionedAt = actionedAt
      notification.actionTaken = input.actionId
      notification.actionResult = result as Record<string, unknown>

      if (!notification.readAt) {
        notification.readAt = new Date()
      }

      await em.flush()

      await invalidateNotificationCache(container, ctx, 'updated', notification.id)
      await eventBus.emit(NOTIFICATION_EVENTS.ACTIONED, {
        notificationId: notification.id,
        actionId: input.actionId,
        userId: ctx.userId,
        tenantId: ctx.tenantId,
      }, organizationEventScope(notification))

      return { notification, result }
    },

    async getUnreadCount(ctx) {
      const em = rootEm.fork()
      return em.count(Notification, {
        recipientUserId: ctx.userId,
        tenantId: ctx.tenantId,
        status: 'unread',
        $and: [
          buildNotificationReadScopeWhere(ctx),
          inAppVisibleFilter(),
        ],
      })
    },

    async getPollData(ctx, since) {
      const em = rootEm.fork()
      const filters: Record<string, unknown> = {
        recipientUserId: ctx.userId,
        tenantId: ctx.tenantId,
        $and: [
          buildNotificationReadScopeWhere(ctx),
          inAppVisibleFilter(),
        ],
      }

      if (since) {
        // Inclusive bound: a strict `$gt` can miss a notification that shares the last-seen
        // `createdAt` (millisecond precision, not unique). Callers that re-poll with the
        // newest `createdAt` they have seen as `since` must de-duplicate by `id` on their side.
        filters.createdAt = { $gte: new Date(since) }
      }

      const [notifications, unreadCount] = await Promise.all([
        em.find(Notification, filters, {
          orderBy: { createdAt: 'desc' },
          limit: 50,
        }),
        em.count(Notification, {
          recipientUserId: ctx.userId,
          tenantId: ctx.tenantId,
          status: 'unread',
          $and: [
            buildNotificationReadScopeWhere(ctx),
            inAppVisibleFilter(),
          ],
        }),
      ])

      const recent = notifications.map(toNotificationDto)
      // The inclusive bound above re-returns the exact last-seen notification on every poll
      // that has nothing newer, so `hasNew` must require a `createdAt` strictly after `since`
      // rather than just a non-empty result.
      const sinceMs = since ? new Date(since).getTime() : null
      const hasNew = sinceMs != null
        ? notifications.some((notification) => notification.createdAt.getTime() > sinceMs)
        : false

      return {
        unreadCount,
        recent,
        hasNew,
        lastId: recent[0]?.id,
      }
    },

    async cleanupExpired() {
      const em = rootEm.fork()
      const db = getDb(em)

      const affectedScopes = await db
        .selectFrom('notifications' as any)
        .select([
          'tenant_id' as any,
          'organization_id' as any,
        ])
        .where('expires_at' as any, '<', sql`now()`)
        .where('status' as any, 'not in', ['actioned', 'dismissed'])
        .distinct()
        .execute() as Array<{ tenant_id: string; organization_id: string | null }>

      if (!affectedScopes.length) return 0

      const updateResult = await db
        .updateTable('notifications' as any)
        .set({
          status: 'dismissed',
          dismissed_at: sql`now()`,
        } as any)
        .where('expires_at' as any, '<', sql`now()`)
        .where('status' as any, 'not in', ['actioned', 'dismissed'])
        .executeTakeFirst() as { numUpdatedRows?: bigint | number } | undefined

      for (const scope of affectedScopes) {
        await invalidateNotificationCache(container, {
          tenantId: scope.tenant_id,
          organizationId: scope.organization_id,
        }, 'updated')
      }

      return Number(updateResult?.numUpdatedRows ?? 0)
    },

    async deleteBySource(sourceEntityType, sourceEntityId, ctx) {
      const em = rootEm.fork()
      const db = getDb(em)

      const deleteResult = await db
        .deleteFrom('notifications' as any)
        .where('source_entity_type' as any, '=', sourceEntityType)
        .where('source_entity_id' as any, '=', sourceEntityId)
        .where('tenant_id' as any, '=', ctx.tenantId)
        .executeTakeFirst() as { numDeletedRows?: bigint | number } | undefined

      const deletedCount = Number(deleteResult?.numDeletedRows ?? 0)
      if (deletedCount > 0) {
        await invalidateNotificationCache(container, ctx, 'deleted')
      }

      return deletedCount
    },

    async deleteByGroupKey(type, groupKey, ctx) {
      if (!type.trim() || !groupKey.trim()) return 0
      // Fork isolates the bulk delete from any caller-scoped identity map.
      const em = rootEm.fork()
      type NotificationGroupDeleteDb = {
        notifications: {
          type: string
          group_key: string | null
          tenant_id: string
          organization_id: string | null
        }
      }
      const db = em.getKysely<NotificationGroupDeleteDb>()
      const orgScope = normalizeOrgScope(ctx.organizationId)

      let query = db
        .deleteFrom('notifications')
        .where('type', '=', type)
        .where('group_key', '=', groupKey)
        .where('tenant_id', '=', ctx.tenantId)

      query = orgScope
        ? query.where('organization_id', '=', orgScope)
        : query.where('organization_id', 'is', null)

      const deleteResult = await query.executeTakeFirst()
      const deletedCount = Number(deleteResult?.numDeletedRows ?? 0)
      if (deletedCount > 0) {
        await invalidateNotificationCache(container, ctx, 'deleted')
      }

      return deletedCount
    },
  }
}

/**
 * Prefer the scoped service while supporting containers without the module or command bus.
 */
export function resolveNotificationService(container: {
  resolve: (name: string) => unknown
}): NotificationService {
  try {
    const registered = container.resolve('notificationService') as NotificationService | undefined
    if (registered) return registered
  } catch (error) {
    const missingDependency = error instanceof Error
      && error.name === 'AwilixResolutionError'
      && /^Could not resolve '(notificationService|commandBus)'\./.test(error.message)
    if (!missingDependency) throw error
  }

  const em = container.resolve('em') as EntityManager
  const eventBus = container.resolve('eventBus') as { emit: (event: string, payload: unknown, options?: ReturnType<typeof organizationEventScope>) => Promise<void> }

  // commandBus may not be registered in all contexts, so resolve it safely
  let commandBus: NotificationServiceDeps['commandBus']
  try {
    commandBus = container.resolve('commandBus') as typeof commandBus
  } catch {
    // commandBus not available - actions with commandId won't work
    commandBus = undefined
  }

  return createNotificationService({ em, eventBus, commandBus, container })
}
