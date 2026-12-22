import { collectMessageCustomerReferences, lockCustomerReferences } from '../lib/customerReferenceGuard'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  buildOptimisticLockConflictBody,
  enforceCommandOptimisticLock,
  enforceCommandOptimisticLockWithGuards,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isMessageComposerUploadRecordId,
  MAILBOX_ATTACHMENT_COUNT_LIMIT,
  type ComposeTransactionGuard,
  type MailboxComposeTransaction,
} from '@open-mercato/shared/modules/messages/compose-payload'
import { ensureChannelInboxRecipient } from '../lib/channelInboxRecipient'
import { Message, MessageObject, MessageChannelInboxState, MessageRecipient, type MessageActionData } from '../data/entities'
import { emitMessagesEvent } from '../events'
import {
  composeMessageSchema,
  forwardMessageSchema,
  replyMessageSchema,
  updateDraftSchema,
} from '../data/validators'
import {
  copyAttachmentsForForwardMessages,
  deleteMessageAttachmentRows,
  enqueueMessageAttachmentSectionCleanup,
  linkAttachmentsToMessage,
  linkLibraryAttachmentsToMessage,
  moveComposerAttachmentsToMessage,
  type DeletedMessageAttachmentRows,
} from '../lib/attachments'
import { sanitizeMessageActionHref } from '../lib/action-href'
import { resolveMessageActionData } from '../lib/actions'
import { resolveAttachmentLinkAccess } from '../lib/attachmentLinkAccess'
import {
  EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
  resolveActorFeatures,
  resolveMessageChannelThreadAccess,
} from '../lib/channelThreadAccess'
import { MESSAGE_ENTITY_ID, MESSAGE_OPTIMISTIC_LOCK_RESOURCE_KIND, SYSTEM_SENDER_USER_ID } from '../lib/constants'
import { delegateComposeToSender } from '../lib/composeSenderDelegation'
import { SEND_AS_USER_SOURCE_ENTITY_TYPE } from '../lib/messageSourceEntityTypes'
import { canPostToChannelThread, canUseChannelThreadFallback, canUseMessageEmailFeature } from '../lib/routeHelpers'
import { getMessageTypeOrDefault } from '../lib/message-types-registry'
import { validateMessageObjectsForType } from '../lib/object-validation'
import { assertExternalEmailBudget } from '../lib/externalEmailBudget'
import {
  assertOutboundPoliciesAllowed,
  hasOutboundPoliciesToEvaluate,
  normalizeOutboundRecipients,
} from '../lib/outboundPolicy'
import { buildForwardBodyFromLegacyInput, buildForwardPreviewFromThreadSlice, buildForwardThreadSlice } from '../lib/forwarding'
import { collectMessageDealIds, lockLiveMessageDealReferences, lockMessageDealReferences } from '../lib/dealReferenceGuard'
import {
  assertOrganizationAccess,
  getAttachmentIdsForMessage,
  loadMessageAggregateSnapshot,
  restoreMessageAggregateSnapshot,
  type MessageAggregateSnapshot,
  type MessageScopeInput,
} from './shared'

type MessageSentEventPayload = {
  messageId: string
  senderUserId: string
  recipientUserIds: string[]
  sendViaEmail: boolean
  /**
   * The message arrived from an external channel (#6093). Its `senderUserId`
   * is the channel's system user and its real correspondent lives in
   * `externalName` / `externalEmail`; subscribers that show a sender read it
   * from there.
   */
  inboundFromChannel?: boolean
  externalEmail?: string | null
  forwardedFrom?: string
  replyTo?: string
  tenantId: string
  organizationId?: string | null
}

type ContainerWithResolve = {
  resolve: (name: string) => unknown
}

async function emitMessageSentEvent(_container: ContainerWithResolve, payload: MessageSentEventPayload) {
  await emitMessagesEvent('messages.message.sent', payload, {
    persistent: true,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId ?? null,
  })
}

async function emitMessageDeletedEvent(_container: ContainerWithResolve, payload: {
  messageId: string
  actorUserId: string
  target: 'sender' | 'recipient'
  tenantId: string
  organizationId: string | null
}) {
  await emitMessagesEvent(
    'messages.message.deleted',
    { ...payload, recipientUserId: payload.actorUserId },
    {
      persistent: true,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    },
  )
}

async function emitMessageGloballyDeletedEvent(_container: ContainerWithResolve, payload: {
  messageId: string
  actorUserId: string
  recipientUserIds: string[]
  tenantId: string
  organizationId: string | null
}) {
  const audience = Array.from(new Set([payload.actorUserId, ...payload.recipientUserIds]))
  await emitMessagesEvent(
    'messages.message.deleted',
    {
      messageId: payload.messageId,
      actorUserId: payload.actorUserId,
      target: 'global',
      recipientUserIds: audience,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    },
    {
      persistent: true,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    },
  )
}

async function emitMessageIndexUpsert(
  container: ContainerWithResolve,
  payload: {
    messageId: string
    tenantId: string
    organizationId: string | null
  },
) {
  let bus: { emitEvent: (name: string, body: unknown, options?: unknown) => Promise<void> } | null = null
  try {
    bus = container.resolve('eventBus') as { emitEvent: (name: string, body: unknown, options?: unknown) => Promise<void> }
  } catch {
    bus = null
  }

  if (!bus) return

  await bus.emitEvent(
    'query_index.upsert_one',
    {
      entityType: MESSAGE_ENTITY_ID,
      recordId: payload.messageId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      crudAction: 'updated',
      coverageBaseDelta: 1,
    },
    {
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    },
  ).catch(() => undefined)
}

const scopeSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  userId: z.string().uuid(),
})

const composeCommandSchema = composeMessageSchema.safeExtend({
  tenantId: scopeSchema.shape.tenantId,
  organizationId: scopeSchema.shape.organizationId,
  userId: scopeSchema.shape.userId,
  // Optional dedup key (inbound email ingest sets it; other callers leave it
  // undefined). When set, a re-issued compose returns the first message instead
  // of creating a duplicate.
  idempotencyKey: z.string().min(1).max(255).optional(),
  externalEmailRecipients: z.array(z.string().email()).min(1).optional(),
  mailboxComposeMessageType: z.string().min(1).optional(),
  mailboxComposeUpload: z.object({
    recordId: z.string().refine(isMessageComposerUploadRecordId),
    attachmentIds: z.array(z.string().uuid()).min(1).max(MAILBOX_ATTACHMENT_COUNT_LIMIT),
  }).optional(),
})

const updateDraftCommandSchema = updateDraftSchema.safeExtend({
  messageId: z.string().uuid(),
  tenantId: scopeSchema.shape.tenantId,
  organizationId: scopeSchema.shape.organizationId,
  userId: scopeSchema.shape.userId,
})

const replyCommandSchema = replyMessageSchema.safeExtend({
  messageId: z.string().uuid(),
  tenantId: scopeSchema.shape.tenantId,
  organizationId: scopeSchema.shape.organizationId,
  userId: scopeSchema.shape.userId,
})

const forwardCommandSchema = forwardMessageSchema.safeExtend({
  messageId: z.string().uuid(),
  tenantId: scopeSchema.shape.tenantId,
  organizationId: scopeSchema.shape.organizationId,
  userId: scopeSchema.shape.userId,
})

const deleteForActorCommandSchema = z.object({
  messageId: z.string().uuid(),
  tenantId: scopeSchema.shape.tenantId,
  organizationId: scopeSchema.shape.organizationId,
  userId: scopeSchema.shape.userId,
})

type ComposeCommandInput = z.infer<typeof composeCommandSchema>
type UpdateDraftCommandInput = z.infer<typeof updateDraftCommandSchema>
type ReplyCommandInput = z.infer<typeof replyCommandSchema>
type ForwardCommandInput = z.infer<typeof forwardCommandSchema>
type DeleteForActorCommandInput = z.infer<typeof deleteForActorCommandSchema>

type MessageDeleteUndoState = {
  channelScope?: z.infer<typeof scopeSchema>
  messageId: string
  messageDeletedAt: string | null
  recipientId: string | null
  recipientStatus: 'unread' | 'read' | 'archived' | 'deleted' | null
  recipientDeletedAt: string | null
}

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null
  return new Date(value)
}

function buildReplySubject(subject: string): string {
  if (/^re:\s*/i.test(subject)) return subject
  return `Re: ${subject}`
}

async function requireMessageById(
  em: EntityManager,
  scope: MessageScopeInput,
  messageId: string,
) {
  const message = await findOneWithDecryption(
    em,
    Message,
    {
      id: messageId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    undefined,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    },
  )
  if (!message) throw new Error('Message not found')
  assertOrganizationAccess(scope, message)
  return message
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: string }).code
  if (code === '23505') return true
  const message = (err as { message?: string }).message
  return typeof message === 'string' && /duplicate key value|unique constraint/i.test(message)
}

type ComposeMessageResult = {
  id: string
  threadId: string | null
  externalEmail: string | null
  isDraft: boolean
  recipientUserIds: string[]
  /**
   * True when this was an idempotent replay — an existing message was returned
   * and nothing was written. Signals `buildLog` to skip the audit/undo entry.
   */
  deduplicated?: boolean
}

async function buildComposeResultFromExisting(
  em: EntityManager,
  message: Message,
): Promise<ComposeMessageResult> {
  const recipients = await findWithDecryption(
    em,
    MessageRecipient,
    { messageId: message.id, deletedAt: null },
    undefined,
    { tenantId: message.tenantId, organizationId: message.organizationId ?? null },
  )
  return {
    id: message.id,
    threadId: message.threadId ?? null,
    externalEmail: message.externalEmail ?? null,
    isDraft: message.isDraft,
    recipientUserIds: recipients.map((recipient) => recipient.recipientUserId),
    deduplicated: true,
  }
}

/**
 * `parentMessageId` is trusted: the thread is derived from it without a read
 * check, because the acting `userId` is itself an input and server-side callers
 * (channel ingest) pass parents the actor is not a participant of. Every surface
 * that accepts a parent from a caller MUST resolve it against its own read rule
 * first (`resolveReplyParentMessage` for the messages API).
 */
const composeMessageCommand: CommandHandler<unknown, { id: string; threadId: string | null; externalEmail: string | null; isDraft: boolean; recipientUserIds: string[]; deduplicated?: boolean }> = {
  id: 'messages.messages.compose',
  async execute(rawInput, ctx) {
    const input = composeCommandSchema.parse(rawInput)
    const { persistMailboxDelivery, composeTransactionGuard } = ctx as CommandRuntimeContext & MailboxComposeTransaction & ComposeTransactionGuard
    if ((input.mailboxComposeUpload || input.mailboxComposeMessageType) && !persistMailboxDelivery) {
      throw new Error('[internal] Mailbox composer payload requires a delivery link writer')
    }
    if (input.objects?.length) {
      const objectValidationError = validateMessageObjectsForType(input.mailboxComposeMessageType ?? input.type, input.objects)
      if (objectValidationError) throw new Error(objectValidationError)
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

    // Idempotency fast-path: a retried inbound-email ingest re-issues compose
    // for the same source message (the first attempt committed the message but a
    // downstream transient failure rolled the ingest back). Return that message
    // so the retry cannot create a duplicate.
    if (input.idempotencyKey) {
      const existing = await findOneWithDecryption(
        em,
        Message,
        { tenantId: input.tenantId, idempotencyKey: input.idempotencyKey },
        undefined,
        scope,
      )
      if (existing) return buildComposeResultFromExisting(em, existing)
    }

    if (!input.isDraft && (input.sendViaEmail || input.externalEmailRecipients?.length) && input.externalEmail) {
      await assertExternalEmailBudget(
        ctx.container,
        { tenantId: input.tenantId, userId: input.userId },
        input.externalEmailRecipients ? [input.externalEmail, ...input.externalEmailRecipients] : input.externalEmail,
      )
      if (
        !input.inboundFromChannel &&
        input.sourceEntityType !== SEND_AS_USER_SOURCE_ENTITY_TYPE &&
        hasOutboundPoliciesToEvaluate()
      ) {
        const externalRecipients = input.externalEmailRecipients?.length
          ? input.externalEmailRecipients
          : [input.externalEmail]
        await assertOutboundPoliciesAllowed({
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          channel: 'email',
          recipients: normalizeOutboundRecipients({ to: externalRecipients }),
          policyContext: {
            version: 1,
            channel: 'email',
            ...(input.objects?.length
              ? {
                  objects: input.objects.map((obj) => ({
                    entityModule: obj.entityModule,
                    entityType: obj.entityType,
                    entityId: obj.entityId,
                  })),
                }
              : {}),
          },
          container: ctx.container,
        })
      }
    }

    let messageId = ''
    let responseThreadId: string | null = null
    let responseExternalEmail: string | null = null

    const composeTx = em.transactional(async (trx) => {
      await composeTransactionGuard?.(trx)
      await lockCustomerReferences(trx, collectMessageCustomerReferences(input.objects), scope)
      await lockLiveMessageDealReferences(trx, collectMessageDealIds(input.objects), scope)
      const threadId = input.parentMessageId
        ? (
          await findOneWithDecryption(
            trx,
            Message,
            {
              id: input.parentMessageId,
              tenantId: input.tenantId,
              organizationId: input.organizationId,
              deletedAt: null,
            },
            undefined,
            scope,
          )
        )?.threadId ?? input.parentMessageId
        : undefined

      // Honor the caller's explicit `sendViaEmail` (#6089, #6090). The messages API
      // route forces email delivery for public messages a user composes; internal
      // callers (communication_channels inbound ingest, send-as-user) compose
      // `visibility: 'public'` with `sendViaEmail: false` on purpose. Forcing it
      // here echoed every inbound email back to its sender through the tenant
      // system email channel and made send-as-user deliver twice.
      const sendViaEmail = input.sendViaEmail
      const sentAt = input.sentAt === undefined ? new Date() : input.sentAt
      const message = trx.create(Message, {
        type: input.type,
        visibility: input.visibility ?? null,
        sourceEntityType: input.sourceEntityType,
        sourceEntityId: input.sourceEntityId,
        externalEmail: input.externalEmail,
        externalName: input.externalName,
        threadId: threadId ?? undefined,
        parentMessageId: input.parentMessageId,
        senderUserId: input.userId,
        subject: input.subject,
        body: input.body,
        bodyFormat: input.bodyFormat,
        priority: input.priority,
        status: input.isDraft ? 'draft' : 'sent',
        isDraft: input.isDraft ?? false,
        // #6095: channel ingest passes the provider's timestamp so an imported
        // mailbox sorts by when the mail was received, not when it was imported.
        sentAt: input.isDraft ? null : sentAt,
        actionData: input.actionData as MessageActionData | undefined,
        sendViaEmail,
        idempotencyKey: input.idempotencyKey ?? null,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })

      await trx.persist(message).flush()
      if (!threadId && !input.isDraft && !message.threadId) {
        message.threadId = message.id
        await trx.flush()
      }

      for (const recipient of input.recipients) {
        trx.persist(trx.create(MessageRecipient, {
          messageId: message.id,
          recipientUserId: recipient.userId,
          recipientType: recipient.type,
          status: 'unread',
        }))
      }

      if (input.objects) {
        for (const obj of input.objects) {
          trx.persist(trx.create(MessageObject, {
            messageId: message.id,
            entityModule: obj.entityModule,
            entityType: obj.entityType,
            entityId: obj.entityId,
            actionRequired: obj.actionRequired,
            actionType: obj.actionType,
            actionLabel: obj.actionLabel,
          }))
        }
      }

      await trx.flush()

      if (input.attachmentIds?.length) {
        await linkAttachmentsToMessage(
          trx,
          message.id,
          input.attachmentIds,
          input.organizationId,
          input.tenantId,
          resolveAttachmentLinkAccess(ctx),
        )
      }

      if (input.attachmentRecordId) {
        await linkLibraryAttachmentsToMessage(
          trx,
          message.id,
          input.attachmentRecordId,
          input.organizationId,
          input.tenantId,
          resolveAttachmentLinkAccess(ctx),
        )
      }

      if (input.mailboxComposeUpload) {
        const moved = await moveComposerAttachmentsToMessage(trx, ctx.container, {
          ...input.mailboxComposeUpload,
          messageId: message.id,
          auth: {
            ...ctx.auth,
            sub: input.userId,
            userId: input.userId,
            tenantId: input.tenantId,
            orgId: input.organizationId,
          },
        })
        if (!moved) {
          const { t } = await resolveTranslations()
          throw new CrudHttpError(422, {
            error: t('communication_channels.errors.attachments.notFound', 'One of the attached files is not available.'),
          })
        }
      }

      await persistMailboxDelivery?.(trx, {
        messageId: message.id,
        threadId: message.threadId ?? message.id,
      })

      messageId = message.id
      responseThreadId = message.threadId ?? null
      responseExternalEmail = message.externalEmail ?? null
    })
    try {
      await composeTx
    } catch (err) {
      // Lost a concurrent race on the same idempotency key — return the message
      // the winning compose created. A propagated 23505 would otherwise be
      // classified permanent and dead-letter the inbound mail.
      if (input.idempotencyKey && isUniqueViolation(err)) {
        const existing = await findOneWithDecryption(
          em.fork(),
          Message,
          { tenantId: input.tenantId, idempotencyKey: input.idempotencyKey },
          undefined,
          scope,
        )
        if (existing) return buildComposeResultFromExisting(em.fork(), existing)
      }
      throw err
    }

    if (!input.isDraft) {
      await emitMessageSentEvent(ctx.container, {
        messageId,
        senderUserId: input.userId,
        recipientUserIds: input.recipients.map((recipient) => recipient.userId),
        sendViaEmail: input.sendViaEmail,
        inboundFromChannel: input.inboundFromChannel === true,
        externalEmail: responseExternalEmail,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    }

    await emitMessageIndexUpsert(ctx.container, {
      messageId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })

    return {
      id: messageId,
      threadId: responseThreadId,
      externalEmail: responseExternalEmail,
      isDraft: input.isDraft,
      recipientUserIds: input.recipients.map((recipient) => recipient.userId),
    }
  },
  async captureAfter(_input, result, ctx) {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadMessageAggregateSnapshot(em, result.id)
  },
  buildLog: async ({ input, result, snapshots }) => {
    // Idempotent replay: execute returned a pre-existing message without writing
    // anything. Skip the audit entry entirely — logging it as a fresh "Compose
    // message" would both misrepresent the dedup and expose an undo that
    // soft-deletes a legitimately-received inbound message.
    if (result.deduplicated) return { skipLog: true }
    const parsed = composeCommandSchema.parse(input)
    return {
      actionLabel: parsed.isDraft ? 'Create draft message' : 'Compose message',
      resourceKind: 'messages.message',
      resourceId: result.id,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      ...(parsed.mailboxComposeUpload || parsed.mailboxComposeMessageType ? { replayable: false } : {}),
      payload: {
        undo: {
          after: (snapshots.after as MessageAggregateSnapshot | undefined) ?? null,
        } satisfies UndoPayload<MessageAggregateSnapshot>,
      },
      snapshotAfter: snapshots.after ?? null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<UndoPayload<MessageAggregateSnapshot>>(logEntry)
    const after = undo?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await em.findOne(Message, { id: after.message.id })
    if (!message) return
    message.deletedAt = new Date()
    await em.flush()
    if (!after.message.isDraft) {
      await emitMessageGloballyDeletedEvent(ctx.container, {
        messageId: after.message.id,
        actorUserId: after.message.senderUserId,
        recipientUserIds: after.recipients.map((recipient) => recipient.recipientUserId),
        tenantId: after.message.tenantId,
        organizationId: after.message.organizationId,
      })
    }
  },
}

function draftDelivery(input: UpdateDraftCommandInput, message: Message) {
  return {
    visibility: input.visibility ?? message.visibility,
    threadId: message.threadId ?? message.id,
    sendViaEmail: input.sendViaEmail ?? message.sendViaEmail,
    externalEmail: input.externalEmail ?? message.externalEmail,
  }
}

function assertDraftOwner(message: Message, userId: string): void {
  if (message.senderUserId !== userId) throw new Error('Access denied')
  if (!message.isDraft) throw new Error('Only draft messages can be edited')
}

const updateDraftCommand: CommandHandler<unknown, { ok: true; id: string }> = {
  id: 'messages.messages.update_draft',
  async prepare(rawInput, ctx) {
    const input = updateDraftCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadMessageAggregateSnapshot(em, input.messageId, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const input = updateDraftCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId, userId: input.userId }
    let message = await requireMessageById(em, scope, input.messageId)
    assertDraftOwner(message, input.userId)
    const checkedVersion = message.updatedAt
    const checkedVersionTime = checkedVersion.getTime()
    const isSending = input.isDraft === false
    const senderChannelId = isSending ? input.senderChannelId : undefined
    const delivery = isSending ? draftDelivery(input, message) : undefined
    if (delivery) {
      const requiresEmailFeature =
        delivery.visibility === 'public' || Boolean(senderChannelId) || delivery.sendViaEmail
      const requiresChannelThreadAccess =
        delivery.visibility === 'public' || Boolean(senderChannelId)
      if (
        (requiresEmailFeature && !(await canUseMessageEmailFeature(ctx, scope))) ||
        (requiresChannelThreadAccess && !(await canPostToChannelThread(ctx, scope, delivery.threadId)))
      ) {
        throw new Error('Access denied')
      }
    }

    if (
      isSending &&
      input.actionData === undefined &&
      resolveMessageActionData(message)?.actions.some((action) =>
        action.href != null && sanitizeMessageActionHref(action.href) == null,
      )
    ) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: translate('messages.errors.actionLinkUnavailable', 'This action link is unavailable.'),
      })
    }

    const nextMessageType = input.type ?? message.type
    if (input.objects) {
      const objectValidationError = validateMessageObjectsForType(nextMessageType, input.objects)
      if (objectValidationError) throw new Error(objectValidationError)
    } else if (input.type !== undefined) {
      const existingObjects = await em.find(MessageObject, { messageId: message.id })
      if (existingObjects.length > 0) {
        const objectValidationError = validateMessageObjectsForType(
          nextMessageType,
          existingObjects.map((item) => ({
            entityModule: item.entityModule,
            entityType: item.entityType,
            entityId: item.entityId,
          })),
        )
        if (objectValidationError) throw new Error(objectValidationError)
      }
    }

    const recipientScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const recipientFilter = { messageId: message.id, deletedAt: null }
    if (delivery) {
      const recipientCount = input.recipients
        ? input.recipients.length
        : delivery.visibility === 'public'
          ? 0
          : (await findWithDecryption(em, MessageRecipient, recipientFilter, undefined, recipientScope)).length
      if (delivery.visibility !== 'public' && recipientCount === 0) {
        throw new Error('at least one recipient is required')
      }
      if (!(input.subject ?? message.subject)?.trim()) throw new Error('subject is required')
      if (!(input.body ?? message.body)?.trim()) throw new Error('body is required')
      if (!senderChannelId && (delivery.visibility === 'public' || delivery.sendViaEmail) && delivery.externalEmail) {
        await assertExternalEmailBudget(ctx.container, { tenantId: scope.tenantId, userId: scope.userId }, delivery.externalEmail)
        if (hasOutboundPoliciesToEvaluate()) {
          const draftObjects = await em.find(MessageObject, { messageId: message.id })
          await assertOutboundPoliciesAllowed({
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            messageId: message.id,
            channel: 'email',
            recipients: normalizeOutboundRecipients({ to: [delivery.externalEmail] }),
            policyContext: {
              version: 1,
              channel: 'email',
              objects: draftObjects.map((obj) => ({
                entityModule: obj.entityModule,
                entityType: obj.entityType,
                entityId: obj.entityId,
              })),
            },
            container: ctx.container,
          })
        }
      }
    }

    let sentEvent: MessageSentEventPayload | undefined
    let deletedAttachments: DeletedMessageAttachmentRows | null = null
    // Phase 1 mutates the managed `message` scalars; the per-phase flush issues
    // those changes before phase 2's interleaved reads run (e.g.
    // `linkAttachmentsToMessage` issues an `em.find`). Under MikroORM v7 a read
    // between a scalar mutation and the terminal flush on the same EntityManager
    // silently drops the pending changeset, so keeping the scalar edits in their
    // own phase guarantees subject/body/etc. are persisted (SPEC-018 Problem 1).
    const dealScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const customerObjectsBefore = await em.find(MessageObject, { messageId: message.id }, { refresh: true })
    const customerReferenceVersion = JSON.stringify(collectMessageCustomerReferences(customerObjectsBefore).sort((left, right) => left.recordId.localeCompare(right.recordId)))
    await withAtomicFlush(em, [async () => {
      await lockCustomerReferences(em, collectMessageCustomerReferences([...customerObjectsBefore, ...(input.objects ?? [])]), dealScope)
      const currentCustomerObjects = await em.find(MessageObject, { messageId: message.id }, { refresh: true })
      if (JSON.stringify(collectMessageCustomerReferences(currentCustomerObjects).sort((left, right) => left.recordId.localeCompare(right.recordId))) !== customerReferenceVersion) throw new CrudHttpError(409, { error: 'messages.errors.customerReferenceChanged' })
      const lockedMessage = await findOneWithDecryption(
        em,
        Message,
        { id: input.messageId, ...recipientScope, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        recipientScope,
      )
      if (!lockedMessage) throw notFound()
      message = lockedMessage
      assertDraftOwner(message, input.userId)

      const optimisticLock = {
        resourceKind: MESSAGE_OPTIMISTIC_LOCK_RESOURCE_KIND,
        resourceId: message.id,
        current: message.updatedAt,
        request: ctx.request,
      }
      if (senderChannelId) {
        await enforceCommandOptimisticLockWithGuards(ctx.container, optimisticLock)
      } else if (ctx.request) {
        enforceCommandOptimisticLock(optimisticLock)
      }

      const lockedDelivery = delivery ? draftDelivery(input, message) : undefined
      if (
        message.updatedAt.getTime() !== checkedVersionTime ||
        (delivery && lockedDelivery && (
          delivery.visibility !== lockedDelivery.visibility ||
          delivery.threadId !== lockedDelivery.threadId ||
          delivery.sendViaEmail !== lockedDelivery.sendViaEmail ||
          delivery.externalEmail !== lockedDelivery.externalEmail
        ))
      ) {
        throw new CrudHttpError(409, buildOptimisticLockConflictBody(
          message.updatedAt.toISOString(),
          checkedVersion.toISOString(),
        ))
      }

      const preloadedRecipients = delivery && !input.recipients
        ? await findWithDecryption(em, MessageRecipient, recipientFilter, undefined, recipientScope)
        : null
      if (delivery && delivery.visibility !== 'public' && (input.recipients ?? preloadedRecipients ?? []).length === 0) {
        throw new Error('at least one recipient is required')
      }

      if (lockedDelivery && senderChannelId) {
        const objects = input.objects ?? await findWithDecryption(
          em, MessageObject, { messageId: message.id }, undefined, recipientScope,
        )
        const result = await delegateComposeToSender(ctx.container, { ...scope, auth: ctx.auth }, {
          senderChannelId,
          visibility: input.visibility === null ? null : lockedDelivery.visibility,
          externalEmail: lockedDelivery.externalEmail ?? undefined,
          subject: input.subject ?? message.subject,
          body: input.body ?? message.body,
          bodyFormat: input.bodyFormat ?? message.bodyFormat,
          parentMessageId: message.parentMessageId ?? undefined,
          attachmentIds: input.attachmentIds ?? await getAttachmentIdsForMessage(em, message.id, recipientScope),
          objects: objects.map(({ entityModule, entityType, entityId }) => ({ entityModule, entityType, entityId })),
        }, {
          em,
          messageId: message.id,
          threadId: lockedDelivery.threadId,
        })
        if (!result.ok) {
          throw new CrudHttpError(result.status, { error: result.error, fieldErrors: result.fieldErrors })
        }
        if (lockedDelivery.externalEmail) {
          await assertExternalEmailBudget(
            ctx.container,
            { tenantId: scope.tenantId, userId: scope.userId },
            lockedDelivery.externalEmail,
          )
        }
      }

      if (input.type !== undefined) message.type = input.type
      if (input.visibility !== undefined) message.visibility = input.visibility
      if (input.sourceEntityType !== undefined) message.sourceEntityType = input.sourceEntityType
      if (input.sourceEntityId !== undefined) message.sourceEntityId = input.sourceEntityId
      if (input.externalEmail !== undefined) message.externalEmail = input.externalEmail
      if (input.externalName !== undefined) message.externalName = input.externalName
      if (input.subject !== undefined) message.subject = input.subject
      if (input.body !== undefined) message.body = input.body
      if (input.bodyFormat !== undefined) message.bodyFormat = input.bodyFormat
      if (input.priority !== undefined) message.priority = input.priority
      if (input.actionData !== undefined) message.actionData = input.actionData
      if (input.sendViaEmail !== undefined) message.sendViaEmail = input.sendViaEmail
      if (senderChannelId) {
        message.sourceEntityType = SEND_AS_USER_SOURCE_ENTITY_TYPE
        message.sourceEntityId = senderChannelId
        message.sendViaEmail = false
      }

      if (delivery) {
        const recipientUserIds = input.recipients
          ? input.recipients.map((recipient) => recipient.userId)
          : (preloadedRecipients ?? []).map((recipient) => recipient.recipientUserId)
        sentEvent = {
          messageId: message.id,
          senderUserId: input.userId,
          recipientUserIds,
          sendViaEmail: !senderChannelId && (delivery.visibility === 'public' || delivery.sendViaEmail),
          externalEmail: message.externalEmail ?? null,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        }
      }
    }, async () => {
      if (input.recipients) {
        await em.nativeDelete(MessageRecipient, { messageId: message.id })
        for (const recipient of input.recipients) {
          em.persist(em.create(MessageRecipient, {
            messageId: message.id,
            recipientUserId: recipient.userId,
            recipientType: recipient.type,
            status: 'unread',
          }))
        }
      }

      if (input.objects) {
        const requestedDealIds = collectMessageDealIds(input.objects)
        if (requestedDealIds.length > 0) {
          await lockMessageDealReferences(em, requestedDealIds, dealScope)
          const currentDealIds = new Set(collectMessageDealIds(
            await em.find(MessageObject, { messageId: message.id }, { refresh: true }),
          ))
          await lockLiveMessageDealReferences(
            em,
            requestedDealIds.filter((dealId) => !currentDealIds.has(dealId)),
            dealScope,
          )
        }
        await em.nativeDelete(MessageObject, { messageId: message.id })
        for (const object of input.objects) {
          em.persist(em.create(MessageObject, {
            messageId: message.id,
            entityModule: object.entityModule,
            entityType: object.entityType,
            entityId: object.entityId,
            actionRequired: object.actionRequired,
            actionType: object.actionType,
            actionLabel: object.actionLabel,
          }))
        }
      }

      if (input.attachmentIds) {
        deletedAttachments = await deleteMessageAttachmentRows(em, {
          messageId: message.id,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          excludeIds: input.attachmentIds,
          keepCopiesOfExcludedIds: true,
        })
        await linkAttachmentsToMessage(
          em,
          message.id,
          input.attachmentIds,
          input.organizationId,
          input.tenantId,
          resolveAttachmentLinkAccess(ctx),
        )
      }

      if (isSending) {
        message.isDraft = false
        message.status = 'sent'
        message.sentAt = new Date()
        if (!message.threadId) message.threadId = message.id
      }
    }], { transaction: true })
    if (deletedAttachments) await enqueueMessageAttachmentSectionCleanup(deletedAttachments)

    await emitMessageIndexUpsert(ctx.container, {
      messageId: message.id,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })

    if (sentEvent) await emitMessageSentEvent(ctx.container, sentEvent)

    return { ok: true, id: message.id }
  },
  async captureAfter(rawInput, _result, ctx) {
    const input = updateDraftCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadMessageAggregateSnapshot(em, input.messageId, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
  },
  buildLog: async ({ input, snapshots }) => {
    const parsed = updateDraftCommandSchema.parse(input)
    return {
      actionLabel: parsed.isDraft === false ? 'Send draft message' : 'Update draft message',
      ...(parsed.isDraft === false && parsed.senderChannelId ? { replayable: false } : {}),
      resourceKind: 'messages.message',
      resourceId: parsed.messageId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      payload: {
        undo: {
          before: (snapshots.before as MessageAggregateSnapshot | undefined) ?? null,
          after: (snapshots.after as MessageAggregateSnapshot | undefined) ?? null,
        } satisfies UndoPayload<MessageAggregateSnapshot>,
      },
      snapshotBefore: snapshots.before ?? null,
      snapshotAfter: snapshots.after ?? null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<UndoPayload<MessageAggregateSnapshot>>(logEntry)
    const before = undo?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await restoreMessageAggregateSnapshot(em, before)
  },
}

/**
 * The channel-thread fallback for a non-participant acting on `original`
 * (#5535): the channels hub decides whether the caller may work the thread.
 * An internal thread resolves to `null` and denies, leaving the participant
 * rule in force. Only an explicitly public message qualifies — channel access
 * never opens another operator's internal note, matching the detail read.
 *
 * The same `messages.view` gate as the read routes applies, because the hub
 * grants every shared channel regardless of features: without it, a caller
 * holding only `messages.compose` could forward a conversation it may not read
 * to itself and read it as the recipient.
 */
async function canActOnChannelThreadMessage(
  ctx: CommandRuntimeContext,
  input: { tenantId: string; organizationId?: string | null; userId: string },
  original: Message,
): Promise<boolean> {
  if (original.visibility !== 'public') return false
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId ?? null, userId: input.userId }
  if (!(await canUseChannelThreadFallback(ctx, scope))) return false
  const channelThread = await resolveMessageChannelThreadAccess(
    ctx.container,
    { tenantId: input.tenantId, organizationId: input.organizationId ?? null },
    { messageThreadId: original.threadId ?? original.id },
    { userId: input.userId, features: resolveActorFeatures(ctx.auth) },
  )
  return channelThread?.canAccess === true
}

async function canKeepExternalCorrespondent(
  ctx: CommandRuntimeContext,
  input: { tenantId: string; organizationId?: string | null; userId: string },
  original: Message,
): Promise<boolean> {
  if (original.sourceEntityType === EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE) return false
  const channelThread = await resolveMessageChannelThreadAccess(
    ctx.container,
    { tenantId: input.tenantId, organizationId: input.organizationId ?? null },
    { messageThreadId: original.threadId ?? original.id },
    { userId: input.userId, features: resolveActorFeatures(ctx.auth) },
    { throwOnError: true },
  ).catch(() => undefined)
  return channelThread === null
}

const replyMessageCommand: CommandHandler<unknown, { id: string; externalEmail: string | null; recipientUserIds: string[] }> = {
  id: 'messages.messages.reply',
  async execute(rawInput, ctx) {
    const input = replyCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const original = await requireMessageById(em, input, input.messageId)
    const ownRecipient = await em.findOne(MessageRecipient, {
      messageId: original.id,
      recipientUserId: input.userId,
      deletedAt: null,
    })
    if (original.senderUserId !== input.userId && !ownRecipient) {
      // A message that arrived over a communication channel has no platform
      // participant to match: its sender is the channel system user and an
      // unassigned conversation produces no recipient rows, so the
      // sender-or-recipient test denies every operator — a tenant admin
      // included (#5535). For a thread the channels hub owns, that hub's own
      // access rule is the applicable one; an internal thread resolves to
      // `null` here and keeps the participant rule unchanged.
      if (!(await canActOnChannelThreadMessage(ctx, input, original))) throw new Error('Access denied')
    }

    const messageType = getMessageTypeOrDefault(original.type)
    if (messageType.allowReply === false) throw new Error('Reply is not allowed for this message type')

    const isReplyRecipient = (userId: string) => userId !== input.userId && userId !== SYSTEM_SENDER_USER_ID
    const recipientIds = new Set(
      (input.recipients ?? [])
        .map((recipient) => recipient.userId)
        .filter(isReplyRecipient),
    )

    if (recipientIds.size === 0) {
      const originalRecipients = await em.find(MessageRecipient, { messageId: original.id, deletedAt: null })
      if (input.replyAll) {
        if (isReplyRecipient(original.senderUserId)) recipientIds.add(original.senderUserId)
        for (const recipient of originalRecipients) {
          if (isReplyRecipient(recipient.recipientUserId)) recipientIds.add(recipient.recipientUserId)
        }
      } else if (original.senderUserId !== input.userId) {
        if (isReplyRecipient(original.senderUserId)) recipientIds.add(original.senderUserId)
      } else {
        for (const recipient of originalRecipients) {
          if (isReplyRecipient(recipient.recipientUserId)) {
            recipientIds.add(recipient.recipientUserId)
            break
          }
        }
      }

      if (recipientIds.size === 0 && original.senderUserId === input.userId) {
        recipientIds.add(input.userId)
      }
    }
    if (recipientIds.size === 0 && original.senderUserId !== SYSTEM_SENDER_USER_ID) {
      throw new Error('No recipients available for reply')
    }

    const channelSource = original.sourceEntityType === EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE
      && original.sourceEntityId
      ? { externalConversationId: original.sourceEntityId }
      : { messageThreadId: original.threadId ?? original.id }
    const channelThread = !input.sendViaEmail && original.visibility === 'public'
      ? await resolveMessageChannelThreadAccess(
        ctx.container,
        { tenantId: input.tenantId, organizationId: input.organizationId ?? null },
        channelSource,
        { userId: input.userId, features: resolveActorFeatures(ctx.auth) },
      )
      : null
    const sendsChannelEmail = channelThread?.channelType === 'email'
    if ((input.sendViaEmail && original.externalEmail) || sendsChannelEmail) {
      await assertExternalEmailBudget(
        ctx.container,
        { tenantId: input.tenantId, userId: input.userId },
        original.externalEmail ?? [],
      )
      if (hasOutboundPoliciesToEvaluate()) {
        const replyObjects = await em.find(MessageObject, { messageId: original.id })
        await assertOutboundPoliciesAllowed({
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          channel: channelThread?.channelType ?? 'email',
          recipients: original.externalEmail ? normalizeOutboundRecipients({ to: [original.externalEmail] }) : [],
          policyContext: {
            version: 1,
            channel: channelThread?.channelType ?? 'email',
            objects: replyObjects.map((obj) => ({
              entityModule: obj.entityModule,
              entityType: obj.entityType,
              entityId: obj.entityId,
            })),
          },
          container: ctx.container,
        })
      }
    }

    let messageId = ''
    let responseExternalEmail: string | null = null
    await em.transactional(async (trx) => {
      const message = trx.create(Message, {
        type: original.type,
        visibility: original.visibility ?? null,
        sourceEntityType: original.sourceEntityType,
        sourceEntityId: original.sourceEntityId,
        externalEmail: original.externalEmail,
        externalName: original.externalName,
        threadId: original.threadId ?? original.id,
        parentMessageId: original.id,
        senderUserId: input.userId,
        subject: buildReplySubject(original.subject),
        body: input.body,
        bodyFormat: input.bodyFormat,
        priority: original.priority,
        status: 'sent',
        isDraft: false,
        sentAt: new Date(),
        sendViaEmail: input.sendViaEmail,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
      await trx.persist(message).flush()
      for (const recipientUserId of recipientIds) {
        trx.persist(trx.create(MessageRecipient, {
          messageId: message.id,
          recipientUserId,
          recipientType: 'to',
          status: 'unread',
        }))
      }
      await trx.flush()
      if (input.attachmentIds?.length) {
        await linkAttachmentsToMessage(
          trx,
          message.id,
          input.attachmentIds,
          input.organizationId,
          input.tenantId,
          resolveAttachmentLinkAccess(ctx),
        )
      }
      if (input.attachmentRecordId) {
        await linkLibraryAttachmentsToMessage(
          trx,
          message.id,
          input.attachmentRecordId,
          input.organizationId,
          input.tenantId,
          resolveAttachmentLinkAccess(ctx),
        )
      }
      messageId = message.id
      responseExternalEmail = message.externalEmail ?? null
    })

    await emitMessageSentEvent(ctx.container, {
      messageId,
      senderUserId: input.userId,
      recipientUserIds: Array.from(recipientIds),
      sendViaEmail: input.sendViaEmail,
      externalEmail: responseExternalEmail,
      replyTo: original.id,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
    await emitMessageIndexUpsert(ctx.container, {
      messageId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })

    return {
      id: messageId,
      externalEmail: responseExternalEmail,
      recipientUserIds: Array.from(recipientIds),
    }
  },
  async captureAfter(_input, result, ctx) {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadMessageAggregateSnapshot(em, result.id)
  },
  buildLog: async ({ input, result, snapshots }) => {
    const parsed = replyCommandSchema.parse(input)
    return {
      actionLabel: 'Reply to message',
      resourceKind: 'messages.message',
      resourceId: result.id,
      parentResourceKind: 'messages.message',
      parentResourceId: parsed.messageId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      payload: {
        undo: {
          after: (snapshots.after as MessageAggregateSnapshot | undefined) ?? null,
        } satisfies UndoPayload<MessageAggregateSnapshot>,
      },
      snapshotAfter: snapshots.after ?? null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<UndoPayload<MessageAggregateSnapshot>>(logEntry)
    const after = undo?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await em.findOne(Message, { id: after.message.id })
    if (!message) return
    message.deletedAt = new Date()
    await em.flush()
    await emitMessageGloballyDeletedEvent(ctx.container, {
      messageId: after.message.id,
      actorUserId: after.message.senderUserId,
      recipientUserIds: after.recipients.map((recipient) => recipient.recipientUserId),
      tenantId: after.message.tenantId,
      organizationId: after.message.organizationId,
    })
  },
}

const forwardMessageCommand: CommandHandler<unknown, { id: string; externalEmail: string | null; recipientUserIds: string[] }> = {
  id: 'messages.messages.forward',
  async execute(rawInput, ctx) {
    const input = forwardCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const original = await requireMessageById(em, input, input.messageId)
    const isRecipient = await em.findOne(MessageRecipient, {
      messageId: input.messageId,
      recipientUserId: input.userId,
      deletedAt: null,
    })
    // Same fallback as the reply command (#6355): an operator who may answer an
    // inbound channel message may also forward it internally.
    const viaChannelThread = original.senderUserId !== input.userId && !isRecipient
    if (viaChannelThread && !(await canActOnChannelThreadMessage(ctx, input, original))) {
      throw new Error('Access denied')
    }

    const messageType = getMessageTypeOrDefault(original.type)
    if (messageType.allowForward === false) throw new Error('Forward is not allowed for this message type')

    const originalObjects = await em.find(MessageObject, { messageId: input.messageId })
    const forwardThreadSlice = await buildForwardThreadSlice(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
    }, original, { includePublicThreadMessages: viaChannelThread })
    const generatedPreview = await buildForwardPreviewFromThreadSlice(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
    }, original, forwardThreadSlice)
    const forwardedBody = typeof input.body === 'string'
      ? input.body
      : buildForwardBodyFromLegacyInput(generatedPreview.body, input.additionalBody)
    // A forward of a channel conversation is addressed to colleagues, never to
    // the correspondent. The channels bridge already refuses `forwardedFrom`, but
    // the messages email path would still mail `externalEmail` on
    // `sendViaEmail` — so the customer's address is not carried onto it.
    // It is also filed as internal: replies copy their parent's visibility and
    // carry no `forwardedFrom`, so a public forward made every reply under it
    // deliverable to the correspondent (#6431, #6428). The bridge routes on the
    // thread, not the source, and some public messages on a channel thread
    // carry no source type (an AI or parented compose), so the thread decides.
    const keepsExternalCorrespondent = await canKeepExternalCorrespondent(ctx, input, original)
    if (input.sendViaEmail && keepsExternalCorrespondent && original.externalEmail) {
      await assertExternalEmailBudget(
        ctx.container,
        { tenantId: input.tenantId, userId: input.userId },
        original.externalEmail,
      )
      if (hasOutboundPoliciesToEvaluate()) {
        await assertOutboundPoliciesAllowed({
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          channel: 'email',
          recipients: normalizeOutboundRecipients({ to: [original.externalEmail] }),
          policyContext: {
            version: 1,
            channel: 'email',
            objects: originalObjects.map((obj) => ({
              entityModule: obj.entityModule,
              entityType: obj.entityType,
              entityId: obj.entityId,
            })),
          },
          container: ctx.container,
        })
      }
    }
    let newMessageId = ''
    let responseExternalEmail: string | null = null
    const forwardDealScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    await em.transactional(async (trx) => {
      await lockCustomerReferences(trx, collectMessageCustomerReferences(originalObjects), forwardDealScope)
      const currentCustomerObjects = await trx.find(MessageObject, { messageId: input.messageId }, { refresh: true })
      const referenceKey = (objects: typeof originalObjects) => JSON.stringify(collectMessageCustomerReferences(objects).sort((left, right) => left.recordId.localeCompare(right.recordId)))
      if (referenceKey(currentCustomerObjects) !== referenceKey(originalObjects)) throw new CrudHttpError(409, { error: 'messages.errors.customerReferenceChanged' })
      const originalDealIds = collectMessageDealIds(originalObjects)
      let forwardedObjects = originalObjects
      if (originalDealIds.length > 0) {
        await lockMessageDealReferences(trx, originalDealIds, forwardDealScope)
        forwardedObjects = await trx.find(MessageObject, { messageId: input.messageId }, { refresh: true })
        await lockMessageDealReferences(trx, collectMessageDealIds(forwardedObjects), forwardDealScope)
      }
      const newMessage = trx.create(Message, {
        type: original.type,
        visibility: keepsExternalCorrespondent ? original.visibility ?? null : 'internal',
        sourceEntityType: original.sourceEntityType,
        sourceEntityId: original.sourceEntityId,
        externalEmail: keepsExternalCorrespondent ? original.externalEmail : null,
        externalName: keepsExternalCorrespondent ? original.externalName : null,
        threadId: original.threadId ?? original.id,
        parentMessageId: original.id,
        senderUserId: input.userId,
        subject: `Fwd: ${original.subject}`,
        body: forwardedBody,
        bodyFormat: original.bodyFormat,
        priority: original.priority,
        status: 'sent',
        isDraft: false,
        sentAt: new Date(),
        sendViaEmail: input.sendViaEmail,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
      await trx.persist(newMessage).flush()
      for (const recipient of input.recipients) {
        trx.persist(trx.create(MessageRecipient, {
          messageId: newMessage.id,
          recipientUserId: recipient.userId,
          recipientType: recipient.type,
          status: 'unread',
        }))
      }
      for (const obj of forwardedObjects) {
        trx.persist(trx.create(MessageObject, {
          messageId: newMessage.id,
          entityModule: obj.entityModule,
          entityType: obj.entityType,
          entityId: obj.entityId,
          actionRequired: obj.actionRequired,
          actionType: obj.actionType,
          actionLabel: obj.actionLabel,
          entitySnapshot: obj.entitySnapshot,
        }))
      }
      await trx.flush()
      if (input.includeAttachments !== false) {
        await copyAttachmentsForForwardMessages(
          trx,
          forwardThreadSlice.map((item) => item.id),
          newMessage.id,
          input.tenantId,
          resolveAttachmentLinkAccess(ctx),
        )
      }
      newMessageId = newMessage.id
      responseExternalEmail = newMessage.externalEmail ?? null
    })

    await emitMessageSentEvent(ctx.container, {
      messageId: newMessageId,
      senderUserId: input.userId,
      recipientUserIds: input.recipients.map((item) => item.userId),
      sendViaEmail: input.sendViaEmail,
      externalEmail: responseExternalEmail,
      forwardedFrom: original.id,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
    await emitMessageIndexUpsert(ctx.container, {
      messageId: newMessageId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })

    return {
      id: newMessageId,
      externalEmail: responseExternalEmail,
      recipientUserIds: input.recipients.map((item) => item.userId),
    }
  },
  async captureAfter(_input, result, ctx) {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadMessageAggregateSnapshot(em, result.id)
  },
  buildLog: async ({ input, result, snapshots }) => {
    const parsed = forwardCommandSchema.parse(input)
    return {
      actionLabel: 'Forward message',
      resourceKind: 'messages.message',
      resourceId: result.id,
      parentResourceKind: 'messages.message',
      parentResourceId: parsed.messageId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      payload: {
        undo: {
          after: (snapshots.after as MessageAggregateSnapshot | undefined) ?? null,
        } satisfies UndoPayload<MessageAggregateSnapshot>,
      },
      snapshotAfter: snapshots.after ?? null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<UndoPayload<MessageAggregateSnapshot>>(logEntry)
    const after = undo?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await em.findOne(Message, { id: after.message.id })
    if (!message) return
    message.deletedAt = new Date()
    await em.flush()
    await emitMessageGloballyDeletedEvent(ctx.container, {
      messageId: after.message.id,
      actorUserId: after.message.senderUserId,
      recipientUserIds: after.recipients.map((recipient) => recipient.recipientUserId),
      tenantId: after.message.tenantId,
      organizationId: after.message.organizationId,
    })
  },
}

const DELETE_RECIPIENT_CLAIM_ATTEMPTS = 3

async function claimRecipientDelete(
  em: EntityManager,
  messageId: string,
  userId: string,
): Promise<{ id: string; status: MessageRecipient['status'] } | null> {
  for (let attempt = 0; attempt < DELETE_RECIPIENT_CLAIM_ATTEMPTS; attempt += 1) {
    const recipient = await em.findOne(
      MessageRecipient,
      { messageId, recipientUserId: userId, deletedAt: null },
      { refresh: true },
    )
    if (!recipient) return null
    const claimed = { id: recipient.id, status: recipient.status }
    const claimedRows = await em.nativeUpdate(
      MessageRecipient,
      { id: claimed.id, deletedAt: null, status: claimed.status },
      { status: 'deleted', deletedAt: new Date() },
    )
    if (claimedRows > 0) return claimed
  }
  throw new Error('[internal] Message recipient changed concurrently during delete')
}

const deleteForActorCommand: CommandHandler<unknown, { ok: true; executed: MessageDeleteUndoState }> = {
  id: 'messages.messages.delete_for_actor',
  async execute(rawInput, ctx) {
    const input = deleteForActorCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await requireMessageById(em, input, input.messageId)
    let recipient = await claimRecipientDelete(em, input.messageId, input.userId)
    const channelScope = { tenantId: input.tenantId, organizationId: input.organizationId, userId: input.userId }
    const state = !recipient && message.senderUserId !== input.userId
      ? await ensureChannelInboxRecipient(ctx.container, em, channelScope, input.messageId, 'read')
      : null
    if (state) {
      const updated = await em.nativeUpdate(MessageChannelInboxState, {
        id: state.id, tenantId: input.tenantId, organizationId: input.organizationId,
        messageId: input.messageId, recipientUserId: input.userId, deletedAt: null, updatedAt: state.updatedAt,
      }, { status: 'deleted', deletedAt: new Date(), updatedAt: new Date() })
      if (!updated) throw new Error('[internal] Channel state changed concurrently during delete')
      recipient = { id: state.id, status: state.status }
    }
    if (recipient) {
      await emitMessageDeletedEvent(ctx.container, {
        messageId: input.messageId,
        actorUserId: input.userId,
        target: 'recipient',
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
      return {
        ok: true,
        executed: {
          messageId: message.id,
          messageDeletedAt: toIso(message.deletedAt),
          ...(state ? { channelScope } : {}),
          recipientId: recipient.id,
          recipientStatus: recipient.status,
          recipientDeletedAt: null,
        },
      }
    }
    if (message.senderUserId === input.userId) {
      const recipientRows = await em.find(MessageRecipient, { messageId: input.messageId })
      const messageDeletedAtBefore = toIso(message.deletedAt)
      message.deletedAt = new Date()
      await em.flush()
      const recipientUserIds = recipientRows
        .map((row) => row.recipientUserId)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
      await emitMessageGloballyDeletedEvent(ctx.container, {
        messageId: input.messageId,
        actorUserId: input.userId,
        recipientUserIds,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
      return {
        ok: true,
        executed: {
          messageId: message.id,
          messageDeletedAt: messageDeletedAtBefore,
          recipientId: null,
          recipientStatus: null,
          recipientDeletedAt: null,
        },
      }
    }
    throw new Error('Access denied')
  },
  async captureAfter(rawInput, result, ctx) {
    const input = deleteForActorCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await em.findOne(Message, { id: input.messageId, tenantId: input.tenantId })
    const channelScope = result.executed.channelScope
    const recipient = channelScope
      ? await findOneWithDecryption(em, MessageChannelInboxState, {
          id: result.executed.recipientId, messageId: input.messageId, recipientUserId: input.userId,
          tenantId: input.tenantId, organizationId: input.organizationId,
        }, undefined, channelScope)
      : await em.findOne(MessageRecipient, { messageId: input.messageId, recipientUserId: input.userId })
    return {
      ...(channelScope ? { channelScope } : {}),
      messageId: input.messageId,
      messageDeletedAt: toIso(message?.deletedAt),
      recipientId: recipient?.id ?? null,
      recipientStatus: recipient?.status ?? null,
      recipientDeletedAt: toIso(recipient?.deletedAt),
    } satisfies MessageDeleteUndoState
  },
  buildLog: async ({ input, result, snapshots }) => {
    const parsed = deleteForActorCommandSchema.parse(input)
    const before = result?.executed ?? null
    return {
      actionLabel: 'Delete message for actor',
      resourceKind: 'messages.message',
      resourceId: parsed.messageId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      payload: {
        undo: {
          before,
          after: (snapshots.after as MessageDeleteUndoState | undefined) ?? null,
        } satisfies UndoPayload<MessageDeleteUndoState>,
      },
      snapshotBefore: before,
      snapshotAfter: snapshots.after ?? null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<UndoPayload<MessageDeleteUndoState>>(logEntry)
    const before = undo?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    if (before.channelScope) {
      const state = await ensureChannelInboxRecipient(ctx.container, em, before.channelScope, before.messageId, 'undoDelete')
      if (!state || state.id !== before.recipientId || !state.deletedAt) throw new Error('[internal] Channel state unavailable')
      state.status = before.recipientStatus ?? 'unread'
      state.deletedAt = null
    } else if (before.recipientId) {
      const recipient = await em.findOne(MessageRecipient, { id: before.recipientId })
      if (recipient) {
        recipient.status = (before.recipientStatus ?? 'unread') as MessageRecipient['status']
        recipient.deletedAt = toDate(before.recipientDeletedAt)
      }
    } else {
      const tenantId = logEntry.tenantId ?? null
      const organizationId = logEntry.organizationId ?? null
      const message = await findOneWithDecryption(
        em,
        Message,
        { id: before.messageId, tenantId, organizationId },
        undefined,
        { tenantId, organizationId },
      )
      if (message) {
        message.deletedAt = toDate(before.messageDeletedAt)
      }
    }
    await em.flush()
  },
}

registerCommand(composeMessageCommand)
registerCommand(updateDraftCommand)
registerCommand(replyMessageCommand)
registerCommand(forwardMessageCommand)
registerCommand(deleteForActorCommand)
