import { z } from 'zod'
import type { ValidateSenderChannelService } from '@open-mercato/core/modules/communication_channels/lib/send-as-user'
import { resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { resolveAiToolUserId } from '@open-mercato/shared/lib/ai/session-user'
import { forbidden, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { E } from '#generated/entities.ids.generated'
import { CustomerEntity, CustomerInteraction } from '../data/entities'
import { CRM_OUTREACH_POLICY_ID, evaluateCrmOutreachSuppression, findOpenOutreachParticipant } from '../lib/outreachSuppression'
import type { PersonEmailMessage, PersonEmailThread } from '../lib/personEmailThreads'
import { filterRowsByCustomerParents, resolveEm, toIso } from './_shared'
import { runCustomerApi } from './api-operation'
import { resolveFollowUpTarget } from './follow-up-target'
import { translateCustomerToolMessage } from './translations'
import type { CustomersToolContext } from './types'

export const threadFeatures = ['customers.people.view', 'customers.interactions.view']
export const outreachFeatures = ['customers.people.view', 'customers.email.compose']
export const emailAddress = z.string().trim().email().max(320)
export const mailboxFields = { personId: z.string().uuid(), userChannelId: z.string().uuid() }

export async function outreachPerson(ctx: CustomersToolContext, personId: string) {
  const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures: outreachFeatures } })
  const { tenantId, organizationId } = scope
  const userId = resolveAiToolUserId(ctx)
  if (scope.denyAll || !organizationId || !userId) {
    throw forbidden(await translateCustomerToolMessage('customers.aiTools.errors.staffOrganizationRequired', 'A staff user and active CRM organization are required'))
  }
  const access = resolveAiToolRecordReadGuard(ctx, outreachFeatures)
  if (!await access.canRead(E.customers.customer_entity, personId)) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.personUnavailable', 'Person unavailable'))
  const person = await findOneWithDecryption(resolveEm(ctx), CustomerEntity,
    { id: personId, tenantId, organizationId, kind: 'person', deletedAt: null },
    { fields: ['id', 'tenantId', 'organizationId', 'primaryEmail', 'updatedAt'], disableIdentityMap: true }, scope,
  )
  if (!person || person.tenantId !== tenantId || person.organizationId !== organizationId) {
    throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.personUnavailable', 'Person unavailable'))
  }
  const projected = await access.projectRecord(E.customers.customer_entity, {
    id: personId, primaryEmail: person.primaryEmail, updatedAt: toIso(person.updatedAt),
  })
  const address = emailAddress.safeParse(projected.primaryEmail)
  return {
    actor: { tenantId, organizationId, userId },
    personId, updatedAt: toIso(projected.updatedAt),
    recipient: address.success && projected.primaryEmail === person.primaryEmail ? address.data : null,
  }
}

export type OutreachPerson = Awaited<ReturnType<typeof outreachPerson>>

export async function openOutreachDeal(ctx: CustomersToolContext, person: OutreachPerson, dealId: string) {
  const { tenantId, organizationId } = person.actor
  const scope = { tenantId, organizationId }
  const target = await resolveFollowUpTarget(ctx, { dealId, requiredDealState: 'open' }, outreachFeatures)
    .catch((error: unknown) => {
      if (isCrudHttpError(error) && (error.status === 404 || error.status === 409)) return null
      throw error
    })
  if (!target?.recordVersion || target.tenantId !== tenantId || target.organizationId !== organizationId) return null
  const access = resolveAiToolRecordReadGuard(ctx, [...outreachFeatures, 'customers.deals.view'])
  if (!await access.canRead(E.customers.customer_entity, person.personId)) return null
  const link = await findOpenOutreachParticipant(resolveEm(ctx), scope, dealId, person.personId)
  if (!link || !await access.canRead(E.customers.customer_deal_person_link, link.id)) return null
  return { dealId, dealUpdatedAt: target.recordVersion }
}

export async function checkOutreach(ctx: CustomersToolContext, person: OutreachPerson, userChannelId: string, stopOnReplySince?: string) {
  const { actor, personId, recipient, updatedAt } = person
  const { tenantId, organizationId } = actor
  if (!recipient || !updatedAt) return { eligible: false, reasonCode: 'RECIPIENT_UNRESOLVED' }
  const validate = tryResolve<ValidateSenderChannelService>(ctx.container, 'communicationChannelsValidateSenderChannel')
  const mailbox = await validate?.(ctx.container, actor, userChannelId, { includeIdentity: true })
  if (!mailbox?.ok || mailbox.identity?.channelType !== 'email' || mailbox.identity.id !== userChannelId) {
    return { eligible: false, reasonCode: 'CHANNEL_UNAVAILABLE' }
  }
  const decision = await evaluateCrmOutreachSuppression({
    tenantId, organizationId, channel: 'email', container: ctx.container,
    requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
    ...(stopOnReplySince ? { senderUserId: actor.userId } : {}),
    policyContext: { version: 1, channel: 'email', personId, ...(stopOnReplySince ? { stopOnReplySince } : {}) },
    recipients: [{ role: 'to', inputIndex: 0, destination: recipient, personId }],
  })
  return {
    eligible: decision.allowed, reasonCode: decision.reasonCode, evaluatedAt: decision.evaluatedAt,
    senderAddress: mailbox.identity.address, senderGeneration: mailbox.identity.lifecycleGeneration,
  }
}

export async function visibleEmailThreads(ctx: CustomersToolContext, personId: string) {
  if (ctx.apiKeyId && !ctx.principalApiKeyId) return []
  const { threads } = await runCustomerApi<{ threads: PersonEmailThread[] }>(ctx, {
    method: 'GET', path: `/customers/people/${personId}/email-threads`,
  }, { name: 'customers.list_email_threads', requiredFeatures: threadFeatures })
  const access = resolveAiToolRecordReadGuard(ctx, threadFeatures)
  if (!access.isActive || !threads.length) return threads
  const scope = await resolveAiToolScope({ ...ctx, tool: { requiredFeatures: threadFeatures } })
  if (scope.denyAll || !await access.canRead(E.customers.customer_entity, personId)) return []
  const messages = new Map(threads.flatMap((thread) => thread.messages.map((message) => [message.id, message] as const)))
  const anchors = await findWithDecryption(resolveEm(ctx), CustomerInteraction, {
    ...scope.where, entity: personId, interactionType: 'email', deletedAt: null, externalMessageId: { $in: [...messages.keys()] },
  }, { fields: ['id', 'externalMessageId', 'dealId'], disableIdentityMap: true }, scope)
  const readable = await filterRowsByCustomerParents(access, anchors, (row) => ({ dealId: row.dealId }))
  const projected = await access.readRows(E.customers.customer_interaction, readable.map((row) => {
    const message = messages.get(row.externalMessageId ?? '')
    return { id: row.id, externalMessageId: row.externalMessageId, title: message?.subject, body: message?.bodyText }
  }))
  const visible = new Map(projected.map((row) => [row.externalMessageId, row]))
  return threads.flatMap((thread) => {
    const entries = thread.messages.flatMap((message) => {
      const row = visible.get(message.id)
      return row ? [{ ...message, subject: row.title ?? null, bodyText: row.body ?? null }] : []
    })
    return entries.length ? [{ threadKey: thread.threadKey, messages: entries }] : []
  })
}

export function messageEvidence(message: PersonEmailMessage) {
  return {
    messageId: message.messageId,
    direction: message.direction,
    authoredByViewer: message.authoredByViewer,
    fromEmail: message.fromEmail,
    to: message.to,
    subject: message.subject,
    bodyText: message.bodyText?.slice(0, 4000) ?? null,
    bodyTruncated: (message.bodyText?.length ?? 0) > 4000,
    sentAt: message.sentAt,
    delivery: message.delivery,
  }
}
