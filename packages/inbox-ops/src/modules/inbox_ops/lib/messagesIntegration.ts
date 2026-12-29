import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getRecipientUserIdsForFeature } from '@open-mercato/core/modules/notifications/lib/notificationRecipients'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { formatExternalEmailDisplayName } from './externalSender'

const logger = createLogger('inbox_ops').child({ component: 'messages' })

interface ResolverLike {
  resolve: <T = unknown>(name: string) => T
}

function asContainer(resolver: ResolverLike): AwilixContainer {
  return resolver as unknown as AwilixContainer
}

interface MessagesIntegrationScope {
  tenantId: string
  organizationId: string
  userId: string
}

interface MessagesIntegrationContext {
  container: ResolverLike
  scope: MessagesIntegrationScope
}

interface InboxEmailData {
  id: string
  subject: string
  cleanedText?: string | null
  rawText?: string | null
  forwardedByAddress: string
  forwardedByName?: string | null
  status: string
}

interface DraftReplyData {
  to: string
  toName?: string | null
  subject: string
  body: string
}

// Neutral zero-UUID system sender sentinel recognized by the Messages module
// (matches SYSTEM_SENDER_USER_ID without introducing a cross-module import).
const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000000'

/**
 * Resolve the platform sender user ID for an incoming inbox email message.
 *
 * Incoming emails arrive from outside the platform with unauthenticated `From`
 * headers and MUST NOT be attributed to a staff member — neither by matching
 * the `From` address against `users` nor by falling back to a recipient.
 * Always returns the neutral zero-UUID system sender sentinel while the
 * external sender identity is carried on `externalEmail` / `externalName`.
 */
export async function resolveMessageSenderUserId(
  _em: EntityManager,
  _forwardedByEmail: string,
  _recipientUserIds: string[],
  _scope: { tenantId: string; organizationId: string },
): Promise<string> {
  return SYSTEM_USER_ID
}

async function resolveMessageRecipients(em: EntityManager, ctx: MessagesIntegrationContext) {
  const feature = 'inbox_ops.proposals.view'
  const candidates = await getRecipientUserIdsForFeature(em.getKysely(), ctx.scope.tenantId, feature)
  if (candidates.length === 0) return []
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  return rbac.filterUsersByOrganizationFeatures(candidates, ctx.scope, [feature])
}

function resolveCommandBus(container: ResolverLike): CommandBus | null {
  try {
    const bus = container.resolve('commandBus') as CommandBus
    return bus && typeof bus.execute === 'function' ? bus : null
  } catch {
    return null
  }
}

/**
 * Creates an internal message record for an incoming inbox email.
 *
 * The message is delivered to all users with the `inbox_ops.proposals.view`
 * feature in the tenant — mirroring the same audience that sees proposals
 * in the inbox_ops module. This follows the shared-queue pattern used by
 * all major ERP/CRM systems (Salesforce queues, Dynamics 365 queues,
 * HubSpot shared inboxes, Odoo team followers).
 */
export async function createMessageRecordForEmail(
  email: InboxEmailData,
  ctx: MessagesIntegrationContext,
): Promise<string | null> {
  try {
    const commandBus = resolveCommandBus(ctx.container)
    if (!commandBus) return null

    const em = ctx.container.resolve('em') as EntityManager
    const recipientUserIds = await resolveMessageRecipients(em, ctx)
    if (recipientUserIds.length === 0) return null

    const recipients = recipientUserIds.map((userId) => ({ userId, type: 'to' as const }))
    // Use rawText (full thread) instead of cleanedText (stripped quotes) so
    // the Messages module preserves the complete email conversation.
    const bodyText = email.rawText || email.cleanedText || ''

    // Always attribute incoming external mail to the neutral system sender so
    // an outside email never impersonates a staff member; carry the external
    // address on `externalEmail` / `externalName` and mark `inboundFromChannel`
    // so the external sender is not recorded as an outbound "To" participant.
    const senderUserId = await resolveMessageSenderUserId(
      em, email.forwardedByAddress, recipientUserIds, ctx.scope,
    )
    const externalEmail = typeof email.forwardedByAddress === 'string'
      ? (email.forwardedByAddress.trim() || undefined)
      : undefined
    const externalName = formatExternalEmailDisplayName(email.forwardedByName, externalEmail)

    const { result } = await commandBus.execute('messages.messages.compose', {
      input: {
        type: 'inbox_ops.email',
        visibility: 'internal' as const,
        idempotencyKey: `inbox_ops:email:${email.id}`,
        sourceEntityType: 'inbox_ops:inbox_email',
        sourceEntityId: email.id,
        externalEmail,
        externalName,
        inboundFromChannel: true,
        recipients,
        subject: email.subject,
        body: bodyText.slice(0, 50000),
        bodyFormat: 'text' as const,
        priority: 'normal' as const,
        isDraft: false,
        sendViaEmail: false,
        objects: [
          {
            entityModule: 'inbox_ops',
            entityType: 'inbox_email',
            entityId: email.id,
            actionRequired: false,
          },
        ],
        tenantId: ctx.scope.tenantId,
        organizationId: ctx.scope.organizationId,
        userId: senderUserId,
      },
      ctx: {
        container: asContainer(ctx.container),
        auth: null,
        tenantId: ctx.scope.tenantId,
        organizationScope: null,
        selectedOrganizationId: ctx.scope.organizationId,
        organizationIds: [ctx.scope.organizationId],
      },
    })

    const messageId = (result as { id: string })?.id ?? null
    return messageId
  } catch (err) {
    reportTelemetryError(err, { module: 'inbox_ops', code: 'inbox_ops.message_compose_failed' })
    logger.error('Failed to create message record for email', { err })
    return null
  }
}

export async function createMessageRecordForReply(
  reply: DraftReplyData,
  inboxEmailId: string,
  ctx: MessagesIntegrationContext,
): Promise<{ messageId: string } | null> {
  try {
    const commandBus = resolveCommandBus(ctx.container)
    if (!commandBus) return null

    const em = ctx.container.resolve('em') as EntityManager
    const recipientUserIds = await resolveMessageRecipients(em, ctx)
    if (recipientUserIds.length === 0) return null

    const recipients = recipientUserIds.map((userId) => ({ userId, type: 'to' as const }))

    const { result } = await commandBus.execute('messages.messages.compose', {
      input: {
        type: 'inbox_ops.reply',
        visibility: 'internal' as const,
        sourceEntityType: 'inbox_ops:inbox_email',
        sourceEntityId: inboxEmailId,
        externalEmail: reply.to,
        externalName: reply.toName ?? undefined,
        recipients,
        subject: reply.subject,
        body: reply.body,
        bodyFormat: 'text' as const,
        priority: 'normal' as const,
        isDraft: false,
        sendViaEmail: false,
        objects: [
          {
            entityModule: 'inbox_ops',
            entityType: 'inbox_email',
            entityId: inboxEmailId,
            actionRequired: false,
          },
        ],
        tenantId: ctx.scope.tenantId,
        organizationId: ctx.scope.organizationId,
        userId: ctx.scope.userId,
      },
      ctx: {
        container: asContainer(ctx.container),
        auth: null,
        tenantId: ctx.scope.tenantId,
        organizationScope: null,
        selectedOrganizationId: ctx.scope.organizationId,
        organizationIds: [ctx.scope.organizationId],
      },
    })

    const messageId = (result as { id: string })?.id ?? null
    if (!messageId) return null
    return { messageId }
  } catch (err) {
    reportTelemetryError(err, { module: 'inbox_ops', code: 'inbox_ops.message_compose_failed' })
    logger.error('Failed to create reply message record', { err })
    return null
  }
}
