import type { EntityManager } from '@mikro-orm/postgresql'
import { Notification } from '../data/entities'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { deliverNotificationOnce } from '../lib/deliveryState'
import { NOTIFICATION_EVENTS, type NotificationCreatedPayload } from '../lib/events'
import { DEFAULT_NOTIFICATION_DELIVERY_CONFIG, resolveNotificationDeliveryConfig, resolveNotificationPanelUrl } from '../lib/deliveryConfig'
import { getNotificationDeliveryStrategies, type NotificationDeliveryContext } from '../lib/deliveryStrategies'
import { resolveEffectiveChannels } from '../lib/shouldDeliver'
import { getNotificationType } from '../lib/notification-type-registry'
import { getNotificationTypeOverrides } from '../lib/typeOverrides'
import { resolveNotificationPreferenceService } from '../lib/notificationPreferenceService'
import { resolveNotificationCopy } from '../lib/notificationCopy'
import { toSafeNotificationHref } from '../lib/safeHref'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '../../auth/data/entities'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('notifications').child({ component: 'deliver' })

export const metadata = {
  event: NOTIFICATION_EVENTS.CREATED,
  persistent: true,
  id: 'notifications:deliver',
}

function debug(message: string, ...details: unknown[]): void {
  logger.debug(message, details.length ? { details } : undefined)
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

const buildPanelLink = (panelUrl: string, notificationId: string) => {
  if (panelUrl.startsWith('http://') || panelUrl.startsWith('https://')) {
    const url = new URL(panelUrl)
    url.searchParams.set('notificationId', notificationId)
    return url.toString()
  }
  const separator = panelUrl.includes('?') ? '&' : '?'
  return `${panelUrl}${separator}notificationId=${encodeURIComponent(notificationId)}`
}

const resolveRecipient = async (
  em: EntityManager,
  notification: Notification,
  encryptionService?: TenantDataEncryptionService | null,
) => {
  const where: Partial<User> & { deletedAt?: null } = {
    id: notification.recipientUserId,
    tenantId: notification.tenantId,
    deletedAt: null,
  }
  if (notification.organizationId) {
    where.organizationId = notification.organizationId
  }
  const record = await findOneWithDecryption(
    em,
    User,
    where,
    undefined,
    {
      tenantId: notification.tenantId,
      organizationId: notification.organizationId ?? null,
      encryptionService: encryptionService ?? null,
    },
  )
  if (!record) return null
  return {
    email: typeof record.email === 'string' ? record.email : null,
    name: typeof record.name === 'string' ? record.name : null,
  }
}

/**
 * A recipient that was deactivated (`isConfirmed = false`) or deleted after the notification row was
 * written must not receive it on any channel — the row may have been queued before the account was
 * switched off (issue #13980). Checked by id + tenant only so cross-organization recipients keep
 * their in-app/push delivery.
 */
const isRecipientActive = async (
  em: EntityManager,
  notification: Notification,
  encryptionService?: TenantDataEncryptionService | null,
): Promise<boolean> => {
  const record = await findOneWithDecryption(
    em,
    User,
    {
      id: notification.recipientUserId,
      tenantId: notification.tenantId,
      deletedAt: null,
      isConfirmed: true,
    },
    undefined,
    {
      tenantId: notification.tenantId,
      organizationId: notification.organizationId ?? null,
      encryptionService: encryptionService ?? null,
    },
  )
  return Boolean(record)
}

/**
 * Dispatches a created notification across every registered delivery channel. This is a pure
 * "resolve copy → loop strategies" loop with NO channel-specific branches: in-app, email, and push
 * are all first-class strategies on the seam. Per-channel opt-out / `nonOptOut` / `silent` /
 * eligibility / per-send targeting were already resolved once at create time into
 * `notification.channels` (see `shouldDeliver`); here we only replay that target set and apply each
 * strategy's technical short-circuits (`supports`, `isConfigured`). `notification.channels === null`
 * means "all channels" (legacy rows + pre-Phase-7 behavior).
 */
export default async function handle(payload: Omit<NotificationCreatedPayload, 'type' | 'title'>, ctx: ResolverContext) {
  if (payload.refreshed === true) return

  debug('deliver notification event', payload)

  const em = ctx.resolve('em') as EntityManager
  const notification = await findOneWithDecryption(
    em,
    Notification,
    {
      id: payload.notificationId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    },
    undefined,
    {
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
      encryptionService: null,
    },
  )
  if (!notification) {
    debug('notification not found', payload.notificationId)
    return
  }

  const deliveryConfig = await resolveNotificationDeliveryConfig(ctx, {
    defaultValue: DEFAULT_NOTIFICATION_DELIVERY_CONFIG,
    tenantId: notification.tenantId,
  })

  let encryptionService: TenantDataEncryptionService | null = null
  try {
    encryptionService = ctx.resolve<TenantDataEncryptionService>('tenantEncryptionService')
  } catch {
    encryptionService = null
  }

  if (!(await isRecipientActive(em, notification, encryptionService))) {
    debug('recipient inactive or deleted; skipping delivery', notification.recipientUserId)
    return
  }

  try {
    const recipient = (await resolveRecipient(em, notification, encryptionService)) ?? { email: null, name: null }
    if (!recipient?.email) {
      debug('recipient has no email', notification.recipientUserId)
    }
    const { title, body, t } = await resolveNotificationCopy(notification)
    const panelUrl = resolveNotificationPanelUrl(deliveryConfig)
    if (!panelUrl) {
      debug('missing panelUrl; check appUrl/panelPath settings')
    }

    const panelLink = panelUrl ? buildPanelLink(panelUrl, notification.id) : null
    const baseOrigin = panelUrl ? new URL(panelUrl).origin : null
    const actionLinks = (notification.actionData?.actions ?? [])
      .map((action) => {
        let href = action.href
        if (href && notification.sourceEntityId) {
          href = href.replace('{sourceEntityId}', notification.sourceEntityId)
        }
        const safeHref = toSafeNotificationHref(href)
        const fullHref = (safeHref && baseOrigin) ? `${baseOrigin}${safeHref}` : panelLink
        if (!fullHref) return null
        return {
          id: action.id,
          label: action.labelKey ? t(action.labelKey, action.label) : action.label,
          href: fullHref,
        }
      })
      .filter((action): action is NonNullable<typeof action> => action !== null)

    const strategyConfigs = deliveryConfig.strategies.custom ?? {}
    const strategies = getNotificationDeliveryStrategies()
    // Authoritative per-send target resolved at create time. A null snapshot (legacy pre-Phase-7 row,
    // or a create that ran before the delivery strategies were registered) would otherwise deliver
    // every channel with no gate — so recompute the effective set from current preferences here,
    // keeping the single `shouldDeliver` gate instead of re-checking opt-out inside each strategy.
    const persistedChannels = notification.channels
    const registeredStrategyIds = strategies.map((strategy) => strategy.id)
    let targetChannels: string[] | null = persistedChannels ?? null
    // Only recompute for a null-snapshot row when strategies are actually registered — mirror the
    // create path (`resolveChannelsFor`: `registeredChannels.length === 0 => null`). With zero
    // strategies, `resolveEffectiveChannels` returns `[]` (never null); persisting that would HIDE
    // the row (the visibility layer treats `[]` as "no channels"), so leave `channels` null and keep
    // legacy all-channels back-compat instead.
    if (persistedChannels == null && registeredStrategyIds.length > 0) {
      try {
        const typeOverrides = (
          await getNotificationTypeOverrides(em as EntityManager, notification.tenantId, [notification.type])
        ).get(notification.type)
        targetChannels = await resolveEffectiveChannels({
          typeId: notification.type,
          type: getNotificationType(notification.type),
          scope: { tenantId: notification.tenantId, userId: notification.recipientUserId },
          targetChannels: null,
          registeredChannels: registeredStrategyIds,
          preferences: resolveNotificationPreferenceService({ resolve: ctx.resolve }),
          channelsOverride: typeOverrides?.channels ?? null,
          nonOptOutOverride: typeOverrides?.nonOptOut ?? null,
        })
      } catch (err) {
        // Fail CLOSED, not open. Falling back to `null` here means "deliver EVERY registered channel"
        // — which now includes push and email — for a type the user may have opted out of, so a
        // transient overrides/preference-service blip would leak a push/email on opt-out. Re-throw
        // instead: this subscriber is `persistent` (retried with backoff) and the recompute runs
        // BEFORE any strategy delivers, so the retry recomputes the correct target set with no
        // double-send. In-app visibility is unaffected meanwhile — the row's `channels` stays null,
        // which the visibility layer already treats as "visible everywhere".
        logger.error('failed to recompute delivery channels; retrying via persistent subscriber', {
          notificationId: notification.id,
          type: notification.type,
          err,
        })
        throw err
      }
    }
    // Persist the recomputed set back onto a null-channels row so the in-app
    // VISIBILITY path (bell/inbox/unread — see notificationVisibility.ts) reads
    // the same authoritative target the DELIVERY gate just applied. Without this
    // the row stays `null` ⇒ "visible everywhere", so a notification suppressed
    // from in_app by the user's opt-out would still surface in the bell while
    // delivery correctly skipped it. `targetChannels` is null (skip persist) only
    // when no strategies are registered or the recompute fell back — both keep the
    // row null for legacy all-channels back-compat. `channels` is a plaintext JSONB
    // column, so a forked nativeUpdate avoids the shared UoW.
    if (persistedChannels == null && targetChannels != null) {
      try {
        await (em as EntityManager)
          .fork()
          .nativeUpdate(
            Notification,
            { id: notification.id, tenantId: notification.tenantId },
            { channels: targetChannels },
          )
      } catch (err) {
        debug('failed to persist recomputed channels', err)
      }
    }
    const failures: unknown[] = []
    for (const strategy of strategies) {
      if (targetChannels && !targetChannels.includes(strategy.id)) {
        debug('channel not targeted', strategy.id)
        continue
      }
      const strategyConfig = strategyConfigs[strategy.id]
      const enabled = strategyConfig?.enabled ?? strategy.defaultEnabled ?? false
      if (!enabled) {
        debug('delivery disabled', strategy.id)
        continue
      }
      if (strategy.supports && !strategy.supports(notification)) {
        debug('strategy does not support notification', strategy.id)
        continue
      }
      const context: NotificationDeliveryContext = {
        notification,
        recipient,
        title,
        body,
        panelUrl,
        panelLink,
        actionLinks,
        deliveryConfig,
        config: strategyConfig ?? {},
        resolve: ctx.resolve,
        t,
      }
      try {
        if (strategy.isConfigured && !(await strategy.isConfigured(context))) {
          debug('strategy not configured', strategy.id)
          continue
        }
        await deliverNotificationOnce(em, notification, strategy.id, () => strategy.deliver(context))
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) throw new AggregateError(failures, '[internal] Notification delivery failed')
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, { module: 'notifications', code: 'notifications.delivery_failed' })
    throw err
  }

  return
}
