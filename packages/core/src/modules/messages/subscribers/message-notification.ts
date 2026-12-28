import { resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createQueue } from '@open-mercato/queue'
import { buildBatchNotificationFromType } from '../../notifications/lib/notificationBuilder'
import { resolveNotificationService } from '../../notifications/lib/notificationService'
import {
  MESSAGES_EMAIL_QUEUE_NAME,
  type SendMessageEmailJob,
} from '../workers/send-email.worker'
import { User } from '../../auth/data/entities'
import { Message, MessageRecipient } from '../data/entities'
import { notificationTypes } from '../notifications'
import { SYSTEM_SENDER_USER_ID } from '../lib/constants'
import { isNotificationsModuleAvailable } from '../lib/optionalModules'
import { resolveMessageChannelThreadAccess } from '../lib/channelThreadAccess'
import {
  EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
  SEND_AS_USER_SOURCE_ENTITY_TYPE,
} from '../lib/messageSourceEntityTypes'

export const metadata = {
  event: 'messages.message.sent',
  persistent: true,
  id: 'messages:queue-email-delivery',
}

type MessageSentPayload = {
  messageId: string
  senderUserId: string
  recipientUserIds: string[]
  sendViaEmail: boolean
  /** Set by compose for channel-ingested messages (#6093); see `resolveNotificationVariables`. */
  inboundFromChannel?: boolean
  externalEmail?: string | null
  forwardedFrom?: string
  replyTo?: string
  tenantId: string
  organizationId?: string | null
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

async function resolveNotificationVariables(payload: MessageSentPayload, ctx: ResolverContext): Promise<{ title: string; from: string }> {
  try {
    const em = ctx.resolve<EntityManager>('em')?.fork()
    if (!em) return { title: '', from: '' }

    const scope = {
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    }
    const whereUser: { id: string; tenantId: string; deletedAt: null; organizationId?: string | null } = {
      id: payload.senderUserId,
      tenantId: payload.tenantId,
      deletedAt: null,
    }
    if (payload.organizationId !== undefined) {
      whereUser.organizationId = payload.organizationId
    }

    const [message, sender] = await Promise.all([
      findOneWithDecryption(
        em,
        Message,
        {
          id: payload.messageId,
          tenantId: payload.tenantId,
          deletedAt: null,
        },
        undefined,
        scope,
      ),
      findOneWithDecryption(
        em,
        User,
        whereUser,
        undefined,
        scope,
      ),
    ])

    // #6093: a channel-ingested message is composed on behalf of the channel's
    // system user (or, without one, the assignee), so `senderUserId` is not who
    // wrote it. The correspondent is on the message itself.
    const externalFrom = payload.inboundFromChannel
      ? [message?.externalName, message?.externalEmail].find(
          (value): value is string => typeof value === 'string' && value.trim().length > 0,
        )
      : undefined

    return {
      title: typeof message?.subject === 'string' ? message.subject : '',
      from: externalFrom
        ?? (typeof sender?.name === 'string' && sender.name.trim().length > 0
          ? sender.name
          : typeof sender?.email === 'string'
            ? sender.email
            : ''),
    }
  } catch {
    return { title: '', from: '' }
  }
}


/**
 * Whether this Message is already being delivered through a connected
 * channel (`sendAsUser`, or the platform copy of an inbound channel message),
 * so the external-email job below would duplicate — or, for the inbound
 * case, misdirect — the send. Mirrors `outbound-bridge.ts`'s re-fetch: the
 * `messages.message.sent` payload doesn't carry `sourceEntityType` and never
 * should, to keep this subscriber decoupled from `communication_channels`.
 *
 * Fails open (`false`, i.e. today's behavior) when the Message can't be
 * found — we can only skip the external send when we can affirmatively show
 * it is channel-routed.
 *
 * A channel conversation whose thread no longer resolves (or whose thread
 * lookup fails) falls back to the platform sender, so its route is recorded as
 * `system` here: the email worker and the retry tick only deliver
 * `system`-routed messages.
 */
async function isChannelRoutedMessage(payload: MessageSentPayload, ctx: ResolverContext): Promise<boolean> {
  try {
    const em = ctx.resolve<EntityManager>('em')?.fork()
    if (!em) return false

    const message = await findOneWithDecryption(
      em,
      Message,
      {
        id: payload.messageId,
        tenantId: payload.tenantId,
        organizationId: payload.organizationId ?? null,
        deletedAt: null,
      },
      undefined,
      {
        tenantId: payload.tenantId,
        organizationId: payload.organizationId ?? null,
      },
    )
    if (!message) return false
    if (message.sourceEntityType === SEND_AS_USER_SOURCE_ENTITY_TYPE) return true
    if (message.sourceEntityType !== EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE) return false

    const channelThreadAccess = await resolveMessageChannelThreadAccess(
      ctx,
      {
        tenantId: payload.tenantId,
        organizationId: payload.organizationId ?? null,
      },
      { messageThreadId: message.threadId },
      { userId: null, features: [] },
    ).catch((error: unknown) => {
      getTelemetryRuntime()?.reportError(error, {
        module: 'messages',
        code: 'messages.channel_thread_lookup_failed',
        attributes: { messageId: payload.messageId },
      })
      return null
    })
    if (channelThreadAccess !== null) return true
    await em.nativeUpdate(
      Message,
      { id: payload.messageId, tenantId: payload.tenantId, organizationId: payload.organizationId ?? null, emailDeliveryRoute: null },
      { emailDeliveryRoute: 'system' },
    )
    return false
  } catch {
    return false
  }
}

async function canCreateNotifications(ctx: ResolverContext): Promise<boolean> {
  try {
    const em = ctx.resolve<EntityManager>('em')
    return em ? await isNotificationsModuleAvailable(em) : true
  } catch {
    return true
  }
}

async function resolveNotificationRecipients(
  payload: MessageSentPayload,
  ctx: ResolverContext,
): Promise<{ visibleRecipientUserIds: string[]; bccRecipientUserIds: string[] }> {
  const visibleIds = new Set(
    payload.recipientUserIds.filter(
      (recipientUserId) => typeof recipientUserId === 'string' && recipientUserId.length > 0 && recipientUserId !== SYSTEM_SENDER_USER_ID,
    ),
  )
  const bccIds = new Set<string>()
  try {
    // Forked so subscriber reads never share the caller's Unit of Work.
    const em = ctx.resolve<EntityManager>('em')?.fork()
    if (em && typeof em.find === 'function') {
      const bccRecipients = await em.find(MessageRecipient, {
        messageId: payload.messageId,
        recipientType: 'bcc',
        deletedAt: null,
      })
      for (const row of bccRecipients) {
        if (
          typeof row.recipientUserId === 'string'
          && row.recipientUserId.length > 0
          && row.recipientUserId !== SYSTEM_SENDER_USER_ID
        ) {
          // Demote any BCC user ID that arrived in a legacy or replayed event payload
          // so it is never included in `createBatch` / `notifications.notification.batch_created`.
          visibleIds.delete(row.recipientUserId)
          bccIds.add(row.recipientUserId)
        }
      }
    }
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'messages',
      code: 'messages.bcc_recipient_lookup_failed',
      attributes: { messageId: payload.messageId },
    })
    // Fall back to payload.recipientUserIds when the recipient lookup is unavailable.
  }
  return {
    visibleRecipientUserIds: Array.from(visibleIds),
    bccRecipientUserIds: Array.from(bccIds),
  }
}

export default async function handle(payload: MessageSentPayload, ctx: ResolverContext): Promise<void> {
  const { visibleRecipientUserIds, bccRecipientUserIds } = await resolveNotificationRecipients(payload, ctx)
  const allRecipientUserIds = [...visibleRecipientUserIds, ...bccRecipientUserIds]

  const typeDef = notificationTypes.find((type) => type.type === 'messages.new')
  if (typeDef && allRecipientUserIds.length > 0 && (await canCreateNotifications(ctx))) {
    const variables = await resolveNotificationVariables(payload, ctx)
    const notificationService = resolveNotificationService(ctx)
    const notificationScope = {
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    }
    const groupKey = `messages.new:${payload.messageId}`
    if (visibleRecipientUserIds.length > 0) {
      const notificationInput = buildBatchNotificationFromType(typeDef, {
        recipientUserIds: visibleRecipientUserIds,
        titleVariables: variables,
        bodyVariables: variables,
        sourceEntityType: 'message',
        sourceEntityId: payload.messageId,
        groupKey,
        linkHref: `/backend/messages/${payload.messageId}`,
      })
      await notificationService.createBatch(notificationInput, notificationScope, { skipExistingGroup: true })
    }
    // Notify each BCC recipient in its own single-recipient deduplicated batch so
    // `notifications.notification.batch_created` never broadcasts BCC user IDs or inflated counts
    // to `to`/`cc` or other BCC browsers over SSE, while preserving `skipExistingGroup` replay safety.
    for (const bccRecipientUserId of bccRecipientUserIds) {
      try {
        const bccInput = buildBatchNotificationFromType(typeDef, {
          recipientUserIds: [bccRecipientUserId],
          titleVariables: variables,
          bodyVariables: variables,
          sourceEntityType: 'message',
          sourceEntityId: payload.messageId,
          groupKey,
          linkHref: `/backend/messages/${payload.messageId}`,
        })
        await notificationService.createBatch(bccInput, notificationScope, { skipExistingGroup: true })
      } catch (error) {
        getTelemetryRuntime()?.reportError(error, {
          module: 'messages',
          code: 'messages.bcc_notification_failed',
          attributes: { messageId: payload.messageId },
        })
      }
    }
  }

  if (!payload.sendViaEmail) {
    return
  }

  const strategy = resolveQueueStrategySetting() === 'async' ? 'async' : 'local'

  const emailQueue = createQueue<SendMessageEmailJob>(MESSAGES_EMAIL_QUEUE_NAME, strategy)

  for (const recipientUserId of allRecipientUserIds) {
    await emailQueue.enqueue({
      type: 'recipient',
      messageId: payload.messageId,
      recipientUserId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    })
  }

  const externalEmail = payload.externalEmail?.trim()
  if (externalEmail && !(await isChannelRoutedMessage(payload, ctx))) {
    await emailQueue.enqueue({
      type: 'external_participants',
      messageId: payload.messageId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    })
  }
}
