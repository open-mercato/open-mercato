import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import {
  registerCommand,
  type CommandHandler,
  type CommandReplayAuthorizationArgs,
  type CommandReplayCanReplayCheck,
  type CommandReplayOperation,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ensureChannelInboxRecipient } from '../lib/channelInboxRecipient'
import { Message, MessageChannelInboxState, MessageRecipient } from '../data/entities'
import { emitMessagesEvent, type MessagesEventId } from '../events'
import {
  asMessageRecord,
  assertOrganizationAccess,
  ensureMessageReplayScope,
  messageReplayForbidden,
  normalizeMessageOwnerId,
  readOptionalString,
  resolveConsistentId,
  resolveConsistentOrganizationId,
  resolveMessageRedoInput,
  resolveMessageReplayActorUserId,
  resolveMessageReplayEm,
  type MessageRecipientSnapshot,
  type MessageScopeInput,
} from './shared'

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

function parseInboxSnapshot(value: unknown): InboxSnapshot | null {
  const rec = asMessageRecord(value)
  if (!rec) return null
  const id = readOptionalString(rec.id)
  const messageId = readOptionalString(rec.messageId)
  const recipientUserId = readOptionalString(rec.recipientUserId)
  if (!id || !messageId || !recipientUserId) return null
  return rec as unknown as InboxSnapshot
}

async function evaluateRecipientReplayAccess(params: {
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

  const undoPayload = extractUndoPayload<RecipientUndoPayload>(logEntry)
  const before = parseInboxSnapshot(undoPayload?.before ?? logEntry.snapshotBefore)
  const after = parseInboxSnapshot(undoPayload?.after ?? logEntry.snapshotAfter)
  const redoInput = resolveMessageRedoInput(operation, input, logEntry)
  if (operation === 'redo') {
    if (!redoInput) return false
    if (normalizeMessageOwnerId(readOptionalString(redoInput.userId)) !== normalizedActorUserId) return false
  }

  const messageIdRes = resolveConsistentId([
    readOptionalString(redoInput?.messageId),
    before?.messageId,
    after?.messageId,
    logEntry.resourceId,
  ])
  if (!messageIdRes.ok || !messageIdRes.value) return false
  const messageId = messageIdRes.value

  const beforeTenantId = before && 'channelState' in before ? before.tenantId : undefined
  const afterTenantId = after && 'channelState' in after ? after.tenantId : undefined
  const initialTenantRes = resolveConsistentId([
    readOptionalString(redoInput?.tenantId),
    beforeTenantId,
    afterTenantId,
    logEntry.tenantId,
  ])
  if (!initialTenantRes.ok || !initialTenantRes.value) return false

  const message = await em.findOne(Message, {
    id: messageId,
    tenantId: initialTenantRes.value,
  })
  if (!message || message.deletedAt != null || message.isDraft) return false

  const tenantRes = resolveConsistentId([initialTenantRes.value, message.tenantId])
  const beforeOrgId = before && 'channelState' in before ? before.organizationId : undefined
  const afterOrgId = after && 'channelState' in after ? after.organizationId : undefined
  const redoOrgId = redoInput && 'organizationId' in redoInput
    ? (redoInput.organizationId === null ? null : readOptionalString(redoInput.organizationId))
    : undefined
  const orgRes = resolveConsistentOrganizationId([
    redoOrgId,
    beforeOrgId,
    afterOrgId,
    logEntry.organizationId,
    message.organizationId ?? null,
  ])
  if (!tenantRes.ok || !tenantRes.value || !orgRes.ok) return false
  if (!ensureMessageReplayScope(ctx, tenantRes.value, orgRes.value)) return false

  const snapshot = before ?? after
  const isChannelState = Boolean((before && 'channelState' in before) || (after && 'channelState' in after))
  let liveRecipientUserId: string | null = null
  if (isChannelState) {
    const state = await em.findOne(MessageChannelInboxState, {
      ...(snapshot?.id ? { id: snapshot.id } : { recipientUserId: actorUserId }),
      tenantId: tenantRes.value,
      organizationId: orgRes.value,
      messageId,
      deletedAt: null,
    })
    if (state) liveRecipientUserId = state.recipientUserId
  } else {
    const recipient = await em.findOne(MessageRecipient, {
      ...(snapshot?.id ? { id: snapshot.id } : { recipientUserId: actorUserId }),
      messageId,
      deletedAt: null,
    })
    if (recipient) liveRecipientUserId = recipient.recipientUserId
  }

  const candidateUserIds = [
    before?.recipientUserId,
    after?.recipientUserId,
    liveRecipientUserId,
    operation === 'redo' ? readOptionalString(redoInput?.userId) : null,
  ]
    .map((value) => normalizeMessageOwnerId(value))
    .filter((value): value is string => value !== null)

  if (!liveRecipientUserId || candidateUserIds.length === 0) return false
  return candidateUserIds.every((candidate) => candidate === normalizedActorUserId)
}

const authorizeRecipientReplay = async (args: CommandReplayAuthorizationArgs<unknown>): Promise<void> => {
  const allowed = await evaluateRecipientReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) throw await messageReplayForbidden()
}

const canReplayRecipientMutation: CommandReplayCanReplayCheck = async ({ operation, ctx, logEntry, em }) => {
  try {
    return await evaluateRecipientReplayAccess({ operation, ctx, logEntry, em })
  } catch (err) {
    if (isCrudHttpError(err)) return false
    throw err
  }
}

const recipientReplayAuthorization = {
  features: ['messages.view'] as const,
  canReplay: canReplayRecipientMutation,
} as const

const markReadCommand: CommandHandler<unknown, { ok: true }> = {
  id: 'messages.recipients.mark_read',
  replayAuthorization: recipientReplayAuthorization,
  authorizeReplay: authorizeRecipientReplay,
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
  replayAuthorization: recipientReplayAuthorization,
  authorizeReplay: authorizeRecipientReplay,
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
  replayAuthorization: recipientReplayAuthorization,
  authorizeReplay: authorizeRecipientReplay,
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
  replayAuthorization: recipientReplayAuthorization,
  authorizeReplay: authorizeRecipientReplay,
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
