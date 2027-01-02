import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import {
  registerCommand,
  type CommandHandler,
  type CommandReplayOperation,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import {
  buildOptimisticLockConflictBody,
  enforceCommandOptimisticLock,
  enforceCommandOptimisticLockWithGuards,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  isMessageComposerUploadRecordId,
  MAILBOX_ATTACHMENT_COUNT_LIMIT,
  type ComposeTransactionGuard,
  type MailboxComposeTransaction,
} from '@open-mercato/shared/modules/messages/compose-payload'
import { channelTypeRequiresExternalEmail } from '../lib/channel-sender-identity'
import { resolveComposeSourceChannelType } from '../lib/composeSourceChannelType'
import { ensureChannelInboxRecipient, isChannelInboxRecipientEligible } from '../lib/channelInboxRecipient'
import { User } from '../../auth/data/entities'
import {
  Message,
  MessageChannelInboxState,
  MessageExternalParticipant,
  MessageObject,
  MessageRecipient,
  type EmailDeliveryRoute,
  type MessageActionData,
} from '../data/entities'
import { emitMessagesEvent } from '../events'
import {
  composeMessageSchema,
  forwardMessageSchema,
  replyMessageSchema,
  resendFailedSchema,
  updateDraftSchema,
} from '../data/validators'
import { conflict, CrudHttpError, forbidden, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildBatchNotificationFromType } from '../../notifications/lib/notificationBuilder'
import { resolveNotificationService } from '../../notifications/lib/notificationService'
import { notificationTypes } from '../notifications'
import { claimDueScheduledMessages, type ClaimedScheduledMessage, type ScheduledReleaseScope } from '../lib/scheduledRelease'
import { MAX_SCHEDULED_RELEASE_ATTEMPTS, RELEASE_SCHEDULED_COMMAND_ID } from '../lib/scheduledSend'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { delegateComposeToSender, handOffMessageToSender } from '../lib/composeSenderDelegation'
import { SEND_AS_USER_SOURCE_ENTITY_TYPE } from '../lib/messageSourceEntityTypes'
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
import {
  canPostToChannelThread,
  canUseChannelThreadFallback,
  canUseMessageEmailFeature,
  resolveReplyParentMessage,
} from '../lib/routeHelpers'
import { getMessageTypeOrDefault } from '../lib/message-types-registry'
import { validateMessageObjectsForType } from '../lib/object-validation'
import { assertExternalEmailBudget, ExternalEmailBudgetError } from '../lib/externalEmailBudget'
import { isNonHumanSenderUser, isTechnicalSenderMessage } from '../lib/technicalSender'
import {
  assertOutboundPoliciesAllowed,
  hasOutboundPoliciesToEvaluate,
  normalizeOutboundRecipients,
} from '../lib/outboundPolicy'
import {
  MAILBOX_UNAVAILABLE_ERROR,
  planComposeExternalParticipants,
  resolveDraftRouting,
  settleExternalParticipants,
  type ComposeExternalParticipantsPlan,
  type PlannedExternalParticipant,
} from '../lib/externalParticipants'
import { buildForwardBodyFromLegacyInput, buildForwardPreviewFromThreadSlice, buildForwardThreadSlice } from '../lib/forwarding'
import { assertTenantRecipientUsers, filterTenantRecipientUserIds } from '../lib/recipientValidation'
import {
  asMessageRecord,
  assertOrganizationAccess,
  ensureMessageReplayScope,
  hasLiveMessagesEmailFeature,
  isMessageSenderOwnerForReplay,
  loadMessageAggregateSnapshot,
  messageReplayForbidden,
  normalizeMessageOwnerId,
  readNullableOrgField,
  readOptionalString,
  readRedoInputFromLogEntry,
  resolveConsistentId,
  resolveConsistentOrganizationId,
  resolveMessageRedoInput,
  resolveMessageReplayActorUserId,
  resolveMessageReplayEm,
  restoreMessageAggregateSnapshot,
  type MessageAggregateSnapshot,
  type MessageScopeInput,
} from './shared'

type MessageSentEventPayload = {
  messageId: string
  senderUserId: string
  recipientUserIds: string[]
  recipientUserId?: string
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

type RecipientAudienceEntry =
  | { userId: string; type?: string | null }
  | { recipientUserId: string; recipientType?: string | null }

/**
 * Omit BCC recipients from `clientBroadcast` payloads so browsers of `to`/`cc`
 * recipients never receive BCC user IDs over SSE. When every recipient is BCC,
 * scope the SSE audience strictly to the sender so an empty `recipientUserIds`
 * list does not fall back to an organization-wide broadcast.
 */
function resolveBroadcastRecipientAudience(
  recipients: readonly RecipientAudienceEntry[],
  senderUserId: string,
): { recipientUserIds: string[]; recipientUserId?: string } {
  const visibleIds: string[] = []
  let hasBccRecipients = false
  for (const recipient of recipients) {
    const userId = 'userId' in recipient ? recipient.userId : recipient.recipientUserId
    const type = 'userId' in recipient ? recipient.type : recipient.recipientType
    if (type === 'bcc') {
      hasBccRecipients = true
      continue
    }
    visibleIds.push(userId)
  }
  if (visibleIds.length === 0 && hasBccRecipients) {
    return { recipientUserIds: [], recipientUserId: senderUserId }
  }
  return { recipientUserIds: visibleIds }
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

async function emitDraftSentEvent(
  container: ContainerWithResolve,
  message: Message,
  recipients: readonly RecipientAudienceEntry[],
) {
  const sentAudience = resolveBroadcastRecipientAudience(recipients, message.senderUserId)
  await emitMessageSentEvent(container, {
    messageId: message.id,
    senderUserId: message.senderUserId,
    ...sentAudience,
    sendViaEmail: draftSendsViaEmail(message),
    externalEmail: message.externalEmail ?? null,
    tenantId: message.tenantId,
    organizationId: message.organizationId ?? null,
  })
}

/**
 * Recorded on the message before its external participants become pending, so
 * the retry tick and the email worker only send platform mail for `system`:
 * a mailbox send, a channel conversation or a message without email delivery
 * is never picked up by the platform sender.
 */
function resolveEmailDeliveryRoute(
  message: Pick<Message, 'externalEmail' | 'senderChannelId' | 'sourceEntityType'>,
  sendViaEmail: boolean,
): EmailDeliveryRoute | null {
  if (message.senderChannelId || message.sourceEntityType === SEND_AS_USER_SOURCE_ENTITY_TYPE) return 'send_as_user'
  if (message.sourceEntityType === EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE) return null
  return sendViaEmail && message.externalEmail ? 'system' : null
}

/** A message without email delivery keeps its addressees without status, so the retry tick never fails them. */
function participantsAwaitDelivery(
  message: Pick<Message, 'sourceEntityType'>,
  route: EmailDeliveryRoute | null,
): boolean {
  return route !== null || message.sourceEntityType === EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE
}

function draftSendsViaEmail(message: Pick<Message, 'visibility' | 'sendViaEmail'>): boolean {
  return message.visibility === 'public' ? true : message.sendViaEmail
}

async function markDraftParticipantsPending(
  em: EntityManager,
  scope: { messageId: string; tenantId: string; organizationId: string | null },
) {
  await em.nativeUpdate(MessageExternalParticipant, { ...scope, deliveryStatus: null }, { deliveryStatus: 'pending' })
}

async function emitMessageScheduledEvent(payload: {
  messageId: string
  senderUserId: string
  scheduledAt: Date
  tenantId: string
  organizationId: string | null
}) {
  // The audience is the author only: recipients must not learn about a message before it is released.
  await emitMessagesEvent(
    'messages.message.scheduled',
    { ...payload, scheduledAt: payload.scheduledAt.toISOString(), recipientUserIds: [payload.senderUserId] },
    {
      persistent: true,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    },
  )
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

function persistExternalParticipants(
  em: EntityManager,
  messageId: string,
  participants: PlannedExternalParticipant[],
  scope: { tenantId: string; organizationId?: string | null },
  awaitsDelivery = true,
): void {
  for (const participant of participants) {
    em.persist(em.create(MessageExternalParticipant, {
      messageId,
      role: participant.role,
      email: participant.email,
      emailHash: participant.emailHash,
      name: participant.name,
      deliveryStatus: awaitsDelivery ? participant.deliveryStatus : null,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
    }))
  }
}

type SenderMessageReplayKind = 'compose' | 'reply' | 'forward' | 'resend_failed'

function parseAggregateSnapshot(value: unknown): MessageAggregateSnapshot | null {
  const rec = asMessageRecord(value)
  if (!rec) return null
  const msg = asMessageRecord(rec.message)
  if (!msg) return null
  const id = readOptionalString(msg.id)
  const senderUserId = readOptionalString(msg.senderUserId)
  const tenantId = readOptionalString(msg.tenantId)
  if (!id || !senderUserId || !tenantId) return null
  return rec as unknown as MessageAggregateSnapshot
}

function parseDeleteUndoState(value: unknown): MessageDeleteUndoState | null {
  const rec = asMessageRecord(value)
  if (!rec) return null
  const messageId = readOptionalString(rec.messageId)
  if (!messageId) return null
  return rec as unknown as MessageDeleteUndoState
}

function hasScheduledAtValue(value: unknown): boolean {
  if (value instanceof Date) return !Number.isNaN(value.getTime())
  return typeof value === 'string' && value.trim().length > 0
}

async function evaluateSenderMessageReplayAccess(
  kind: SenderMessageReplayKind,
  params: {
    operation: CommandReplayOperation
    input?: unknown
    ctx: CommandRuntimeContext
    logEntry: CommandUndoLogEntry
    em?: unknown
  },
): Promise<boolean> {
  const { operation, input, ctx, logEntry, em: explicitEm } = params
  const actorUserId = resolveMessageReplayActorUserId(ctx)
  const normalizedActorUserId = normalizeMessageOwnerId(actorUserId)
  if (!actorUserId || !normalizedActorUserId) return false
  const logActorId = normalizeMessageOwnerId(logEntry.actorUserId)
  if (logActorId && logActorId !== normalizedActorUserId) return false
  const em = resolveMessageReplayEm(ctx, explicitEm)
  if (!em) return false

  const undoPayload = extractUndoPayload<UndoPayload<MessageAggregateSnapshot>>(logEntry)
  const after = parseAggregateSnapshot(undoPayload?.after ?? logEntry.snapshotAfter)
  const redoInput = resolveMessageRedoInput(operation, input, logEntry)
  if (operation === 'redo') {
    if (!redoInput) return false
    if (normalizeMessageOwnerId(readOptionalString(redoInput.userId)) !== normalizedActorUserId) return false
  }

  const createdMessageIdRes = resolveConsistentId([after?.message.id, logEntry.resourceId])
  if (!createdMessageIdRes.ok) return false
  const createdMessageId = createdMessageIdRes.value

  const initialTenantRes = resolveConsistentId([
    readOptionalString(redoInput?.tenantId),
    after?.message.tenantId,
    logEntry.tenantId,
  ])
  if (!initialTenantRes.ok || !initialTenantRes.value) return false

  const liveMessage = createdMessageId
    ? await em.findOne(Message, { id: createdMessageId, tenantId: initialTenantRes.value })
    : null

  const sourceMessage = kind === 'resend_failed' && operation === 'redo'
    ? (() => {
        const sourceId = readOptionalString(redoInput?.messageId)
        return sourceId
          ? em.findOne(Message, { id: sourceId, tenantId: initialTenantRes.value })
          : Promise.resolve(null)
      })()
    : Promise.resolve(null)
  const resolvedSourceMessage = await sourceMessage

  if (operation === 'undo' && !liveMessage && !after) return false

  const tenantRes = resolveConsistentId([
    initialTenantRes.value,
    liveMessage?.tenantId,
    resolvedSourceMessage?.tenantId,
  ])
  const orgRes = resolveConsistentOrganizationId([
    readNullableOrgField(redoInput),
    after ? after.message.organizationId : undefined,
    logEntry.organizationId,
    liveMessage ? (liveMessage.organizationId ?? null) : undefined,
    resolvedSourceMessage ? (resolvedSourceMessage.organizationId ?? null) : undefined,
  ])
  if (!tenantRes.ok || !tenantRes.value || !orgRes.ok) return false
  const scope = { tenantId: tenantRes.value, organizationId: orgRes.value }
  if (!ensureMessageReplayScope(ctx, scope.tenantId, scope.organizationId)) return false

  if (after) {
    if (!(await isMessageSenderOwnerForReplay(ctx, em, scope, after.message, actorUserId))) {
      return false
    }
  }
  if (liveMessage) {
    if (!(await isMessageSenderOwnerForReplay(ctx, em, scope, liveMessage, actorUserId))) {
      return false
    }
  }
  if (resolvedSourceMessage) {
    if (!(await isMessageSenderOwnerForReplay(ctx, em, scope, resolvedSourceMessage, actorUserId))) {
      return false
    }
  }

  if (kind === 'compose') {
    const requiresEmail =
      liveMessage?.sendViaEmail === true
      || liveMessage?.visibility === 'public'
      || after?.message.sendViaEmail === true
      || after?.message.visibility === 'public'
      || redoInput?.sendViaEmail === true
      || redoInput?.visibility === 'public'
    if (requiresEmail && !(await hasLiveMessagesEmailFeature(ctx, em, actorUserId, scope))) {
      return false
    }
    if (operation === 'redo') {
      const parentMessageId = readOptionalString(redoInput?.parentMessageId)
      if (parentMessageId) {
        const messageScope = {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          userId: actorUserId,
        }
        const resolution = await resolveReplyParentMessage(ctx, messageScope, parentMessageId)
        if (resolution.status !== 'readable') {
          return false
        }
        const isPublicNonDraft =
          (redoInput?.visibility === 'public' || after?.message.visibility === 'public')
          && redoInput?.isDraft !== true
        if (isPublicNonDraft) {
          const parentThreadId = resolution.message.threadId ?? resolution.message.id
          if (!(await canPostToChannelThread(ctx, messageScope, parentThreadId))) {
            return false
          }
        }
      }
    }
  } else if (kind === 'reply' || kind === 'forward') {
    // Internal replies/forwards in public threads copy `original.visibility` and do NOT require `messages.email`.
    const requiresEmail =
      liveMessage?.sendViaEmail === true
      || after?.message.sendViaEmail === true
      || redoInput?.sendViaEmail === true
    if (requiresEmail && !(await hasLiveMessagesEmailFeature(ctx, em, actorUserId, scope))) {
      return false
    }
  }

  return true
}

function makeSenderMessageReplayHooks(kind: SenderMessageReplayKind): {
  authorizeReplay: NonNullable<CommandHandler['authorizeReplay']>
} {
  return {
    authorizeReplay: async ({ operation, input, ctx, logEntry }) => {
      if (ctx.systemActor === true && !ctx.auth) return
      const allowed = await evaluateSenderMessageReplayAccess(kind, {
        operation,
        input,
        ctx,
        logEntry,
      })
      if (!allowed) throw await messageReplayForbidden()
    },
  }
}

async function evaluateUpdateDraftReplayAccess(params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<boolean> {
  const { operation, input, ctx, logEntry, em: explicitEm } = params
  const actorUserId = resolveMessageReplayActorUserId(ctx)
  const normalizedActorUserId = normalizeMessageOwnerId(actorUserId)
  if (!actorUserId || !normalizedActorUserId) return false
  const logActorId = normalizeMessageOwnerId(logEntry.actorUserId)
  if (logActorId && logActorId !== normalizedActorUserId) return false
  const em = resolveMessageReplayEm(ctx, explicitEm)
  if (!em) return false

  const undoPayload = extractUndoPayload<UndoPayload<MessageAggregateSnapshot>>(logEntry)
  const before = parseAggregateSnapshot(undoPayload?.before ?? logEntry.snapshotBefore)
  const after = parseAggregateSnapshot(undoPayload?.after ?? logEntry.snapshotAfter)
  const redoInput = resolveMessageRedoInput(operation, input, logEntry)
  const storedPayload = redoInput ?? readRedoInputFromLogEntry(logEntry)

  if (operation === 'redo') {
    if (!redoInput) return false
    if (normalizeMessageOwnerId(readOptionalString(redoInput.userId)) !== normalizedActorUserId) return false
  }

  const messageIdRes = resolveConsistentId([
    readOptionalString(redoInput?.messageId),
    before?.message.id,
    after?.message.id,
    logEntry.resourceId,
  ])
  if (!messageIdRes.ok || !messageIdRes.value) return false

  const initialTenantRes = resolveConsistentId([
    readOptionalString(redoInput?.tenantId),
    before?.message.tenantId,
    after?.message.tenantId,
    logEntry.tenantId,
  ])
  if (!initialTenantRes.ok || !initialTenantRes.value) return false

  const liveMessage = await em.findOne(Message, {
    id: messageIdRes.value,
    tenantId: initialTenantRes.value,
  })
  if (!liveMessage && !before && !after) return false
  if (liveMessage?.deletedAt != null) return false

  const tenantRes = resolveConsistentId([
    initialTenantRes.value,
    liveMessage?.tenantId,
  ])
  const orgRes = resolveConsistentOrganizationId([
    readNullableOrgField(redoInput),
    before ? before.message.organizationId : undefined,
    after ? after.message.organizationId : undefined,
    logEntry.organizationId,
    liveMessage ? (liveMessage.organizationId ?? null) : undefined,
  ])
  if (!tenantRes.ok || !tenantRes.value || !orgRes.ok) return false
  const scope = { tenantId: tenantRes.value, organizationId: orgRes.value }
  if (!ensureMessageReplayScope(ctx, scope.tenantId, scope.organizationId)) return false

  const statesToVerify = [liveMessage, before?.message, after?.message].filter(
    (item): item is NonNullable<typeof item> => Boolean(item),
  )
  if (statesToVerify.length === 0) return false
  for (const state of statesToVerify) {
    if (!(await isMessageSenderOwnerForReplay(ctx, em, scope, state, actorUserId))) {
      return false
    }
  }

  if (before && !before.message.isDraft) return false
  if (operation === 'redo' && liveMessage && !liveMessage.isDraft) return false
  if (operation === 'undo' && !before && liveMessage && !liveMessage.isDraft) return false

  // Conditional messages.email parity with PATCH /api/messages/[id] and updateDraftCommand.execute:
  // required ONLY when sending or scheduling the draft AND (visibility === 'public' || sendViaEmail || senderChannelId).
  // Unsent/unscheduled draft edits do NOT require messages.email even when senderChannelId is stored on the draft.
  const messageScope = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: actorUserId,
  }
  if (operation === 'undo') {
    const beforeScheduled = Boolean(
      before && (before.message.status === 'scheduled' || hasScheduledAtValue(before.message.scheduledAt)),
    )
    const beforeHasEmailDelivery = Boolean(
      before && (
        before.message.visibility === 'public'
        || before.message.sendViaEmail === true
        || Boolean(before.draftDelivery?.senderChannelId)
      ),
    )
    const beforeNeedsChannelPost = Boolean(
      before && (
        before.message.visibility === 'public'
        || Boolean(before.draftDelivery?.senderChannelId)
      ),
    )
    if (beforeScheduled && beforeHasEmailDelivery) {
      if (!(await hasLiveMessagesEmailFeature(ctx, em, actorUserId, scope))) {
        return false
      }
      if (beforeNeedsChannelPost) {
        const beforeThreadId = before!.message.threadId ?? before!.message.id
        if (!(await canPostToChannelThread(ctx, messageScope, beforeThreadId))) {
          return false
        }
      }
    }

    const switchingToInternal = before?.message.visibility === 'public' && storedPayload?.visibility === 'internal'
    const payloadSenderChannelId = storedPayload && 'senderChannelId' in storedPayload
      ? (storedPayload.senderChannelId === null ? null : readOptionalString(storedPayload.senderChannelId))
      : undefined
    const effectiveAfterSenderChannelId = switchingToInternal
      ? null
      : (payloadSenderChannelId !== undefined
          ? payloadSenderChannelId
          : (after?.draftDelivery?.senderChannelId ?? before?.draftDelivery?.senderChannelId ?? liveMessage?.senderChannelId ?? null))

    const afterSentOrScheduled = Boolean(
      storedPayload?.isDraft === false
      || (after && (
        after.message.isDraft === false
        || after.message.status === 'scheduled'
        || hasScheduledAtValue(after.message.scheduledAt)
      )),
    )
    const afterHasEmailDelivery = Boolean(
      after?.message.visibility === 'public'
      || after?.message.sendViaEmail === true
      || storedPayload?.visibility === 'public'
      || storedPayload?.sendViaEmail === true
      || Boolean(effectiveAfterSenderChannelId),
    )
    if (afterSentOrScheduled && afterHasEmailDelivery) {
      if (!(await hasLiveMessagesEmailFeature(ctx, em, actorUserId, scope))) {
        return false
      }
    }

    // Legacy snapshot-less undo fallback
    if (!before && !after) {
      const fallbackActive = storedPayload?.isDraft === false
        || hasScheduledAtValue(storedPayload?.scheduledAt)
        || liveMessage?.status === 'scheduled'
      if (fallbackActive) {
        const switchingToInternal = liveMessage?.visibility === 'public' && storedPayload?.visibility === 'internal'
        const effectiveVisibility = readOptionalString(storedPayload?.visibility) ?? liveMessage?.visibility ?? null
        const effectiveSendViaEmail = typeof storedPayload?.sendViaEmail === 'boolean'
          ? storedPayload.sendViaEmail
          : (liveMessage?.sendViaEmail ?? false)
        const payloadSenderChannelId = storedPayload && 'senderChannelId' in storedPayload
          ? (storedPayload.senderChannelId === null ? null : readOptionalString(storedPayload.senderChannelId))
          : undefined
        const effectiveSenderChannelId = switchingToInternal
          ? null
          : (payloadSenderChannelId !== undefined ? payloadSenderChannelId : (liveMessage?.senderChannelId ?? null))
        if (
          (effectiveVisibility === 'public' || effectiveSendViaEmail === true || Boolean(effectiveSenderChannelId))
          && !(await hasLiveMessagesEmailFeature(ctx, em, actorUserId, scope))
        ) {
          return false
        }
      }
    }
  } else {
    const isSending = storedPayload?.isDraft === false
      || (storedPayload === null && after?.message.isDraft === false)
    const isScheduling = hasScheduledAtValue(storedPayload?.scheduledAt)
      || (storedPayload?.scheduledAt !== null && (
        liveMessage?.status === 'scheduled'
        || (storedPayload === null && (after?.message.status === 'scheduled' || hasScheduledAtValue(after?.message.scheduledAt)))
      ))

    if (isSending || isScheduling) {
      const priorVisibility = liveMessage?.visibility ?? before?.message.visibility ?? null
      const switchingToInternal = priorVisibility === 'public' && storedPayload?.visibility === 'internal'
      const payloadVisibility = readOptionalString(storedPayload?.visibility)
      const effectiveVisibility = payloadVisibility
        ?? (liveMessage?.visibility ?? after?.message.visibility ?? before?.message.visibility ?? null)
      const payloadSendViaEmail = typeof storedPayload?.sendViaEmail === 'boolean'
        ? storedPayload.sendViaEmail
        : undefined
      const effectiveSendViaEmail = payloadSendViaEmail
        ?? (liveMessage?.sendViaEmail ?? after?.message.sendViaEmail ?? before?.message.sendViaEmail ?? false)
      const payloadSenderChannelId = storedPayload && 'senderChannelId' in storedPayload
        ? (storedPayload.senderChannelId === null ? null : readOptionalString(storedPayload.senderChannelId))
        : undefined
      const effectiveSenderChannelId = switchingToInternal
        ? null
        : (payloadSenderChannelId !== undefined
            ? payloadSenderChannelId
            : (liveMessage?.senderChannelId ?? after?.draftDelivery?.senderChannelId ?? before?.draftDelivery?.senderChannelId ?? null))

      const hasEmailDelivery =
        effectiveVisibility === 'public'
        || effectiveSendViaEmail === true
        || Boolean(effectiveSenderChannelId)

      if (hasEmailDelivery && !(await hasLiveMessagesEmailFeature(ctx, em, actorUserId, scope))) {
        return false
      }
      if (effectiveVisibility === 'public' || Boolean(effectiveSenderChannelId)) {
        const targetThreadId = liveMessage?.threadId ?? liveMessage?.id ?? after?.message.threadId ?? after?.message.id ?? before?.message.threadId ?? before?.message.id ?? null
        if (targetThreadId && !(await canPostToChannelThread(ctx, messageScope, targetThreadId))) {
          return false
        }
      }
    }
  }

  return true
}

async function evaluateDeleteForActorReplayAccess(params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<boolean> {
  const { operation, input, ctx, logEntry, em: explicitEm } = params
  const actorUserId = resolveMessageReplayActorUserId(ctx)
  const normalizedActorUserId = normalizeMessageOwnerId(actorUserId)
  if (!actorUserId || !normalizedActorUserId) return false
  const logActorId = normalizeMessageOwnerId(logEntry.actorUserId)
  if (logActorId && logActorId !== normalizedActorUserId) return false
  const em = resolveMessageReplayEm(ctx, explicitEm)
  if (!em) return false

  const undoPayload = extractUndoPayload<UndoPayload<MessageDeleteUndoState>>(logEntry)
  const before = parseDeleteUndoState(undoPayload?.before ?? logEntry.snapshotBefore)
  const after = parseDeleteUndoState(undoPayload?.after ?? logEntry.snapshotAfter)
  const redoInput = resolveMessageRedoInput(operation, input, logEntry)
  if (operation === 'redo') {
    if (!redoInput) return false
    if (normalizeMessageOwnerId(readOptionalString(redoInput.userId)) !== normalizedActorUserId) return false
  }
  if (operation === 'undo' && !before) return false

  const messageIdRes = resolveConsistentId([
    readOptionalString(redoInput?.messageId),
    before?.messageId,
    after?.messageId,
    logEntry.resourceId,
  ])
  if (!messageIdRes.ok || !messageIdRes.value) return false
  const messageId = messageIdRes.value

  const initialTenantRes = resolveConsistentId([
    readOptionalString(redoInput?.tenantId),
    before?.channelScope?.tenantId,
    after?.channelScope?.tenantId,
    logEntry.tenantId,
  ])
  if (!initialTenantRes.ok || !initialTenantRes.value) return false

  const liveMessage = await em.findOne(Message, {
    id: messageId,
    tenantId: initialTenantRes.value,
  })
  if (!liveMessage) return false

  const tenantRes = resolveConsistentId([initialTenantRes.value, liveMessage.tenantId])
  const orgRes = resolveConsistentOrganizationId([
    readNullableOrgField(redoInput),
    before?.channelScope ? before.channelScope.organizationId : undefined,
    after?.channelScope ? after.channelScope.organizationId : undefined,
    logEntry.organizationId,
    liveMessage.organizationId ?? null,
  ])
  if (!tenantRes.ok || !tenantRes.value || !orgRes.ok) return false
  const scope = { tenantId: tenantRes.value, organizationId: orgRes.value }
  if (!ensureMessageReplayScope(ctx, scope.tenantId, scope.organizationId)) return false

  if (before?.channelScope) {
    if (liveMessage.isDraft) return false
    if (normalizeMessageOwnerId(before.channelScope.userId) !== normalizedActorUserId) return false
    if (!before.recipientId) return false
    const state = await em.findOne(MessageChannelInboxState, {
      id: before.recipientId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      messageId,
    })
    if (!state || normalizeMessageOwnerId(state.recipientUserId) !== normalizedActorUserId) return false
    const eligible = await isChannelInboxRecipientEligible(
      ctx.container,
      em,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: actorUserId,
      },
      messageId,
    )
    if (!eligible) return false
    return true
  }

  if (before?.recipientId) {
    if (liveMessage.isDraft) return false
    const recipient = await em.findOne(MessageRecipient, {
      id: before.recipientId,
      messageId,
    })
    if (!recipient || normalizeMessageOwnerId(recipient.recipientUserId) !== normalizedActorUserId) return false
    return true
  }

  if (before) {
    return isMessageSenderOwnerForReplay(ctx, em, scope, liveMessage, actorUserId)
  }

  // Redo with no `before` snapshot: verify actor is genuine sender or live recipient
  if (await isMessageSenderOwnerForReplay(ctx, em, scope, liveMessage, actorUserId)) {
    return true
  }
  if (!liveMessage.isDraft) {
    const recipient = await em.findOne(MessageRecipient, {
      messageId,
      recipientUserId: actorUserId,
      deletedAt: null,
    })
    if (recipient) return true
  }
  return false
}

const composeReplayHooks = makeSenderMessageReplayHooks('compose')
const replyReplayHooks = makeSenderMessageReplayHooks('reply')
const forwardReplayHooks = makeSenderMessageReplayHooks('forward')
const resendFailedReplayHooks = makeSenderMessageReplayHooks('resend_failed')

const authorizeUpdateDraftReplay: NonNullable<CommandHandler['authorizeReplay']> = async ({
  operation,
  input,
  ctx,
  logEntry,
}) => {
  if (ctx.systemActor === true && !ctx.auth) return
  const allowed = await evaluateUpdateDraftReplayAccess({ operation, input, ctx, logEntry })
  if (!allowed) throw await messageReplayForbidden()
}


const authorizeDeleteForActorReplay: NonNullable<CommandHandler['authorizeReplay']> = async ({
  operation,
  input,
  ctx,
  logEntry,
}) => {
  if (ctx.systemActor === true && !ctx.auth) return
  const allowed = await evaluateDeleteForActorReplayAccess({ operation, input, ctx, logEntry })
  if (!allowed) throw await messageReplayForbidden()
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
  replayAuthorization: {
    features: ['messages.compose'],
  },
  authorizeReplay: composeReplayHooks.authorizeReplay,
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

    const scheduledAt = input.scheduledAt ?? null
    if (scheduledAt) assertSchedulingScope(input.organizationId)

    if (input.recipients.length > 0) {
      await assertTenantRecipientUsers(
        em,
        input.tenantId,
        input.recipients.map((recipient) => recipient.userId),
        {
          allowDeleted: input.inboundFromChannel === true,
          allowInactive: input.inboundFromChannel === true,
        },
      )
    }

    // A scheduled message stays a draft until the release worker sends it, so every draft-hiding read path hides it too.
    const storesAsDraft = input.isDraft || scheduledAt !== null
    const externalAddressing = planComposeExternalParticipants({ ...input, isDraft: storesAsDraft })

    // Every external addressee (all "to", cc and bcc participants) counts against the budget. A scheduled message is charged at release instead.
    if (!input.isDraft && scheduledAt === null && (input.sendViaEmail || input.externalEmailRecipients?.length) && externalAddressing.externalEmail) {
      const participantEmails = externalAddressing.participants.map((participant) => participant.email)
      await assertExternalEmailBudget(
        ctx.container,
        { tenantId: input.tenantId, userId: input.userId },
        input.externalEmailRecipients
          ? [externalAddressing.externalEmail, ...input.externalEmailRecipients]
          : participantEmails.length > 1 ? participantEmails : externalAddressing.externalEmail,
      )
      if (
        !input.inboundFromChannel &&
        input.sourceEntityType !== SEND_AS_USER_SOURCE_ENTITY_TYPE &&
        hasOutboundPoliciesToEvaluate()
      ) {
        const externalRecipients = input.externalEmailRecipients?.length
          ? input.externalEmailRecipients
          : participantEmails.length > 0
            ? participantEmails
            : [externalAddressing.externalEmail]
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
        externalEmail: externalAddressing.externalEmail,
        externalName: input.externalName,
        emailSendSeparately: input.sendSeparately ?? false,
        threadId: threadId ?? undefined,
        parentMessageId: input.parentMessageId,
        senderUserId: input.userId,
        subject: input.subject,
        body: input.body,
        bodyFormat: input.bodyFormat,
        priority: input.priority,
        status: scheduledAt ? 'scheduled' : input.isDraft ? 'draft' : 'sent',
        isDraft: storesAsDraft,
        // #6095: channel ingest passes the provider's timestamp so an imported
        // mailbox sorts by when the mail was received, not when it was imported.
        sentAt: storesAsDraft ? null : sentAt,
        scheduledAt,
        // Only a stored message keeps its mailbox; an immediate mailbox send is delegated before reaching this command.
        senderChannelId: storesAsDraft ? input.senderChannelId ?? null : null,
        senderDeliveryOptions: storesAsDraft ? input.senderDeliveryOptions ?? null : null,
        actionData: input.actionData as MessageActionData | undefined,
        sendViaEmail,
        idempotencyKey: input.idempotencyKey ?? null,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
      if (!storesAsDraft) message.emailDeliveryRoute = resolveEmailDeliveryRoute(message, sendViaEmail)

      await trx.persist(message).flush()
      if (!threadId && !storesAsDraft && !message.threadId) {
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

      persistExternalParticipants(
        trx,
        message.id,
        externalAddressing.participants,
        input,
        storesAsDraft || participantsAwaitDelivery(message, message.emailDeliveryRoute ?? null),
      )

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

    if (scheduledAt) {
      await emitMessageScheduledEvent({
        messageId,
        senderUserId: input.userId,
        scheduledAt,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    } else if (!input.isDraft) {
      const sentAudience = resolveBroadcastRecipientAudience(input.recipients, input.userId)
      await emitMessageSentEvent(ctx.container, {
        messageId,
        senderUserId: input.userId,
        ...sentAudience,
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
      isDraft: storesAsDraft,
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
      actionLabel: parsed.scheduledAt ? 'Schedule message' : parsed.isDraft ? 'Create draft message' : 'Compose message',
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
    const message = await em.findOne(Message, {
      id: after.message.id,
      tenantId: after.message.tenantId,
      organizationId: after.message.organizationId,
    })
    if (!message) return
    message.deletedAt = new Date()
    await em.flush()
    if (!after.message.isDraft) {
      await emitMessageGloballyDeletedEvent(ctx.container, {
        messageId: after.message.id,
        actorUserId: after.message.senderUserId,
        recipientUserIds: after.recipients
          .filter((recipient) => recipient.recipientType !== 'bcc')
          .map((recipient) => recipient.recipientUserId),
        tenantId: after.message.tenantId,
        organizationId: after.message.organizationId,
      })
    }
  },
}

/**
 * The draft is already flipped to `sent`; hand it to the author's mailbox before
 * `messages.message.sent` goes out. A refusal puts the draft back as it was.
 */
async function sendDraftThroughMailbox(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  message: Message,
  senderChannelId: string,
  previous: { status: Message['status']; scheduledAt: Date | null },
): Promise<void> {
  const scope = { tenantId: message.tenantId, organizationId: message.organizationId ?? null }
  const restoreDraft = () => em.fork().transactional(async (trx) => {
    await trx.nativeUpdate(
      MessageExternalParticipant,
      { messageId: message.id, ...scope, deliveryStatus: 'pending' },
      { deliveryStatus: null },
    )
    await trx.nativeUpdate(
      Message,
      { id: message.id, ...scope },
      { status: previous.status, isDraft: true, sentAt: null, scheduledAt: previous.scheduledAt, emailDeliveryRoute: null },
    )
  })
  let result: Awaited<ReturnType<typeof handOffMessageToSender>>
  try {
    result = await handOffMessageToSender(
      ctx.container,
      { userId: message.senderUserId, ...scope, auth: ctx.auth ?? null },
      { senderChannelId, messageId: message.id },
    )
  } catch (error) {
    await restoreDraft()
    throw error
  }
  if (result.ok || result.code === 'already_linked') return
  await restoreDraft()
  throw new CrudHttpError(result.status, { error: result.error, fieldErrors: result.fieldErrors })
}

const DRAFT_NOT_EDITABLE_ERROR = 'Only draft messages can be edited'
const SCHEDULING_UNAVAILABLE_ERROR = 'messages.errors.schedulingUnavailable'

/** The release tick runs per organization, so an organization-less message could never be released. */
function assertSchedulingScope(organizationId: string | null | undefined): void {
  if (organizationId) return
  throw new CrudHttpError(422, { error: SCHEDULING_UNAVAILABLE_ERROR, fieldErrors: { scheduledAt: SCHEDULING_UNAVAILABLE_ERROR } })
}

function isEditableDraft(message: Pick<Message, 'isDraft' | 'status'>): boolean {
  return message.isDraft && (message.status === 'draft' || message.status === 'scheduled')
}

function draftDelivery(
  input: UpdateDraftCommandInput,
  message: Message,
  addressing: ComposeExternalParticipantsPlan | null,
) {
  return {
    visibility: input.visibility ?? message.visibility,
    threadId: message.threadId ?? message.id,
    sendViaEmail: input.sendViaEmail ?? message.sendViaEmail,
    externalEmail: addressing ? addressing.externalEmail : message.externalEmail,
  }
}

async function requiresExternalAddress(
  container: CommandRuntimeContext['container'],
  scope: { tenantId: string; organizationId: string | null },
  message: Message,
  input?: UpdateDraftCommandInput,
): Promise<boolean> {
  const channelType = await resolveComposeSourceChannelType(container, scope, {
    sourceEntityType: input?.sourceEntityType ?? message.sourceEntityType ?? undefined,
    sourceEntityId: input?.sourceEntityId ?? message.sourceEntityId ?? undefined,
    parentMessageId: message.parentMessageId ?? undefined,
  })
  return channelTypeRequiresExternalEmail(channelType)
}

function assertDraftOwner(message: Message, userId: string): void {
  if (message.senderUserId !== userId) throw new Error('Access denied')
  if (!isEditableDraft(message)) throw new Error(DRAFT_NOT_EDITABLE_ERROR)
}

const updateDraftCommand: CommandHandler<unknown, { ok: true; id: string }> = {
  id: 'messages.messages.update_draft',
  replayAuthorization: {
    features: ['messages.compose'],
  },
  authorizeReplay: authorizeUpdateDraftReplay,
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
    if (await isTechnicalSenderMessage(ctx.container, em, scope, message)) {
      throw new Error('Access denied')
    }
    const checkedVersion = message.updatedAt
    const checkedVersionTime = checkedVersion.getTime()
    const isSending = input.isDraft === false
    const isScheduling = input.scheduledAt instanceof Date
    if (isScheduling) assertSchedulingScope(message.organizationId)
    const isUnscheduling = input.scheduledAt === null && message.status === 'scheduled'
    const { switchingToInternal, senderChannelId, externalEmail, externalEmails } = resolveDraftRouting(message, input)
    const statusBeforeSend = { status: message.status, scheduledAt: message.scheduledAt ?? null }
    const draftAddressing = externalEmails !== undefined || externalEmail !== undefined
      ? planComposeExternalParticipants({ externalEmail, externalEmails, isDraft: true })
      : null
    const staysScheduled = message.status === 'scheduled' && input.scheduledAt === undefined
    const delivery = isSending || isScheduling || staysScheduled ? draftDelivery(input, message, draftAddressing) : undefined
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

    if (delivery && input.actionData === undefined) {
      const storedActions = resolveMessageActionData(message)?.actions ?? []
      if (storedActions.some((action) => action.commandId != null)) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('messages.errors.actionCommandNotAllowed', 'Action command is not allowed'),
        })
      }
      if (
        isSending &&
        storedActions.some((action) =>
          action.href != null && sanitizeMessageActionHref(action.href) == null,
        )
      ) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('messages.errors.actionLinkUnavailable', 'This action link is unavailable.'),
        })
      }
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

    if (input.recipients?.length) {
      await assertTenantRecipientUsers(
        em,
        input.tenantId,
        input.recipients.map((recipient) => recipient.userId),
      )
    }

    const recipientScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const recipientFilter = { messageId: message.id, deletedAt: null }
    if (delivery) {
      const existingRecipients = !input.recipients
        ? await findWithDecryption(em, MessageRecipient, recipientFilter, undefined, recipientScope)
        : undefined
      const recipientCount = input.recipients
        ? input.recipients.length
        : delivery.visibility === 'public'
          ? 0
          : (existingRecipients?.length ?? 0)
      if (delivery.visibility !== 'public' && recipientCount === 0) {
        throw new Error('at least one recipient is required')
      }
      if (existingRecipients?.length) {
        await assertTenantRecipientUsers(
          em,
          input.tenantId,
          existingRecipients.map((recipient) => recipient.recipientUserId),
        )
      }
      const postingToExistingThread = isSending && Boolean(message.threadId)
      if (
        delivery.visibility === 'public' && !delivery.externalEmail && !postingToExistingThread
        && await requiresExternalAddress(ctx.container, recipientScope, message, input)
      ) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(422, { error: translate('messages.errors.noExternalEmail', 'Please enter a valid external email.') })
      }
      if (!(input.subject ?? message.subject)?.trim()) throw new Error('subject is required')
      if (!(input.body ?? message.body)?.trim()) throw new Error('body is required')
      if (isSending && !isScheduling && (delivery.visibility === 'public' || delivery.sendViaEmail) && delivery.externalEmail) {
        const stored = await findWithDecryption(
          em,
          MessageExternalParticipant,
          { messageId: message.id, tenantId: input.tenantId, organizationId: input.organizationId },
          undefined,
          recipientScope,
        )
        const participants = draftAddressing
          ? [...draftAddressing.participants, ...stored.filter((participant) => participant.role !== 'to')]
          : stored
        const participantEmails = participants.map((participant) => participant.email).filter(Boolean)
        const targetEmails = participantEmails.length > 0 ? participantEmails : [delivery.externalEmail]
        if (!senderChannelId) {
          await assertExternalEmailBudget(
            ctx.container,
            { tenantId: scope.tenantId, userId: scope.userId },
            targetEmails.length > 1 ? targetEmails : delivery.externalEmail,
          )
          if (hasOutboundPoliciesToEvaluate()) {
            const draftObjects = await em.find(MessageObject, { messageId: message.id })
            await assertOutboundPoliciesAllowed({
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              messageId: message.id,
              channel: 'email',
              recipients: normalizeOutboundRecipients({ to: targetEmails }),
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
    }

    let preloadedRecipients: MessageRecipient[] | undefined
    let deletedAttachments: DeletedMessageAttachmentRows | null = null
    // Phase 1 mutates the managed `message` scalars; the per-phase flush issues
    // those changes before phase 2's interleaved reads run (e.g.
    // `linkAttachmentsToMessage` issues an `em.find`). Under MikroORM v7 a read
    // between a scalar mutation and the terminal flush on the same EntityManager
    // silently drops the pending changeset, so keeping the scalar edits in their
    // own phase guarantees subject/body/etc. are persisted (SPEC-018 Problem 1).
    await withAtomicFlush(em, [async () => {
      // Contends with the release claim (`FOR UPDATE SKIP LOCKED`) on the same row, so an
      // edit and a release never both win: whichever locks first decides the state.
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
      if (await isTechnicalSenderMessage(ctx.container, em, scope, message)) {
        throw new Error('Access denied')
      }

      const optimisticLock = {
        resourceKind: MESSAGE_OPTIMISTIC_LOCK_RESOURCE_KIND,
        resourceId: message.id,
        current: message.updatedAt,
        request: ctx.request,
      }
      if (isSending && senderChannelId) {
        await enforceCommandOptimisticLockWithGuards(ctx.container, optimisticLock)
      } else if (ctx.request) {
        enforceCommandOptimisticLock(optimisticLock)
      }

      const lockedDelivery = delivery ? draftDelivery(input, message, draftAddressing) : undefined
      const lockedRouting = resolveDraftRouting(message, input)
      if (
        message.updatedAt.getTime() !== checkedVersionTime ||
        lockedRouting.switchingToInternal !== switchingToInternal ||
        lockedRouting.senderChannelId !== senderChannelId ||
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

      preloadedRecipients = delivery && !input.recipients
        ? await findWithDecryption(em, MessageRecipient, recipientFilter, undefined, recipientScope)
        : undefined
      if (delivery && delivery.visibility !== 'public' && (input.recipients ?? preloadedRecipients ?? []).length === 0) {
        throw new Error('at least one recipient is required')
      }
      if (delivery && !input.recipients && preloadedRecipients?.length) {
        await assertTenantRecipientUsers(
          em,
          input.tenantId,
          preloadedRecipients.map((recipient) => recipient.recipientUserId),
        )
      }

      if (input.type !== undefined) message.type = input.type
      if (input.visibility !== undefined) message.visibility = input.visibility
      if (input.sourceEntityType !== undefined) message.sourceEntityType = input.sourceEntityType
      if (input.sourceEntityId !== undefined) message.sourceEntityId = input.sourceEntityId
      if (draftAddressing) {
        message.externalEmail = draftAddressing.externalEmail ?? null
        message.externalEmailHash = draftAddressing.participants[0]?.emailHash ?? null
        if (!message.externalEmail) message.externalName = null
      }
      if (switchingToInternal) message.emailSendSeparately = false
      else if (input.sendSeparately !== undefined) message.emailSendSeparately = input.sendSeparately
      if (!switchingToInternal && input.externalName !== undefined) message.externalName = input.externalName
      if (input.subject !== undefined) message.subject = input.subject
      if (input.body !== undefined) message.body = input.body
      if (input.bodyFormat !== undefined) message.bodyFormat = input.bodyFormat
      if (input.priority !== undefined) message.priority = input.priority
      if (input.actionData !== undefined) message.actionData = input.actionData
      if (input.sendViaEmail !== undefined) message.sendViaEmail = input.sendViaEmail
      if (switchingToInternal || input.senderChannelId !== undefined) message.senderChannelId = senderChannelId
      if ((switchingToInternal || input.senderChannelId === null) && message.sourceEntityType === SEND_AS_USER_SOURCE_ENTITY_TYPE) {
        message.sourceEntityType = null
        message.sourceEntityId = null
      }
    }, async () => {
      const participantScope = { messageId: message.id, tenantId: input.tenantId, organizationId: input.organizationId }
      if (switchingToInternal) {
        await em.nativeDelete(MessageExternalParticipant, participantScope)
      } else if (draftAddressing) {
        // The draft editor addresses only "to"; copies set by a mailbox or CRM send are kept.
        await em.nativeDelete(MessageExternalParticipant, { ...participantScope, role: 'to' })
        persistExternalParticipants(em, message.id, draftAddressing.participants, input)
        await em.flush()
      }
      if (isSending && participantsAwaitDelivery(message, resolveEmailDeliveryRoute(message, draftSendsViaEmail(message)))) {
        await markDraftParticipantsPending(em, participantScope)
      }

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
        message.scheduledAt = null
        message.emailDeliveryRoute = resolveEmailDeliveryRoute(message, draftSendsViaEmail(message))
        if (!message.threadId) message.threadId = message.id
      } else if (input.scheduledAt instanceof Date) {
        message.status = 'scheduled'
        message.scheduledAt = input.scheduledAt
        message.scheduledReleaseAttempts = 0
      } else if (isUnscheduling) {
        message.status = 'draft'
        message.scheduledAt = null
        message.scheduledReleaseAttempts = 0
      }
    }], { transaction: true })
    if (deletedAttachments) await enqueueMessageAttachmentSectionCleanup(deletedAttachments)

    if (isSending && senderChannelId) {
      await sendDraftThroughMailbox(ctx, em, message, senderChannelId, statusBeforeSend)
    }

    await emitMessageIndexUpsert(ctx.container, {
      messageId: message.id,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })

    if (isSending) {
      const recipients = input.recipients ?? preloadedRecipients ?? []
      await emitDraftSentEvent(ctx.container, message, recipients)
    } else if (input.scheduledAt instanceof Date) {
      await emitMessageScheduledEvent({
        messageId: message.id,
        senderUserId: message.senderUserId,
        scheduledAt: input.scheduledAt,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    }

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
      actionLabel: parsed.isDraft === false
        ? 'Send draft message'
        : parsed.scheduledAt
          ? 'Schedule draft message'
          : parsed.scheduledAt === null ? 'Cancel scheduled message' : 'Update draft message',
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
  replayAuthorization: {
    features: ['messages.compose'],
  },
  authorizeReplay: replyReplayHooks.authorizeReplay,
  async execute(rawInput, ctx) {
    const input = replyCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const original = await requireMessageById(em, input, input.messageId)
    // Drafts and scheduled messages are not delivered yet, so there is nothing to answer.
    if (original.isDraft) throw new Error('Message not found')
    const ownRecipient = await em.findOne(MessageRecipient, {
      messageId: original.id,
      recipientUserId: input.userId,
      deletedAt: null,
    })
    const originalHasTechnicalSender = await isTechnicalSenderMessage(ctx.container, em, input, original)
    const isOriginalAuthor = original.senderUserId === input.userId && !originalHasTechnicalSender
    if (!isOriginalAuthor && !ownRecipient) {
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

    const explicitRecipientIds = (input.recipients ?? [])
      .map((recipient) => recipient.userId)
      .filter((userId) => userId !== SYSTEM_SENDER_USER_ID)
    if (explicitRecipientIds.length > 0) {
      await assertTenantRecipientUsers(
        em,
        input.tenantId,
        explicitRecipientIds,
      )
    }

    const originalSenderIsTechnical = originalHasTechnicalSender
      || (original.sourceEntityType === EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE
        && await isNonHumanSenderUser(em, input.tenantId, original.senderUserId))

    const isReplyRecipient = (userId: string) =>
      userId !== input.userId
      && userId !== SYSTEM_SENDER_USER_ID
      && !(originalSenderIsTechnical && userId === original.senderUserId)
    const recipientIds = new Set(
      (input.recipients ?? [])
        .map((recipient) => recipient.userId)
        .filter(isReplyRecipient),
    )

    if (recipientIds.size === 0) {
      const originalRecipients = await em.find(MessageRecipient, { messageId: original.id, deletedAt: null })
      if (input.replyAll) {
        if (!originalSenderIsTechnical && isReplyRecipient(original.senderUserId)) recipientIds.add(original.senderUserId)
        for (const recipient of originalRecipients) {
          if (recipient.recipientType === 'bcc') continue
          if (isReplyRecipient(recipient.recipientUserId)) recipientIds.add(recipient.recipientUserId)
        }
      } else if (!isOriginalAuthor && !originalSenderIsTechnical) {
        if (isReplyRecipient(original.senderUserId)) recipientIds.add(original.senderUserId)
      } else if (isOriginalAuthor) {
        const eligibleRecipients = originalRecipients.filter((recipient) => isReplyRecipient(recipient.recipientUserId))
        const tenantRecipientSet = new Set(
          await filterTenantRecipientUserIds(
            em,
            input.tenantId,
            eligibleRecipients.map((recipient) => recipient.recipientUserId),
          ),
        )
        const tenantRecipients = eligibleRecipients.filter((recipient) => tenantRecipientSet.has(recipient.recipientUserId))
        const preferredRecipient = tenantRecipients.find((recipient) => recipient.recipientType !== 'bcc')
          ?? tenantRecipients[0]
        if (preferredRecipient) {
          recipientIds.add(preferredRecipient.recipientUserId)
        }
      }

      if (recipientIds.size > 0 && !(isOriginalAuthor && !input.replyAll)) {
        const tenantRecipientIds = await filterTenantRecipientUserIds(em, input.tenantId, Array.from(recipientIds))
        recipientIds.clear()
        for (const id of tenantRecipientIds) recipientIds.add(id)
      }

      if (recipientIds.size === 0 && isOriginalAuthor) {
        recipientIds.add(input.userId)
      }
    }
    if (recipientIds.size === 0 && !originalSenderIsTechnical) {
      throw new Error('No recipients available for reply')
    }

    const replyAddressing = input.externalEmails
      ? planComposeExternalParticipants({ externalEmails: input.externalEmails })
      : null
    const replyExternalEmails: string | string[] = replyAddressing
      ? replyAddressing.participants.map((participant) => participant.email)
      : original.externalEmail ?? []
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
    if ((input.sendViaEmail && replyExternalEmails.length > 0) || sendsChannelEmail) {
      await assertExternalEmailBudget(
        ctx.container,
        { tenantId: input.tenantId, userId: input.userId },
        replyExternalEmails,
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
        externalEmail: replyAddressing ? replyAddressing.externalEmail : original.externalEmail,
        externalName: replyAddressing ? null : original.externalName,
        emailSendSeparately: replyAddressing ? input.sendSeparately ?? false : false,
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
      message.emailDeliveryRoute = resolveEmailDeliveryRoute(message, input.sendViaEmail)
      await trx.persist(message).flush()
      if (replyAddressing) {
        persistExternalParticipants(trx, message.id, replyAddressing.participants, input, participantsAwaitDelivery(message, message.emailDeliveryRoute ?? null))
      }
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
    const message = await em.findOne(Message, {
      id: after.message.id,
      tenantId: after.message.tenantId,
      organizationId: after.message.organizationId,
    })
    if (!message) return
    message.deletedAt = new Date()
    await em.flush()
    await emitMessageGloballyDeletedEvent(ctx.container, {
      messageId: after.message.id,
      actorUserId: after.message.senderUserId,
      recipientUserIds: after.recipients
        .filter((recipient) => recipient.recipientType !== 'bcc')
        .map((recipient) => recipient.recipientUserId),
      tenantId: after.message.tenantId,
      organizationId: after.message.organizationId,
    })
  },
}

const forwardMessageCommand: CommandHandler<unknown, { id: string; externalEmail: string | null; recipientUserIds: string[] }> = {
  id: 'messages.messages.forward',
  replayAuthorization: {
    features: ['messages.compose'],
  },
  authorizeReplay: forwardReplayHooks.authorizeReplay,
  async execute(rawInput, ctx) {
    const input = forwardCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const original = await requireMessageById(em, input, input.messageId)
    if (original.isDraft) throw new Error('Message not found')
    const isRecipient = await em.findOne(MessageRecipient, {
      messageId: input.messageId,
      recipientUserId: input.userId,
      deletedAt: null,
    })
    // Same fallback as the reply command (#6355): an operator who may answer an
    // inbound channel message may also forward it internally.
    const isOriginalAuthor = original.senderUserId === input.userId
      && !(await isTechnicalSenderMessage(ctx.container, em, input, original))
    const viaChannelThread = !isOriginalAuthor && !isRecipient
    if (viaChannelThread && !(await canActOnChannelThreadMessage(ctx, input, original))) {
      throw new Error('Access denied')
    }

    const messageType = getMessageTypeOrDefault(original.type)
    if (messageType.allowForward === false) throw new Error('Forward is not allowed for this message type')

    if (input.recipients.length > 0) {
      await assertTenantRecipientUsers(
        em,
        input.tenantId,
        input.recipients.map((recipient) => recipient.userId),
      )
    }

    const originalObjects = await em.find(MessageObject, { messageId: input.messageId })
    const forwardThreadSlice = await buildForwardThreadSlice(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
    }, original, { includePublicThreadMessages: viaChannelThread, container: ctx.container })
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
    const forwardAddressing = input.externalEmails
      ? planComposeExternalParticipants({ externalEmails: input.externalEmails })
      : null
    const forwardExternalEmails: string | string[] = forwardAddressing
      ? forwardAddressing.participants.map((participant) => participant.email)
      : keepsExternalCorrespondent && original.externalEmail ? original.externalEmail : []
    if (input.sendViaEmail && forwardExternalEmails.length > 0) {
      await assertExternalEmailBudget(
        ctx.container,
        { tenantId: input.tenantId, userId: input.userId },
        forwardExternalEmails,
      )
      if (hasOutboundPoliciesToEvaluate()) {
        await assertOutboundPoliciesAllowed({
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          channel: 'email',
          recipients: normalizeOutboundRecipients({
            to: Array.isArray(forwardExternalEmails) ? forwardExternalEmails : [forwardExternalEmails],
          }),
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
    await em.transactional(async (trx) => {
      const newMessage = trx.create(Message, {
        type: original.type,
        visibility: keepsExternalCorrespondent ? original.visibility ?? null : 'internal',
        sourceEntityType: original.sourceEntityType,
        sourceEntityId: original.sourceEntityId,
        externalEmail: forwardAddressing
          ? forwardAddressing.externalEmail
          : keepsExternalCorrespondent ? original.externalEmail : null,
        externalName: !forwardAddressing && keepsExternalCorrespondent ? original.externalName : null,
        emailSendSeparately: forwardAddressing ? input.sendSeparately ?? false : false,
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
      newMessage.emailDeliveryRoute = resolveEmailDeliveryRoute(newMessage, input.sendViaEmail)
      await trx.persist(newMessage).flush()
      if (forwardAddressing) {
        persistExternalParticipants(trx, newMessage.id, forwardAddressing.participants, input, participantsAwaitDelivery(newMessage, newMessage.emailDeliveryRoute ?? null))
      }
      for (const recipient of input.recipients) {
        trx.persist(trx.create(MessageRecipient, {
          messageId: newMessage.id,
          recipientUserId: recipient.userId,
          recipientType: recipient.type,
          status: 'unread',
        }))
      }
      for (const obj of originalObjects) {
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

    const sentAudience = resolveBroadcastRecipientAudience(input.recipients, input.userId)
    await emitMessageSentEvent(ctx.container, {
      messageId: newMessageId,
      senderUserId: input.userId,
      ...sentAudience,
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
    const message = await em.findOne(Message, {
      id: after.message.id,
      tenantId: after.message.tenantId,
      organizationId: after.message.organizationId,
    })
    if (!message) return
    message.deletedAt = new Date()
    await em.flush()
    await emitMessageGloballyDeletedEvent(ctx.container, {
      messageId: after.message.id,
      actorUserId: after.message.senderUserId,
      recipientUserIds: after.recipients
        .filter((recipient) => recipient.recipientType !== 'bcc')
        .map((recipient) => recipient.recipientUserId),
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
  replayAuthorization: {
    features: ['messages.view'],
  },
  authorizeReplay: authorizeDeleteForActorReplay,
  async execute(rawInput, ctx) {
    const input = deleteForActorCommandSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await requireMessageById(em, input, input.messageId)
    const isAuthor = message.senderUserId === input.userId
      && !(await isTechnicalSenderMessage(ctx.container, em, input, message))
    let recipient = message.isDraft ? null : await claimRecipientDelete(em, input.messageId, input.userId)
    const channelScope = { tenantId: input.tenantId, organizationId: input.organizationId, userId: input.userId }
    const state = !message.isDraft && !recipient && !isAuthor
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
    if (isAuthor) {
      const recipientRows = message.isDraft
        ? []
        : await em.find(MessageRecipient, { messageId: input.messageId })
      const messageDeletedAtBefore = toIso(message.deletedAt)
      message.deletedAt = new Date()
      await em.flush()
      const recipientUserIds = recipientRows
        .filter((row) => row.recipientType !== 'bcc')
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
      const recipient = await em.findOne(MessageRecipient, {
        id: before.recipientId,
        messageId: before.messageId,
        ...(ctx.auth?.sub ? { recipientUserId: ctx.auth.sub } : {}),
      })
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

const resendFailedCommandSchema = resendFailedSchema.safeExtend({
  messageId: z.string().uuid(),
  tenantId: scopeSchema.shape.tenantId,
  organizationId: scopeSchema.shape.organizationId,
  userId: scopeSchema.shape.userId,
})

/**
 * Resends a sent message to its `failed` external participants as a new message in
 * the same thread, through the same path the original took: the sender's mailbox
 * for a `send_as_user` message, the platform sender otherwise. A former BCC
 * address is never exposed to the others, so it forces a separate send.
 */
const resendFailedCommand: CommandHandler<unknown, { id: string; threadId: string | null; sourceMessageId: string }> = {
  id: 'messages.messages.resend_failed',
  replayAuthorization: {
    features: ['messages.compose', 'messages.email'],
  },
  authorizeReplay: resendFailedReplayHooks.authorizeReplay,
  async execute(rawInput, ctx) {
    const input = resendFailedCommandSchema.parse(rawInput)
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const message = await findOneWithDecryption(
      em,
      Message,
      { id: input.messageId, ...scope, deletedAt: null, isDraft: false },
      undefined,
      scope,
    )
    if (!message) throw notFound(translate('messages.errors.notFound', 'Message not found'))
    if (message.senderUserId !== input.userId) throw forbidden(translate('messages.errors.resendOnlySender', 'Only the sender can resend a message.'))

    const requestedIds = input.participantIds ? Array.from(new Set(input.participantIds)) : null
    const failed = await findWithDecryption(
      em,
      MessageExternalParticipant,
      { messageId: message.id, ...scope, deliveryStatus: 'failed', ...(requestedIds ? { id: { $in: requestedIds } } : {}) },
      { orderBy: { createdAt: 'asc' } },
      scope,
    )
    if (failed.length === 0 || (requestedIds && failed.length !== requestedIds.length)) {
      throw conflict(translate('messages.errors.nothingToResend', 'There are no failed recipients to resend to.'))
    }

    const externalEmails = Array.from(new Map(failed.map((participant) => [participant.email.toLowerCase(), participant.email])).values())
    const sendSeparately = message.emailSendSeparately || failed.some((participant) => participant.role === 'bcc')
    const bodyFormat = message.bodyFormat === 'markdown' ? 'markdown' as const : 'text' as const

    if (message.sourceEntityType === SEND_AS_USER_SOURCE_ENTITY_TYPE && message.sourceEntityId) {
      const delegated = await delegateComposeToSender(
        ctx.container,
        { userId: input.userId, tenantId: input.tenantId, organizationId: input.organizationId, auth: ctx.auth ?? null },
        {
          senderChannelId: message.sourceEntityId,
          visibility: 'public',
          externalEmails,
          sendSeparately,
          subject: message.subject,
          body: message.body,
          bodyFormat,
          parentMessageId: message.id,
        },
      )
      if (!delegated.ok) throw new CrudHttpError(delegated.status, { error: delegated.error, fieldErrors: delegated.fieldErrors })
      return { id: delegated.messageId, threadId: delegated.threadId, sourceMessageId: message.id }
    }

    const composed = await composeMessageCommand.execute(
      {
        type: message.type,
        visibility: 'public',
        externalEmails,
        sendSeparately,
        subject: message.subject,
        body: message.body,
        bodyFormat,
        priority: message.priority,
        parentMessageId: message.id,
        sendViaEmail: true,
        recipients: [],
        ...scope,
        userId: input.userId,
      },
      ctx,
    )
    return { id: composed.id, threadId: composed.threadId, sourceMessageId: message.id }
  },
  async captureAfter(_input, result, ctx) {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadMessageAggregateSnapshot(em, result.id)
  },
  buildLog: async ({ input, result, snapshots }) => {
    const parsed = resendFailedCommandSchema.parse(input)
    return {
      actionLabel: 'Resend message to failed recipients',
      resourceKind: 'messages.message',
      resourceId: result.id,
      parentResourceKind: 'messages.message',
      parentResourceId: result.sourceMessageId,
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
  // Same undo as compose: the created message is deleted. Mail already handed to a provider cannot be recalled.
  undo: async (args) => composeMessageCommand.undo?.(args),
}

const releaseLogger = createLogger('messages').child({ component: 'scheduled-release' })

const releaseScheduledCommandSchema = z.object({
  tenantId: scopeSchema.shape.tenantId,
  organizationId: scopeSchema.shape.organizationId,
})

type ReleaseScheduledResult = { released: string[]; reverted: string[]; returnedToDraft: string[] }

type ReleaseContainer = CommandRuntimeContext['container']

const SCHEDULED_SEND_FAILURE_KEYS = {
  budgetExceeded: 'messages.notifications.scheduledSendFailed.budgetExceeded',
  invalid: 'messages.notifications.scheduledSendFailed.invalid',
} as const

type ScheduledSendNotificationFailure = keyof typeof SCHEDULED_SEND_FAILURE_KEYS
type ScheduledSendFailure = ScheduledSendNotificationFailure | 'authorInactive'

const isEmailAddress = (value: string) => z.string().email().safeParse(value).success

async function isScheduledAuthorActive(
  em: EntityManager,
  senderUserId: string | null | undefined,
  scope: ScheduledReleaseScope,
  options?: { lockForShare?: boolean },
): Promise<boolean> {
  if (!senderUserId) return false
  const author = await findOneWithDecryption(
    em,
    User,
    {
      id: senderUserId,
      tenantId: scope.tenantId,
      deletedAt: null,
      isConfirmed: true,
    },
    {
      fields: ['id', 'isConfirmed'],
      ...(options?.lockForShare ? { lockMode: LockMode.PESSIMISTIC_READ } : {}),
    },
    scope,
  )
  return Boolean(author && author.isConfirmed !== false)
}

async function validateScheduledDelivery(
  container: ReleaseContainer,
  em: EntityManager,
  message: Message,
  scope: ScheduledReleaseScope,
): Promise<'ready' | ScheduledSendFailure> {
  // Isolate read per claimed message so identity-map state never leaks across batch items.
  if (!(await isScheduledAuthorActive(em.fork(), message.senderUserId, scope))) return 'authorInactive'
  if (!message.subject?.trim() || !message.body?.trim()) return 'invalid'
  const messageId = message.id
  const recipients = await findWithDecryption(em.fork(), MessageRecipient, { messageId, deletedAt: null }, undefined, scope)
  if (message.visibility !== 'public' && !recipients.length) return 'invalid'
  if (recipients.length > 0) {
    try {
      await assertTenantRecipientUsers(
        em.fork(),
        scope.tenantId,
        recipients.map((recipient) => recipient.recipientUserId),
      )
    } catch (error) {
      if (isCrudHttpError(error)) return 'invalid'
      throw error
    }
  }
  if (message.visibility !== 'public' && (!message.sendViaEmail || !message.externalEmail)) return 'ready'
  if (!message.externalEmail) {
    return await requiresExternalAddress(container, scope, message) ? 'invalid' : 'ready'
  }
  const participants = await findWithDecryption(em.fork(), MessageExternalParticipant, { messageId, ...scope }, undefined, scope)
  const primaryEmail = message.externalEmail.trim().toLowerCase()
  const addressees = participants.filter((participant) => participant.role === 'to')
  if (addressees.length && !addressees.some((participant) => participant.email.trim().toLowerCase() === primaryEmail)) return 'invalid'
  const emails = [message.externalEmail, ...participants.map((participant) => participant.email)].filter(isEmailAddress)
  if (!emails.length) return 'ready'
  try {
    await assertExternalEmailBudget(container, { tenantId: scope.tenantId, userId: message.senderUserId }, emails)
    return 'ready'
  } catch (error) {
    if (error instanceof ExternalEmailBudgetError && error.status === 429) return 'budgetExceeded'
    throw error
  }
}

/**
 * Each claim bumps `scheduled_release_attempts`, so the pair (`releasing`,
 * attempts) identifies the current lease: a worker whose lease expired and was
 * claimed again matches no row and changes nothing.
 */
function releaseLeaseFilter(claimed: ClaimedScheduledMessage, scope: ScheduledReleaseScope) {
  return { id: claimed.id, ...scope, status: 'releasing' as const, scheduledReleaseAttempts: claimed.attempts }
}

function reportReleaseError(error: unknown, code: string, claimed: ClaimedScheduledMessage) {
  getTelemetryRuntime()?.reportError(error, { module: 'messages', code, attributes: { messageId: claimed.id, attempts: claimed.attempts } })
}

/**
 * Runs while the claimed message is `releasing`, i.e. still a draft: the retry
 * tick and the editor leave it alone until `flipReleasedMessage` makes it
 * `sent`. Every step before the flip is safe to repeat when an expired lease
 * hands the message to another worker; only the flip that still holds the
 * lease marks participants pending and announces the send.
 */
async function handOffReleasedMessage(
  container: ReleaseContainer,
  em: EntityManager,
  claimed: ClaimedScheduledMessage,
  scope: ScheduledReleaseScope,
): Promise<'released' | ScheduledSendFailure | 'superseded'> {
  const message = await findOneWithDecryption(em.fork(), Message, { ...releaseLeaseFilter(claimed, scope), deletedAt: null }, undefined, scope)
  if (!message) return 'superseded'
  // Charged before anything is delivered; a refusal delivers nothing.
  const delivery = await validateScheduledDelivery(container, em, message, scope)
  if (delivery !== 'ready') return delivery
  const route = resolveEmailDeliveryRoute(message, draftSendsViaEmail(message))
  const markPending = message.senderChannelId
    ? await handOffReleasedToMailbox(container, em, message, message.senderChannelId, claimed, scope)
    : participantsAwaitDelivery(message, route)
  const flipOutcome = await flipReleasedMessage(em, claimed, scope, route, markPending, {
    recheckAuthorId: message.senderChannelId ? null : message.senderUserId,
  })
  if (flipOutcome !== 'flipped') return flipOutcome
  await announceReleasedMessage(container, em, claimed, scope)
  return 'released'
}

async function flipReleasedMessage(
  em: EntityManager,
  claimed: ClaimedScheduledMessage,
  scope: ScheduledReleaseScope,
  route: EmailDeliveryRoute | null,
  markPending: boolean,
  options: { recheckAuthorId: string | null },
): Promise<'flipped' | 'superseded' | 'authorInactive'> {
  // Isolated transaction per release flip so a lease miss or author deactivation rolls back cleanly.
  return em.fork().transactional(async (trx) => {
    // Acquire a FOR SHARE row lock (LockMode.PESSIMISTIC_READ) on the author row inside the flip
    // transaction so any concurrent `UPDATE users SET is_confirmed = false` (FOR NO KEY UPDATE)
    // serializes strictly before or after the `releasing -> sent` flip.
    if (options.recheckAuthorId && !(await isScheduledAuthorActive(trx, options.recheckAuthorId, scope, { lockForShare: true }))) {
      return 'authorInactive'
    }
    const flipped = await trx.nativeUpdate(
      Message,
      releaseLeaseFilter(claimed, scope),
      { status: 'sent', isDraft: false, sentAt: new Date(), scheduledAt: null, emailDeliveryRoute: route },
    )
    if (!flipped) return 'superseded'
    await trx.nativeUpdate(Message, { id: claimed.id, ...scope, threadId: null }, { threadId: claimed.id })
    if (markPending) await markDraftParticipantsPending(trx, { messageId: claimed.id, ...scope })
    return 'flipped'
  })
}

/**
 * The message is already sent, so a failure here is reported, never reverted:
 * recipients are not notified twice, and pending participants are picked up by
 * the retry tick through the route recorded by the flip.
 */
async function announceReleasedMessage(
  container: ReleaseContainer,
  em: EntityManager,
  claimed: ClaimedScheduledMessage,
  scope: ScheduledReleaseScope,
): Promise<void> {
  const messageId = claimed.id
  try {
    const readEm = em.fork()
    const message = await findOneWithDecryption(readEm, Message, { id: messageId, ...scope, deletedAt: null }, undefined, scope)
    if (!message) return
    const recipients = await findWithDecryption(readEm, MessageRecipient, { messageId, deletedAt: null }, undefined, scope)
    await emitMessageIndexUpsert(container, { messageId, ...scope })
    await invalidateCrudCache(
      container,
      'messages.message',
      { id: messageId, ...scope },
      scope.tenantId,
      `command:${RELEASE_SCHEDULED_COMMAND_ID}:execute`,
    )
    await emitDraftSentEvent(container, message, recipients)
  } catch (error) {
    releaseLogger.warn('Released scheduled message could not be announced', { messageId, err: error })
    reportReleaseError(error, 'messages.scheduled_release_announce_failed', claimed)
  }
}

/**
 * Returns whether the flip still has to mark the participants pending: a
 * previous attempt that already linked the message counts as handed off, and
 * its participants may have been cleared by a revert. A mailbox that cannot
 * deliver (or no mailbox module) or cannot carry the message's attachments
 * fails the participants instead of retrying; any other refusal throws so the
 * release is reverted.
 */
async function handOffReleasedToMailbox(
  container: ReleaseContainer,
  em: EntityManager,
  message: Message,
  senderChannelId: string,
  claimed: ClaimedScheduledMessage,
  scope: ScheduledReleaseScope,
): Promise<boolean> {
  const result = await handOffMessageToSender(
    container,
    { userId: message.senderUserId, ...scope },
    { senderChannelId, messageId: message.id, expectedReleaseAttempts: claimed.attempts },
  )
  if (result.ok) return false
  if (result.code === 'already_linked' || result.code === 'release_superseded') return true
  if (!result.code) {
    throw new Error(`[internal] mailbox hand-off refused (${result.status}): ${result.error}`)
  }
  const failureReason = result.code === 'channel_unavailable' ? MAILBOX_UNAVAILABLE_ERROR : result.error
  // Marked as mailbox-routed like a delivered one, so "resend to failed" retries through the mailbox, not the platform sender.
  const marked = await em.fork().transactional(async (trx) => {
    const updated = await trx.nativeUpdate(
      Message,
      releaseLeaseFilter(claimed, scope),
      { sourceEntityType: SEND_AS_USER_SOURCE_ENTITY_TYPE, sourceEntityId: senderChannelId, emailDeliveryRoute: 'send_as_user' },
    )
    if (updated) await markDraftParticipantsPending(trx, { messageId: message.id, ...scope })
    return updated > 0
  })
  if (!marked) return false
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
  return false
}

async function notifyScheduledSendFailed(
  container: ReleaseContainer,
  em: EntityManager,
  messageId: string,
  scope: ScheduledReleaseScope,
  reason?: ScheduledSendNotificationFailure,
) {
  const typeDef = notificationTypes.find((type) => type.type === 'messages.scheduled_send_failed')
  if (!typeDef) return
  const message = await findOneWithDecryption(em.fork(), Message, { id: messageId, ...scope, deletedAt: null }, undefined, scope)
  if (!message) return
  const variables = { subject: message.subject ?? '' }
  await resolveNotificationService(container).createBatch(
    buildBatchNotificationFromType(reason ? { ...typeDef, bodyKey: SCHEDULED_SEND_FAILURE_KEYS[reason] } : typeDef, {
      recipientUserIds: [message.senderUserId],
      titleVariables: variables,
      bodyVariables: variables,
      sourceEntityType: 'message',
      sourceEntityId: message.id,
      linkHref: `/backend/messages/${message.id}`,
      groupKey: `messages.scheduled_send_failed:${message.id}`,
    }),
    scope,
  )
}

/**
 * Hand-off failed: retry on the next tick, or give up after the attempt cap and
 * return the message to the author's drafts. A refused budget is not retried.
 * Only a worker still holding the lease reverts; a superseded one leaves the
 * message and its participants to the current lease holder.
 */
async function revertFailedRelease(
  container: ReleaseContainer,
  em: EntityManager,
  claimed: ClaimedScheduledMessage,
  scope: ScheduledReleaseScope,
  reason?: ScheduledSendFailure,
): Promise<'reverted' | 'returnedToDraft' | 'superseded'> {
  const toDraft = reason !== undefined || claimed.attempts >= MAX_SCHEDULED_RELEASE_ATTEMPTS
  const reverted = await em.fork().transactional(async (trx) => {
    const updated = await trx.nativeUpdate(
      Message,
      releaseLeaseFilter(claimed, scope),
      toDraft
        ? { status: 'draft', isDraft: true, sentAt: null, scheduledAt: null }
        : { status: 'scheduled', isDraft: true, sentAt: null, scheduledAt: claimed.scheduledAt ?? new Date() },
    )
    if (!updated) return false
    await trx.nativeUpdate(
      MessageExternalParticipant,
      { messageId: claimed.id, ...scope, deliveryStatus: 'pending' },
      { deliveryStatus: null },
    )
    return true
  })
  if (!reverted) return 'superseded'
  if (!toDraft) return 'reverted'
  if (reason === 'authorInactive') return 'returnedToDraft'
  try {
    await notifyScheduledSendFailed(container, em, claimed.id, scope, reason)
  } catch (error) {
    releaseLogger.warn('Failed to notify the author about a failed scheduled send', { messageId: claimed.id, err: error })
    reportReleaseError(error, 'messages.scheduled_release_notify_failed', claimed)
  }
  return 'returnedToDraft'
}

/**
 * Worker-only: sends the organization's due scheduled messages through the same
 * path as sending a draft. Not undoable — the release is the send.
 */
const releaseScheduledCommand: CommandHandler<unknown, ReleaseScheduledResult> = {
  id: RELEASE_SCHEDULED_COMMAND_ID,
  async execute(rawInput, ctx) {
    const input = releaseScheduledCommandSchema.parse(rawInput)
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const result: ReleaseScheduledResult = { released: [], reverted: [], returnedToDraft: [] }
    const record = (outcome: 'released' | 'reverted' | 'returnedToDraft' | 'superseded', id: string) => {
      if (outcome !== 'superseded') result[outcome].push(id)
    }
    const claimed = await claimDueScheduledMessages(em, scope)
    for (const item of claimed) {
      try {
        const outcome = await handOffReleasedMessage(ctx.container, em, item, scope)
        const finalOutcome = outcome === 'budgetExceeded' || outcome === 'invalid' || outcome === 'authorInactive'
          ? await revertFailedRelease(ctx.container, em, item, scope, outcome)
          : outcome
        record(finalOutcome, item.id)
      } catch (error) {
        releaseLogger.warn('Scheduled message hand-off failed', { messageId: item.id, attempts: item.attempts, err: error })
        reportReleaseError(error, 'messages.scheduled_release_handoff_failed', item)
        record(await revertFailedRelease(ctx.container, em, item, scope), item.id)
      }
    }
    return result
  },
  buildLog: async ({ input, result }) => {
    if (result.released.length + result.reverted.length + result.returnedToDraft.length === 0) return { skipLog: true }
    const parsed = releaseScheduledCommandSchema.parse(input)
    return {
      actionLabel: 'Release scheduled messages',
      resourceKind: 'messages.message',
      resourceId: result.released.length === 1 ? result.released[0] : null,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      replayable: false,
      payload: result,
    }
  },
}

registerCommand(composeMessageCommand)
registerCommand(updateDraftCommand)
registerCommand(replyMessageCommand)
registerCommand(forwardMessageCommand)
registerCommand(deleteForActorCommand)
registerCommand(resendFailedCommand)
registerCommand(releaseScheduledCommand)
