import { z } from 'zod'
import { conflict, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import {
  CHANNEL_EMAIL_READER, MESSAGE_DELIVERY_READER, type ChannelEmailReader, type MessageDeliveryReader,
} from '@open-mercato/core/helpers/email/deliveryReaders'
import { E } from '#generated/entities.ids.generated'
import { CRM_OUTREACH_POLICY_ID, outreachDealId } from '../lib/outreachSuppression'
import { toIso } from './_shared'
import { emailAddress, outreachFeatures, type OutreachPerson } from './outreach-read'
import { translateCustomerToolMessage } from './translations'
import type { CustomersToolContext } from './types'

const metadataSchema = z.object({
  crmPersonId: z.string().uuid(),
  lastError: z.string().nullish(),
  outboundPolicyContext: z.object({
    personId: z.string().uuid(),
    stopOnReplySince: z.string().datetime().optional(),
    objects: z.array(z.object({ entityModule: z.string(), entityType: z.string(), entityId: z.string() })).optional(),
  }),
  outboundRequiredPolicyIds: z.array(z.string()),
  deliveryFailureId: z.string().uuid().optional(),
  crmVisibility: z.enum(['private', 'shared']).optional(),
  subject: z.string(),
  to: z.array(emailAddress),
  cc: z.array(emailAddress).optional(),
  bcc: z.array(emailAddress).optional(),
  outboundAttachments: z.array(z.unknown()).optional(),
})

async function deliveryUnavailable() {
  return notFound(await translateCustomerToolMessage('customers.aiTools.errors.deliveryUnavailable', 'CRM delivery unavailable'))
}

export async function readOutreachDelivery(
  ctx: CustomersToolContext, person: OutreachPerson, userChannelId: string, messageId: string,
) {
  const { actor: { tenantId, organizationId, userId }, personId } = person
  const scope = { tenantId, organizationId }
  const messageEntityId = E.messages?.message
  const access = resolveAiToolRecordReadGuard(ctx, outreachFeatures)
  if (!messageEntityId || !person.recipient || !await access.canRead(messageEntityId, messageId)) {
    throw await deliveryUnavailable()
  }
  const messages = tryResolve<MessageDeliveryReader>(ctx.container, MESSAGE_DELIVERY_READER)
  const channels = tryResolve<Pick<ChannelEmailReader, 'readOutboundEmail'>>(ctx.container, CHANNEL_EMAIL_READER)
  if (!messages || !channels) throw await deliveryUnavailable()
  const message = await messages.readJointEmail(scope, { messageId, senderUserId: userId, userChannelId })
  if (!message || message.senderUserId !== userId || message.sourceEntityId !== userChannelId) {
    throw await deliveryUnavailable()
  }
  const link = await channels.readOutboundEmail(scope, messageId)
  const parsed = metadataSchema.safeParse(link?.channelMetadata)
  if (!link || !parsed.success || parsed.data.crmPersonId !== personId
    || parsed.data.outboundPolicyContext.personId !== personId || !parsed.data.outboundRequiredPolicyIds.includes(CRM_OUTREACH_POLICY_ID)) {
    throw await deliveryUnavailable()
  }
  const metadata = parsed.data
  const dealId = outreachDealId(metadata.outboundPolicyContext.objects)
  if (dealId === null) throw await deliveryUnavailable()
  const { participants } = message
  const participant = participants[0]
  if (participants.length !== 1 || participant.role !== 'to' || metadata.to.length !== 1 || metadata.cc?.length || metadata.bcc?.length
    || participant.email.toLowerCase() !== metadata.to[0].toLowerCase()) {
    throw conflict(await translateCustomerToolMessage('customers.aiTools.errors.singleRecipientRequired', 'Expected one matching CRM recipient'))
  }
  const status = metadata.lastError === 'delivery_outcome_unknown' ? 'unknown'
    : participant.deliveryStatus === 'sent' && participant.sentAt ? 'sent'
    : participant.deliveryStatus === 'failed' && !participant.sentAt && ['failed', 'sent'].includes(link.deliveryStatus) ? 'failed'
    : participant.deliveryStatus === 'pending' ? 'pending' : 'unknown'
  const original = {
    id: messageId, subject: metadata.subject,
    body: typeof link.channelPayload?.text === 'string' ? link.channelPayload.text : null,
  }
  const projected = await access.projectRecord(messageEntityId, original)
  const retryable = status === 'failed' && !!metadata.deliveryFailureId && !metadata.outboundAttachments?.length
    && !link.channelPayload?.html && !!original.body && projected.body === original.body && projected.subject === original.subject
    && !!person.recipient && person.recipient.toLowerCase() === participant.email.toLowerCase()
  return {
    messageId, userChannelId, personId, dealId, stopOnReplySince: metadata.outboundPolicyContext.stopOnReplySince,
    threadId: message.threadId ?? messageId, parentMessageId: message.parentMessageId,
    status, sentAt: toIso(participant.sentAt), nextAttemptAt: toIso(participant.nextAttemptAt),
    attemptedAt: toIso(link.createdAt), recipient: participant.email,
    deliveryFailureId: metadata.deliveryFailureId ?? null, retryable,
    visibility: metadata.crmVisibility ?? 'private', subject: projected.subject, body: projected.body,
  }
}
