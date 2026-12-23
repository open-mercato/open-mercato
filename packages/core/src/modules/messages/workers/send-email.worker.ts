import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { User } from '../../auth/data/entities'
import { Message, MessageObject, MessageRecipient } from '../data/entities'
import { emitMessagesEvent } from '../events'
import { getMessageEmailAttachments } from '../lib/attachments'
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

export type SendMessageEmailJob = SendMessageEmailToRecipientJob | SendMessageEmailToExternalJob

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
    },
    undefined,
    { tenantId: message.tenantId, organizationId: message.organizationId ?? null }
  )
  return {
    exists: Boolean(sender),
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
    },
    {
      emailSentAt: claimTimestamp,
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
      emailSentAt: claimTimestamp,
    },
    {
      emailSentAt: null,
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

  if (payload.type === 'external') {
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
          objects: objects.map((obj) => ({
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
      await assertSenderCanSendEmail(ctx, message, sender)
      await sendMessageEmailToExternal({
        message,
        email: payload.email,
        sender,
        objects,
        attachments,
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
    return
  }

  const recipientUser = await findOneWithDecryption(
    em,
    User,
    {
      id: payload.recipientUserId,
      tenantId: message.tenantId,
      deletedAt: null,
    },
    undefined,
    { tenantId: message.tenantId, organizationId: message.organizationId ?? null }
  )

  const recipientEmail = recipientUser?.email?.trim()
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
    await emitEmailDeliveryEvent(ctx, 'messages.message.email_sent', {
      messageId: message.id,
      target: 'recipient',
      recipientUserId: payload.recipientUserId,
      email: recipientEmail,
      tenantId: message.tenantId,
      organizationId: message.organizationId ?? null,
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
  }
}
