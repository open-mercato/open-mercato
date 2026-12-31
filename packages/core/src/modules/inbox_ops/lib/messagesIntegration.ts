import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getRecipientUserIdsForFeature } from '../../notifications/lib/notificationRecipients'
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
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/lib/messagesIntegration.ts
 * Resolve a real user ID to use as the message sender.
 * Tries to find the forwarding user by email in the auth users table,
 * then falls back to the first recipient (admin with proposals.view).
 * Last resort: SYSTEM_USER_ID (zero UUID).
=======
 * Resolve the platform sender user ID for an incoming inbox email message.
 *
 * Incoming emails arrive from outside the platform with unauthenticated `From`
 * headers and MUST NOT be attributed to a staff member — neither by matching
 * the `From` address against `users` nor by falling back to a recipient.
 * Always returns the neutral zero-UUID system sender sentinel while the
 * external sender identity is carried on `externalEmail` / `externalName`.
>>>>>>> b56a1396e6 (fix(inbox_ops): use system sender for incoming email messages (#14000) (#14510)):packages/inbox-ops/src/modules/inbox_ops/lib/messagesIntegration.ts
 */
export async function resolveMessageSenderUserId(
  em: EntityManager,
  forwardedByEmail: string,
  recipientUserIds: string[],
  scope: { tenantId: string; organizationId: string },
): Promise<string> {
  try {
    // users.email is a plaintext login field, not encrypted at field level,
    // so findOneWithDecryption is unnecessary here.
    const db = em.getKysely<any>() as any
    const normalizedEmail = forwardedByEmail.trim().toLowerCase()
    if (normalizedEmail) {
      const row = await db
        .selectFrom('users')
        .select('id')
        .where('email', '=', normalizedEmail)
        .where('deleted_at', 'is', null)
        .executeTakeFirst() as { id?: string } | undefined
      if (row?.id) return row.id
    }
  } catch {
    // User lookup failed — fall through
  }
  if (recipientUserIds.length > 0) return recipientUserIds[0]
  return SYSTEM_USER_ID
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
    const db = em.getKysely<any>()
    const recipientUserIds = await getRecipientUserIdsForFeature(
      db, ctx.scope.tenantId, 'inbox_ops.proposals.view',
    )

    const recipients = recipientUserIds.map((userId) => ({ userId, type: 'to' as const }))
    // Use rawText (full thread) instead of cleanedText (stripped quotes) so
    // the Messages module preserves the complete email conversation.
    const bodyText = email.rawText || email.cleanedText || ''

<<<<<<< HEAD:packages/core/src/modules/inbox_ops/lib/messagesIntegration.ts
    // Resolve a real user as sender — prefer the forwarding user, fall back
    // to the first recipient (admin with proposals.view feature) so the
    // Messages UI can display an actual user name instead of the zero UUID.
=======
    // Always attribute incoming external mail to the neutral system sender so
    // an outside email never impersonates a staff member; carry the external
    // address on `externalEmail` / `externalName` and mark `inboundFromChannel`
    // so the external sender is not recorded as an outbound "To" participant.
>>>>>>> b56a1396e6 (fix(inbox_ops): use system sender for incoming email messages (#14000) (#14510)):packages/inbox-ops/src/modules/inbox_ops/lib/messagesIntegration.ts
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
        visibility: recipients.length > 0 ? 'internal' as const : 'public' as const,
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
    const db = em.getKysely<any>()
    const recipientUserIds = await getRecipientUserIdsForFeature(
      db, ctx.scope.tenantId, 'inbox_ops.proposals.view',
    )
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
    logger.error('Failed to create reply message record', { err })
    return null
  }
}
