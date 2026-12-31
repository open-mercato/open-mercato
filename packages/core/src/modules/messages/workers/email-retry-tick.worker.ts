import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getEmailDeliveryRetryDelaySeconds } from '@open-mercato/shared/lib/email/delivery-config'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { User } from '../../auth/data/entities'
import { Message, MessageExternalParticipant } from '../data/entities'
import { MESSAGES_EMAIL_RETRY_QUEUE_NAME } from '../lib/emailRetrySchedule'
import {
  DELIVERY_WINDOW_EXCEEDED_ERROR,
  MESSAGE_DELETED_ERROR,
  MAILBOX_UNAVAILABLE_ERROR,
  planTransientRetry,
  recordExternalDeliverySummary,
  settleExternalParticipants,
} from '../lib/externalParticipants'
import { SEND_AS_USER_SOURCE_ENTITY_TYPE } from '../lib/messageSourceEntityTypes'
import { handOffMessageToSender } from '../lib/composeSenderDelegation'
import { enqueueMessageEmailJob } from './send-email.worker'

const logger = createLogger('messages').child({ component: 'email-retry-tick' })

export const EMAIL_RETRY_TICK_BATCH = 200
/** A `send_as_user` message committed as sent but never linked to the mailbox this long ago lost its hand-off. */
export const STUCK_HAND_OFF_AFTER_MS = 10 * 60 * 1000

export const metadata: WorkerMeta = {
  queue: MESSAGES_EMAIL_RETRY_QUEUE_NAME,
  id: 'messages:email-retry-tick',
  concurrency: 1,
}

type EmailRetryTickPayload = {
  scope?: { tenantId?: string | null; organizationId?: string | null }
  tenantId?: string | null
  organizationId?: string | null
}

type ContainerLike = { resolve: <T = unknown>(name: string) => T }

type EnqueueOutboundDelivery = (payload: {
  messageId: string
  scope: { tenantId: string; organizationId: string | null }
  externalParticipantId?: string | null
}) => Promise<void>

function tryResolveEnqueueOutbound(container: ContainerLike): EnqueueOutboundDelivery | undefined {
  try {
    return container.resolve<EnqueueOutboundDelivery>('communicationChannelsEnqueueOutboundDelivery')
  } catch {
    return undefined
  }
}

/**
 * Re-runs the mailbox hand-off of a sent draft whose process died between the commit and
 * the hand-off. The hand-off re-checks for an existing link under a row lock, so a
 * concurrent attempt cannot double-send. A transient refusal (no error code, status 5xx) is retried on
 * the next tick until the delivery window expires the participants; a definitive one fails
 * the participants like a scheduled release does.
 */
async function retryStuckHandOff(
  em: EntityManager,
  container: ContainerLike,
  scope: { tenantId: string; organizationId: string | null },
  message: Message,
): Promise<void> {
  const senderChannelId = message.senderChannelId as string
  try {
    // Isolate read per retried message so identity-map state never leaks across batch items.
    const sender = message.senderUserId
      ? await findOneWithDecryption(
        em.fork(),
        User,
        {
          id: message.senderUserId,
          tenantId: scope.tenantId,
          deletedAt: null,
          isConfirmed: true,
        },
        { fields: ['id', 'isConfirmed'] },
        scope,
      )
      : null
    if (!sender || sender.isConfirmed === false) {
      const pending = await findWithDecryption(
        em.fork(),
        MessageExternalParticipant,
        { messageId: message.id, ...scope, deliveryStatus: 'pending' },
        undefined,
        scope,
      )
      await settleExternalParticipants(
        em.fork(),
        { messageId: message.id, ...scope },
        { failed: pending.map((participant) => ({ id: participant.id, error: MAILBOX_UNAVAILABLE_ERROR })) },
        { pendingOnly: true },
      )
      await recordExternalDeliverySummary(em.fork(), { messageId: message.id, ...scope }, { error: MAILBOX_UNAVAILABLE_ERROR })
      return
    }
    const result = await handOffMessageToSender(
      container,
      { userId: message.senderUserId, ...scope },
      { senderChannelId, messageId: message.id },
    )
    if (result.ok || result.code === 'already_linked') return
    if (!result.code && result.status >= 500) {
      logger.warn('stuck mailbox hand-off refused', { messageId: message.id, status: result.status })
      return
    }
    const failureReason = result.code === 'channel_unavailable' ? MAILBOX_UNAVAILABLE_ERROR : result.error
    // Same marker as a released scheduled message, so "resend to failed" retries through the mailbox.
    const marked = await em.fork().transactional(async (trx) => {
      const updated = await trx.nativeUpdate(
        Message,
        { id: message.id, ...scope },
        { sourceEntityType: SEND_AS_USER_SOURCE_ENTITY_TYPE, sourceEntityId: senderChannelId },
      )
      return updated > 0
    })
    if (!marked) return
    const pending = await findWithDecryption(
      em.fork(),
      MessageExternalParticipant,
      { messageId: message.id, ...scope, deliveryStatus: 'pending' },
      undefined,
      scope,
    )
    await settleExternalParticipants(
      em.fork(),
      { messageId: message.id, ...scope },
      { failed: pending.map((participant) => ({ id: participant.id, error: failureReason })) },
      { pendingOnly: true },
    )
  } catch (error) {
    logger.warn('stuck mailbox hand-off retry failed', { messageId: message.id, error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Finds the organization's external participants whose retry is due (or whose
 * first job never ran) and re-enqueues their delivery on the path that owns it:
 * the mailbox outbound job per link once a `send_as_user` message is linked, the
 * system `external_participants` job only for a message whose recorded route is
 * `system`. Any other route (no email delivery, a channel conversation, a mailbox
 * hand-off still in progress) is left to its owner. Participants past the delivery window
 * are failed here, so they settle even when no job runs any more. Duplicate jobs
 * are harmless: both paths claim participants before sending.
 */
export async function runEmailRetryTick(
  em: EntityManager,
  container: ContainerLike,
  scope: { tenantId: string; organizationId: string | null },
  now: Date = new Date(),
): Promise<{ enqueued: number; expired: number }> {
  const firstJobLostBefore = new Date(now.getTime() - getEmailDeliveryRetryDelaySeconds() * 1000)
  const due = await findWithDecryption(
    em,
    MessageExternalParticipant,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deliveryStatus: 'pending',
      $or: [{ nextAttemptAt: { $lte: now } }, { nextAttemptAt: null, createdAt: { $lte: firstJobLostBefore } }],
    },
    { orderBy: { nextAttemptAt: 'asc' }, limit: EMAIL_RETRY_TICK_BATCH },
    scope,
  )
  if (due.length === 0) return { enqueued: 0, expired: 0 }

  const messages = await findWithDecryption(
    em,
    Message,
    {
      id: { $in: Array.from(new Set(due.map((participant) => participant.messageId))) },
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
      isDraft: false,
    },
    undefined,
    scope,
  )
  const enqueueOutbound = tryResolveEnqueueOutbound(container)
  let enqueued = 0
  let expired = 0
  const liveIds = new Set(messages.map((message) => message.id))
  const orphans = due.filter((participant) => !liveIds.has(participant.messageId))
  if (orphans.length > 0) {
    const liveDrafts = await findWithDecryption(
      em,
      Message,
      {
        id: { $in: Array.from(new Set(orphans.map((participant) => participant.messageId))) },
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        deletedAt: null,
      },
      undefined,
      scope,
    )
    const draftIds = new Set(liveDrafts.map((message) => message.id))
    const deletedByMessage = new Map<string, string[]>()
    for (const participant of orphans) {
      if (draftIds.has(participant.messageId)) continue
      deletedByMessage.set(participant.messageId, [...(deletedByMessage.get(participant.messageId) ?? []), participant.id])
    }
    for (const [messageId, ids] of deletedByMessage) {
      await settleExternalParticipants(
        em,
        { messageId, tenantId: scope.tenantId, organizationId: scope.organizationId },
        { failed: ids.map((id) => ({ id, error: MESSAGE_DELETED_ERROR })) },
        { pendingOnly: true },
      )
      expired += ids.length
    }
  }
  for (const message of messages) {
    if (!message.sentAt || message.sentAt.getTime() > now.getTime()) continue
    const participants = due.filter((participant) => participant.messageId === message.id)
    const target = { messageId: message.id, tenantId: scope.tenantId, organizationId: scope.organizationId }
    if ('expired' in planTransientRetry({ messageSentAt: message.sentAt, now })) {
      await settleExternalParticipants(
        em,
        target,
        { failed: participants.map((participant) => ({ id: participant.id, error: DELIVERY_WINDOW_EXCEEDED_ERROR })) },
        { pendingOnly: true },
      )
      expired += participants.length
      continue
    }
    if (
      message.emailDeliveryRoute === 'send_as_user' &&
      message.sourceEntityType !== SEND_AS_USER_SOURCE_ENTITY_TYPE &&
      message.senderChannelId
    ) {
      if (now.getTime() - message.sentAt.getTime() >= STUCK_HAND_OFF_AFTER_MS) {
        await retryStuckHandOff(em, container, scope, message)
      }
      continue
    }
    if (message.sourceEntityType === SEND_AS_USER_SOURCE_ENTITY_TYPE) {
      if (!enqueueOutbound) continue
      const linkParticipantIds = message.emailSendSeparately ? participants.map((participant) => participant.id) : [null]
      for (const externalParticipantId of linkParticipantIds) {
        await enqueueOutbound({ messageId: message.id, scope, externalParticipantId })
        enqueued += 1
      }
      continue
    }
    if (message.emailDeliveryRoute !== 'system') continue
    await enqueueMessageEmailJob({
      type: 'external_participants',
      messageId: message.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    enqueued += 1
  }
  return { enqueued, expired }
}

export default async function handle(
  job: QueuedJob<EmailRetryTickPayload>,
  ctx: JobContext & ContainerLike,
): Promise<void> {
  const raw = job?.payload ?? {}
  const tenantId = raw.scope?.tenantId ?? raw.tenantId ?? null
  const organizationId = raw.scope?.organizationId ?? raw.organizationId ?? null
  if (!tenantId) {
    logger.warn('skipping tick — payload has no tenantId')
    return
  }
  const em = ctx.resolve<EntityManager>('em').fork()
  const result = await runEmailRetryTick(em, ctx, { tenantId, organizationId })
  if (result.enqueued > 0 || result.expired > 0) {
    logger.info('email retry tick', { tenantId, organizationId, ...result })
  }
}
