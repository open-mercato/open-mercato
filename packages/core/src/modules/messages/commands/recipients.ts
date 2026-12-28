import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { ensureChannelInboxRecipient } from '../lib/channelInboxRecipient'
import { Message, MessageChannelInboxState, MessageRecipient } from '../data/entities'
import { emitMessagesEvent, type MessagesEventId } from '../events'
import { assertOrganizationAccess, type MessageRecipientSnapshot, type MessageScopeInput } from './shared'

const recipientMutationSchema = z.object({
  messageId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  userId: z.string().uuid(),
})

type RecipientMutationInput = z.infer<typeof recipientMutationSchema>

type InboxSnapshot = MessageRecipientSnapshot | (Omit<MessageRecipientSnapshot, 'recipientType'> & {
  channelState: true
  tenantId: string
  organizationId: string | null
})
type RecipientUndoPayload = UndoPayload<InboxSnapshot>

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null
  return new Date(value)
}

async function loadRecipientForMutation(em: EntityManager, input: RecipientMutationInput, container: Parameters<typeof ensureChannelInboxRecipient>[0]) {
  const message = await em.findOne(Message, {
    id: input.messageId,
    tenantId: input.tenantId,
    deletedAt: null,
  })
  if (!message) throw new Error('Message not found')
  assertOrganizationAccess(input as MessageScopeInput, message)
  if (message.isDraft) throw new Error('Access denied')

  const recipient = await em.findOne(MessageRecipient, {
    messageId: input.messageId,
    recipientUserId: input.userId,
    deletedAt: null,
  }) ?? await ensureChannelInboxRecipient(container, em, input, input.messageId, 'read')
  if (!recipient) throw new Error('Access denied')

  return { message, recipient }
}

function snapshotRecipient(recipient: MessageRecipient | MessageChannelInboxState): InboxSnapshot {
  return {
    id: recipient.id,
    messageId: recipient.messageId,
    recipientUserId: recipient.recipientUserId,
    ...('tenantId' in recipient
      ? { channelState: true as const, tenantId: recipient.tenantId, organizationId: recipient.organizationId }
      : { recipientType: recipient.recipientType }),
    status: recipient.status,
    readAt: toIso(recipient.readAt),
    archivedAt: toIso(recipient.archivedAt),
    deletedAt: toIso(recipient.deletedAt),
  }
}

function buildLog(actionLabel: string, payload: RecipientUndoPayload, input: RecipientMutationInput) {
  return {
    actionLabel,
    resourceKind: 'messages.message',
    resourceId: input.messageId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    payload: { undo: payload },
    snapshotBefore: payload.before ?? null,
    snapshotAfter: payload.after ?? null,
  }
}

const undoRecipientMutation: NonNullable<CommandHandler['undo']> = async ({ logEntry, ctx }) => {
  const before = extractUndoPayload<RecipientUndoPayload>(logEntry)?.before
  if (!before) return

  const em = ctx.container.resolve('em') as EntityManager
  if ('channelState' in before) {
    const scope = { tenantId: before.tenantId, organizationId: before.organizationId, userId: before.recipientUserId }
    const state = await ensureChannelInboxRecipient(ctx.container, em, scope, before.messageId, 'read')
    if (!state || state.id !== before.id) throw new Error('[internal] Channel state unavailable')
    await em.nativeUpdate(MessageChannelInboxState, {
      id: state.id, tenantId: scope.tenantId, organizationId: scope.organizationId,
      messageId: before.messageId, recipientUserId: scope.userId, deletedAt: null,
    }, {
      status: before.status, readAt: toDate(before.readAt), archivedAt: toDate(before.archivedAt), updatedAt: new Date(),
    })
    return
  }
  await em.nativeUpdate(MessageRecipient, {
    id: before.id,
    messageId: before.messageId,
    recipientUserId: before.recipientUserId,
    deletedAt: null,
    status: { $ne: 'deleted' },
  }, {
    status: before.status,
    readAt: toDate(before.readAt),
    archivedAt: toDate(before.archivedAt),
  })
}

async function emitRecipientMutationEvent(
  eventId: MessagesEventId,
  input: RecipientMutationInput,
): Promise<void> {
  await emitMessagesEvent(
    eventId,
    {
      messageId: input.messageId,
      recipientUserId: input.userId,
      userId: input.userId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    },
    {
      persistent: true,
      tenantId: input.tenantId,
      organizationId: input.organizationId ?? null,
    },
  )
}

const markReadCommand: CommandHandler<unknown, { ok: true }> = {
  id: 'messages.recipients.mark_read',
  async prepare(rawInput, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    return { before: snapshotRecipient(recipient) }
  },
  async execute(rawInput, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    if (recipient.status !== 'read') {
      recipient.status = 'read'
      recipient.readAt = new Date()
      await em.flush()
      await emitRecipientMutationEvent('messages.message.read', input)
    }
    return { ok: true }
  },
  async captureAfter(rawInput, _result, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    return snapshotRecipient(recipient)
  },
  async buildLog({ input, snapshots }) {
    const parsed = recipientMutationSchema.parse(input)
    return buildLog('Mark message as read', {
      before: (snapshots.before as InboxSnapshot | undefined) ?? null,
      after: (snapshots.after as InboxSnapshot | undefined) ?? null,
    }, parsed)
  },
  undo: undoRecipientMutation,
}

const markUnreadCommand: CommandHandler<unknown, { ok: true }> = {
  id: 'messages.recipients.mark_unread',
  async prepare(rawInput, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    return { before: snapshotRecipient(recipient) }
  },
  async execute(rawInput, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    if (recipient.status !== 'unread' || recipient.readAt !== null) {
      recipient.status = 'unread'
      recipient.readAt = null
      await em.flush()
      await emitRecipientMutationEvent('messages.message.marked_unread', input)
    }
    return { ok: true }
  },
  async captureAfter(rawInput, _result, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    return snapshotRecipient(recipient)
  },
  async buildLog({ input, snapshots }) {
    const parsed = recipientMutationSchema.parse(input)
    return buildLog('Mark message as unread', {
      before: (snapshots.before as InboxSnapshot | undefined) ?? null,
      after: (snapshots.after as InboxSnapshot | undefined) ?? null,
    }, parsed)
  },
  undo: undoRecipientMutation,
}

const archiveRecipientCommand: CommandHandler<unknown, { ok: true }> = {
  id: 'messages.recipients.archive',
  async prepare(rawInput, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    return { before: snapshotRecipient(recipient) }
  },
  async execute(rawInput, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    if (recipient.status !== 'archived' || recipient.archivedAt === null) {
      recipient.archivedAt = new Date()
      recipient.status = 'archived'
      await em.flush()
      await emitRecipientMutationEvent('messages.message.archived', input)
    }
    return { ok: true }
  },
  async captureAfter(rawInput, _result, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    return snapshotRecipient(recipient)
  },
  async buildLog({ input, snapshots }) {
    const parsed = recipientMutationSchema.parse(input)
    return buildLog('Archive message', {
      before: (snapshots.before as InboxSnapshot | undefined) ?? null,
      after: (snapshots.after as InboxSnapshot | undefined) ?? null,
    }, parsed)
  },
  undo: undoRecipientMutation,
}

const unarchiveRecipientCommand: CommandHandler<unknown, { ok: true }> = {
  id: 'messages.recipients.unarchive',
  async prepare(rawInput, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    return { before: snapshotRecipient(recipient) }
  },
  async execute(rawInput, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    if (recipient.archivedAt !== null || recipient.status === 'archived') {
      recipient.archivedAt = null
      recipient.status = recipient.readAt ? 'read' : 'unread'
      await em.flush()
      await emitRecipientMutationEvent('messages.message.unarchived', input)
    }
    return { ok: true }
  },
  async captureAfter(rawInput, _result, ctx) {
    const input = recipientMutationSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { recipient } = await loadRecipientForMutation(em, input, ctx.container)
    return snapshotRecipient(recipient)
  },
  async buildLog({ input, snapshots }) {
    const parsed = recipientMutationSchema.parse(input)
    return buildLog('Unarchive message', {
      before: (snapshots.before as InboxSnapshot | undefined) ?? null,
      after: (snapshots.after as InboxSnapshot | undefined) ?? null,
    }, parsed)
  },
  undo: undoRecipientMutation,
}

registerCommand(markReadCommand)
registerCommand(markUnreadCommand)
registerCommand(archiveRecipientCommand)
registerCommand(unarchiveRecipientCommand)
