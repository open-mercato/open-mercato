import type { EntityManager } from '@mikro-orm/postgresql'
import { createQueue, type EnqueueOptions, type JobContext, type QueuedJob, type WorkerMeta } from '@open-mercato/queue'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  readEmailDeliveryErrorHints,
  type EmailRejection,
  type EmailSendResult,
} from '@open-mercato/shared/lib/email/send'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { User } from '../../auth/data/entities'
import {
  Message,
  MessageExternalParticipant,
  MessageObject,
  MessageRecipient,
  type ExternalParticipantRole,
} from '../data/entities'
import { emitMessagesEvent } from '../events'
import { getMessageEmailAttachments } from '../lib/attachments'
import {
  DELIVERY_WINDOW_EXCEEDED_ERROR,
  planTransientRetry,
  recordExternalDeliverySummary,
  settleExternalParticipants,
} from '../lib/externalParticipants'
import {
  sendMessageEmailToExternal,
  sendMessageEmailToRecipient,
  type MessageEmailAttachmentAccess,
} from '../lib/email-sender'
import {
  defaultOutboundDenialMessage,
  evaluateOutboundPolicies,
  hasOutboundPoliciesToEvaluate,
  normalizeOutboundRecipients,
} from '../lib/outboundPolicy'
import { canUseMessageEmailFeature } from '../lib/routeHelpers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ensureMessagesEmailRetrySchedule } from '../lib/emailRetrySchedule'

const logger = createLogger('messages').child({ component: 'send-email' })

export const MESSAGES_EMAIL_QUEUE_NAME = 'messages-email'

export type SendMessageEmailToRecipientJob = {
  type: 'recipient'
  messageId: string
  recipientUserId: string
  tenantId: string
  organizationId?: string | null
}

export type SendMessageEmailToExternalJob = {
  type: 'external'
  messageId: string
  email: string
  tenantId: string
  organizationId?: string | null
}

export type SendMessageEmailToExternalParticipantsJob = {
  type: 'external_participants'
  messageId: string
  tenantId: string
  organizationId?: string | null
}

export type SendMessageEmailJob =
  | SendMessageEmailToRecipientJob
  | SendMessageEmailToExternalJob
  | SendMessageEmailToExternalParticipantsJob

const EMAIL_CLAIM_LOCK_MS = 15 * 60 * 1000
const NOT_CONFIRMED_ERROR = 'Not confirmed by the mail provider'

export async function enqueueMessageEmailJob(job: SendMessageEmailJob, options?: EnqueueOptions): Promise<void> {
  const strategy = process.env.QUEUE_STRATEGY === 'async' ? 'async' : 'local'
  await createQueue<SendMessageEmailJob>(MESSAGES_EMAIL_QUEUE_NAME, strategy).enqueue(job, options)
}

export const metadata: WorkerMeta = {
  queue: MESSAGES_EMAIL_QUEUE_NAME,
  id: 'messages:send-email',
  concurrency: 10,
}

type HandlerContext = {
  resolve: <T = unknown>(name: string) => T
}

async function emitEmailDeliveryEvent(
  ctx: HandlerContext,
  eventId: 'messages.message.email_sent' | 'messages.message.email_failed',
  payload: {
    messageId: string
    target: 'recipient' | 'external'
    recipientUserId?: string
    email?: string
    participantId?: string
    role?: ExternalParticipantRole
    error?: string
    tenantId: string
    organizationId?: string | null
  },
) {
  const eventBus = ctx.resolve<{ emit?: unknown } | null>('eventBus')
  if (!eventBus || typeof eventBus !== 'object' || typeof (eventBus as { emit?: unknown }).emit !== 'function') {
    return
  }
  await emitMessagesEvent(eventId, payload, {
    persistent: true,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId ?? null,
  })
}

async function resolveSender(em: EntityManager, message: Message) {
  const sender = await findOneWithDecryption(
    em,
    User,
    {
      id: message.senderUserId,
      tenantId: message.tenantId,
      deletedAt: null,
      isConfirmed: true,
    },
    undefined,
    { tenantId: message.tenantId, organizationId: message.organizationId ?? null }
  )
  return {
    exists: Boolean(sender && sender.isConfirmed !== false),
    name: sender?.name ?? null,
    email: sender?.email ?? null,
  }
}

function resolveOptionalAttachmentAccess(
  ctx: HandlerContext,
  message: Message,
): MessageEmailAttachmentAccess | undefined {
  const service = tryResolve<AttachmentService>(ctx, 'attachmentService')
  if (!service || typeof service.readScoped !== 'function') return undefined
  return {
    auth: {
      sub: message.senderUserId,
      tenantId: message.tenantId,
      orgId: message.organizationId ?? null,
    },
    service,
  }
}

async function assertSenderCanSendEmail(
  ctx: HandlerContext,
  message: Message,
  sender: { exists: boolean },
): Promise<void> {
  if (
    !sender.exists
    || !(await canUseMessageEmailFeature({ container: ctx }, {
      userId: message.senderUserId,
      tenantId: message.tenantId,
      organizationId: message.organizationId ?? null,
    }))
  ) {
    const translations = await resolveTranslations()
    const translator = translations.t ?? translations.translate
    const fallback = 'Sending email requires the messages.email permission.'
    const error = typeof translator === 'function'
      ? translator('messages.errors.emailFeatureRequired', fallback)
      : fallback
    throw new CrudHttpError(403, { error })
  }
}

async function resolveMessageScope(
  em: EntityManager,
  payload: SendMessageEmailJob
) {
  return await findOneWithDecryption(
    em,
    Message,
    {
      id: payload.messageId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
      deletedAt: null,
    },
    undefined,
    { tenantId: payload.tenantId, organizationId: payload.organizationId ?? null },
  )
}

export async function claimRecipientDelivery(
  em: EntityManager,
  payload: SendMessageEmailToRecipientJob,
): Promise<Date | null> {
  const claimTimestamp = new Date()
  const updatedRows = await em.nativeUpdate(
    MessageRecipient,
    {
      messageId: payload.messageId,
      recipientUserId: payload.recipientUserId,
      deletedAt: null,
      emailSentAt: null,
      $or: [{ emailClaimedAt: null }, { emailClaimedAt: { $lte: new Date(claimTimestamp.getTime() - EMAIL_CLAIM_LOCK_MS) } }],
    },
    {
      emailClaimedAt: claimTimestamp,
      emailFailedAt: null,
      emailError: null,
    },
  )
  return updatedRows > 0 ? claimTimestamp : null
}

export async function releaseRecipientClaim(
  em: EntityManager,
  payload: SendMessageEmailToRecipientJob,
  claimTimestamp: Date,
  errorMessage: string,
): Promise<void> {
  await em.nativeUpdate(
    MessageRecipient,
    {
      messageId: payload.messageId,
      recipientUserId: payload.recipientUserId,
      emailSentAt: null,
      emailClaimedAt: claimTimestamp,
    },
    {
      emailSentAt: null,
      emailClaimedAt: null,
      emailFailedAt: new Date(),
      emailError: errorMessage,
    },
  )
}

export async function claimExternalDelivery(
  em: EntityManager,
  payload: SendMessageEmailToExternalJob,
): Promise<Date | null> {
  const claimTimestamp = new Date()
  const updatedRows = await em.nativeUpdate(
    Message,
    {
      id: payload.messageId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
      isDraft: false,
      deletedAt: null,
      externalEmailSentAt: null,
    },
    {
      externalEmailSentAt: claimTimestamp,
      externalEmailFailedAt: null,
      externalEmailError: null,
    },
  )
  return updatedRows > 0 ? claimTimestamp : null
}

export async function releaseExternalClaim(
  em: EntityManager,
  payload: SendMessageEmailToExternalJob,
  claimTimestamp: Date,
  errorMessage: string,
): Promise<void> {
  await em.nativeUpdate(
    Message,
    {
      id: payload.messageId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
      externalEmailSentAt: claimTimestamp,
    },
    {
      externalEmailSentAt: null,
      externalEmailFailedAt: new Date(),
      externalEmailError: errorMessage,
    },
  )
}

function participantClaimScope(payload: SendMessageEmailToExternalParticipantsJob) {
  return {
    messageId: payload.messageId,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId ?? null,
    role: 'to' as const,
    deliveryStatus: 'pending' as const,
  }
}

/**
 * Claims the message's due `pending` "to" participants by pushing their `next_attempt_at`
 * past a lock window; the returned timestamp identifies the rows this worker owns.
 */
export async function claimExternalParticipants(
  em: EntityManager,
  payload: SendMessageEmailToExternalParticipantsJob,
): Promise<Date | null> {
  const now = new Date()
  const claimUntil = new Date(now.getTime() + EMAIL_CLAIM_LOCK_MS)
  const updatedRows = await em.nativeUpdate(
    MessageExternalParticipant,
    {
      ...participantClaimScope(payload),
      $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
    },
    { nextAttemptAt: claimUntil },
  )
  return updatedRows > 0 ? claimUntil : null
}

type PlannedParticipant = MessageExternalParticipant

export type ExternalParticipantOutcome = {
  sent: PlannedParticipant[]
  failed: Array<{ participant: PlannedParticipant; error: string }>
  retry: Array<{ participant: PlannedParticipant; error: string; nextAttemptAt: Date }>
}

/**
 * Accepted → sent; a transient rejection waits for the provider's retry time or the
 * configured delay (failed once the delivery window is over); any other rejection fails.
 * A participant the provider neither accepted nor rejected is retried.
 */
export function planExternalParticipantOutcome(
  participants: PlannedParticipant[],
  result: EmailSendResult,
  messageSentAt: Date | null | undefined,
  now: Date = new Date(),
): ExternalParticipantOutcome {
  const acceptedKeys = new Set(result.accepted.map((address) => address.toLowerCase()))
  const rejections = new Map(result.rejected.map((entry) => [entry.address.toLowerCase(), entry]))
  const outcome: ExternalParticipantOutcome = { sent: [], failed: [], retry: [] }
  for (const participant of participants) {
    const key = participant.email.toLowerCase()
    if (acceptedKeys.has(key)) {
      outcome.sent.push(participant)
      continue
    }
    const rejection: EmailRejection = rejections.get(key) ?? { address: participant.email, error: NOT_CONFIRMED_ERROR, transient: true }
    if (rejection.transient !== true) {
      outcome.failed.push({ participant, error: rejection.error })
      continue
    }
    const plan = planTransientRetry({ messageSentAt, retryAt: rejection.retryAt ?? result.retryAt, now })
    if ('expired' in plan) outcome.failed.push({ participant, error: DELIVERY_WINDOW_EXCEEDED_ERROR })
    else outcome.retry.push({ participant, error: rejection.error, nextAttemptAt: plan.nextAttemptAt })
  }
  return outcome
}

/** A thrown send becomes a per-address result; errors without a hint count as transient. */
export function sendErrorToResult(error: unknown, participants: PlannedParticipant[]): EmailSendResult {
  const hints = readEmailDeliveryErrorHints(error)
  if (hints.rejected && hints.rejected.length > 0) {
    return { accepted: [], rejected: hints.rejected, ...(hints.retryAt ? { retryAt: hints.retryAt } : {}) }
  }
  const message = error instanceof Error ? error.message : 'Unknown error'
  return {
    accepted: [],
    rejected: participants.map((participant) => ({ address: participant.email, error: message, transient: hints.transient ?? true })),
    ...(hints.retryAt ? { retryAt: hints.retryAt } : {}),
  }
}

type ExternalDeliveryContext = {
  sender: { exists: boolean; name: string | null; email: string | null }
  objects: MessageObject[]
  attachments: Awaited<ReturnType<typeof getMessageEmailAttachments>>
}

async function deliverToExternalEmail(
  em: EntityManager,
  ctx: HandlerContext,
  message: Message,
  payload: SendMessageEmailToExternalJob,
  delivery: ExternalDeliveryContext,
): Promise<void> {
  const externalClaimTimestamp = await claimExternalDelivery(em, payload)
  if (!externalClaimTimestamp) {
    return
  }

  if (hasOutboundPoliciesToEvaluate()) {
    const policyDecision = await evaluateOutboundPolicies({
      tenantId: message.tenantId,
      organizationId: message.organizationId ?? null,
      messageId: message.id,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: [payload.email] }),
      policyContext: {
        version: 1,
        channel: 'email',
        objects: delivery.objects.map((obj) => ({
          entityModule: obj.entityModule,
          entityType: obj.entityType,
          entityId: obj.entityId,
        })),
      },
      container: ctx,
    })
    if (!policyDecision.allowed) {
      const reasonCode =
        policyDecision.reasonCode === 'ALLOWED' ? 'POLICY_UNAVAILABLE' : policyDecision.reasonCode
      const denialMessage = policyDecision.errorMessage ?? defaultOutboundDenialMessage(reasonCode)
      await releaseExternalClaim(
        em,
        payload,
        externalClaimTimestamp,
        denialMessage,
      )
      await emitEmailDeliveryEvent(ctx, 'messages.message.email_failed', {
        messageId: message.id,
        target: 'external',
        email: payload.email,
        error: denialMessage,
        recipientUserId: message.senderUserId,
        tenantId: message.tenantId,
        organizationId: message.organizationId ?? null,
      })
      logger.info('External email suppressed by outbound policy', {
        messageId: message.id,
        reasonCode,
      })
      return
    }
  }

  try {
    await assertSenderCanSendEmail(ctx, message, delivery.sender)
    await sendMessageEmailToExternal({
      message,
      email: payload.email,
      ...delivery,
      attachmentAccess: resolveOptionalAttachmentAccess(ctx, message),
    })
    await emitEmailDeliveryEvent(ctx, 'messages.message.email_sent', {
      messageId: message.id,
      target: 'external',
      email: payload.email,
      recipientUserId: message.senderUserId,
      tenantId: message.tenantId,
      organizationId: message.organizationId ?? null,
    })
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    await releaseExternalClaim(
      em,
      payload,
      externalClaimTimestamp,
      errorMessage,
    )
    await emitEmailDeliveryEvent(ctx, 'messages.message.email_failed', {
      messageId: message.id,
      target: 'external',
      email: payload.email,
      error: errorMessage,
      recipientUserId: message.senderUserId,
      tenantId: message.tenantId,
      organizationId: message.organizationId ?? null,
    })
    logger.error('External email send failed', { err: error })
    reportTelemetryError(error, { module: 'messages', code: 'messages.external_email_failed' })
  }
}

async function deliverToExternalParticipants(
  em: EntityManager,
  ctx: HandlerContext,
  message: Message,
  payload: SendMessageEmailToExternalParticipantsJob,
  delivery: ExternalDeliveryContext,
): Promise<void> {
  const scope = { tenantId: payload.tenantId, organizationId: payload.organizationId ?? null }
  const claimUntil = message.emailDeliveryRoute === 'system' ? await claimExternalParticipants(em, payload) : null
  if (!claimUntil) {
    // Messages without participant rows (legacy drafts and replies, pre-upgrade rows) keep the single-address path.
    const participantCount = await em.count(MessageExternalParticipant, { messageId: message.id, ...scope })
    const externalEmail = message.externalEmail?.trim()
    if (participantCount === 0 && externalEmail) {
      await deliverToExternalEmail(em, ctx, message, { ...payload, type: 'external', email: externalEmail }, delivery)
    }
    return
  }

  const participants = await findWithDecryption(
    em,
    MessageExternalParticipant,
    { ...participantClaimScope(payload), nextAttemptAt: claimUntil },
    { orderBy: { createdAt: 'asc' } },
    scope,
  )
  if (participants.length === 0) return

  const target = { messageId: payload.messageId, ...scope }
  const eventBase = {
    messageId: message.id,
    target: 'external' as const,
    recipientUserId: message.senderUserId,
    tenantId: message.tenantId,
    organizationId: message.organizationId ?? null,
  }
  const participantEventFields = (participant: MessageExternalParticipant) => ({
    participantId: participant.id,
    email: participant.email,
    role: participant.role,
  })

  if (hasOutboundPoliciesToEvaluate()) {
    const policyDecision = await evaluateOutboundPolicies({
      tenantId: message.tenantId,
      organizationId: message.organizationId ?? null,
      messageId: message.id,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: participants.map((participant) => participant.email) }),
      policyContext: {
        version: 1,
        channel: 'email',
        objects: delivery.objects.map((obj) => ({
          entityModule: obj.entityModule,
          entityType: obj.entityType,
          entityId: obj.entityId,
        })),
      },
      container: ctx,
    })
    if (!policyDecision.allowed) {
      const reasonCode =
        policyDecision.reasonCode === 'ALLOWED' ? 'POLICY_UNAVAILABLE' : policyDecision.reasonCode
      const denialMessage = policyDecision.errorMessage ?? defaultOutboundDenialMessage(reasonCode)
      await settleExternalParticipants(
        em,
        target,
        {
          sent: [],
          failed: participants.map((participant) => ({ id: participant.id, error: denialMessage })),
          retry: [],
        },
        { claimedUntil: claimUntil },
      )
      await recordExternalDeliverySummary(em, target, { error: denialMessage })
      for (const participant of participants) {
        await emitEmailDeliveryEvent(ctx, 'messages.message.email_failed', {
          ...eventBase,
          ...participantEventFields(participant),
          error: denialMessage,
        })
      }
      logger.info('External participants email suppressed by outbound policy', {
        messageId: message.id,
        reasonCode,
      })
      return
    }
  }

  let result: EmailSendResult
  try {
    await assertSenderCanSendEmail(ctx, message, delivery.sender)
    result = await sendMessageEmailToExternal({
      message,
      email: participants.map((participant) => participant.email),
      sendSeparately: message.emailSendSeparately,
      ...delivery,
      attachmentAccess: resolveOptionalAttachmentAccess(ctx, message),
    })
  } catch (error) {
    logger.warn('External participants email send failed', { err: error, messageId: message.id })
    reportTelemetryError(error, { module: 'messages', code: 'messages.external_email_failed' })
    if (error instanceof CrudHttpError && error.status === 403) {
      const errorMessage = typeof error.body?.error === 'string' ? error.body.error : error.message
      result = {
        accepted: [],
        rejected: participants.map((participant) => ({
          address: participant.email,
          error: errorMessage,
          transient: false,
        })),
      }
    } else {
      result = sendErrorToResult(error, participants)
    }
  }

  const outcome = planExternalParticipantOutcome(participants, result, message.sentAt)
  await settleExternalParticipants(
    em,
    target,
    {
      sent: outcome.sent.map((participant) => participant.id),
      failed: outcome.failed.map(({ participant, error }) => ({ id: participant.id, error })),
      retry: outcome.retry.map(({ participant, error, nextAttemptAt }) => ({ id: participant.id, error, nextAttemptAt })),
    },
    { claimedUntil: claimUntil },
  )
  if (outcome.sent.length > 0) {
    await recordExternalDeliverySummary(em, target, { sentAt: new Date() })
  } else if (outcome.retry.length === 0 && outcome.failed.length > 0) {
    await recordExternalDeliverySummary(em, target, { error: outcome.failed[0].error })
  }

  for (const participant of outcome.sent) {
    await emitEmailDeliveryEvent(ctx, 'messages.message.email_sent', { ...eventBase, ...participantEventFields(participant) })
  }
  for (const { participant, error } of outcome.failed) {
    await emitEmailDeliveryEvent(ctx, 'messages.message.email_failed', { ...eventBase, ...participantEventFields(participant), error })
  }

  if (outcome.retry.length > 0) {
    await ensureMessagesEmailRetrySchedule(ctx, { tenantId: message.tenantId, organizationId: message.organizationId ?? null })
    const nextAttemptAt = Math.min(...outcome.retry.map((entry) => entry.nextAttemptAt.getTime()))
    // A second of slack so the job never lands before the claim becomes due again.
    await enqueueMessageEmailJob(payload, { delayMs: Math.max(0, nextAttemptAt - Date.now()) + 1000 })
  }
}

export default async function handle(
  job: QueuedJob<SendMessageEmailJob>,
  ctx: JobContext & HandlerContext
): Promise<void> {
  const { payload } = job
  const em = (ctx.resolve('em') as EntityManager).fork()

  const message = await resolveMessageScope(em, payload)
  if (!message) {
    logger.error('Message not found', { messageId: payload.messageId })
    return
  }
  if (message.isDraft) {
    logger.info('Skipping email delivery for draft message', { messageId: payload.messageId })
    return
  }

  const objects = await em.find(MessageObject, { messageId: message.id })
  const attachments = await getMessageEmailAttachments(
    em,
    message.id,
    message.organizationId ?? null,
    message.tenantId
  )
  const sender = await resolveSender(em, message)

  const delivery = { sender, objects, attachments }
  if (payload.type === 'external') {
    await deliverToExternalEmail(em, ctx, message, payload, delivery)
    return
  }
  if (payload.type === 'external_participants') {
    await deliverToExternalParticipants(em, ctx, message, payload, delivery)
    return
  }

  const recipientRecord = await em.findOne(MessageRecipient, {
    messageId: payload.messageId,
    recipientUserId: payload.recipientUserId,
    deletedAt: null,
  })
  if (!recipientRecord) {
    logger.error('Recipient row not found', { messageId: payload.messageId, recipientUserId: payload.recipientUserId })
    return
  }

  if (recipientRecord.emailSentAt) {
    return
  }

  const recipientClaimTimestamp = await claimRecipientDelivery(em, payload)
  if (!recipientClaimTimestamp) {
    if (recipientRecord.emailClaimedAt) {
      const remaining = recipientRecord.emailClaimedAt.getTime() + EMAIL_CLAIM_LOCK_MS - Date.now()
      await enqueueMessageEmailJob(payload, { delayMs: Math.max(0, remaining) + 1000 })
    }
    return
  }

  const recipientUser = await findOneWithDecryption(
    em,
    User,
    {
      id: payload.recipientUserId,
      tenantId: message.tenantId,
      deletedAt: null,
      isConfirmed: true,
    },
    undefined,
    { tenantId: message.tenantId, organizationId: message.organizationId ?? null }
  ).catch(async (error: unknown) => {
    await releaseRecipientClaim(em, payload, recipientClaimTimestamp, 'Recipient lookup failed')
    throw error
  })

  if (!recipientUser || recipientUser.isConfirmed === false) {
    await releaseRecipientClaim(
      em,
      payload,
      recipientClaimTimestamp,
      'Recipient account is inactive or deleted',
    )
    return
  }

  const recipientEmail = recipientUser.email?.trim()
  if (!recipientEmail) {
    await releaseRecipientClaim(
      em,
      payload,
      recipientClaimTimestamp,
      'Recipient has no email address',
    )
    return
  }

  try {
    await assertSenderCanSendEmail(ctx, message, sender)
    await sendMessageEmailToRecipient({
      em,
      message,
      recipientUserId: payload.recipientUserId,
      recipientEmail,
      sender,
      objects,
      attachments,
      attachmentAccess: resolveOptionalAttachmentAccess(ctx, message),
    })
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    await releaseRecipientClaim(
      em,
      payload,
      recipientClaimTimestamp,
      errorMessage,
    )
    await emitEmailDeliveryEvent(ctx, 'messages.message.email_failed', {
      messageId: message.id,
      target: 'recipient',
      recipientUserId: payload.recipientUserId,
      email: recipientEmail,
      error: errorMessage,
      tenantId: message.tenantId,
      organizationId: message.organizationId ?? null,
    })
    logger.error('Recipient email send failed', { err: error })
    reportTelemetryError(error, { module: 'messages', code: 'messages.recipient_email_failed' })
    return
  }

  const confirmed = await em.nativeUpdate(
    MessageRecipient,
    {
      messageId: payload.messageId,
      recipientUserId: payload.recipientUserId,
      emailClaimedAt: recipientClaimTimestamp,
      emailSentAt: null,
    },
    { emailClaimedAt: null, emailSentAt: new Date() },
  )
  if (!confirmed) return
  await emitEmailDeliveryEvent(ctx, 'messages.message.email_sent', {
    messageId: message.id,
    target: 'recipient',
    recipientUserId: payload.recipientUserId,
    email: recipientEmail,
    tenantId: message.tenantId,
    organizationId: message.organizationId ?? null,
  })
}
