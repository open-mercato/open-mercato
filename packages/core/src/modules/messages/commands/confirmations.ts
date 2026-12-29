import type { EntityManager } from '@mikro-orm/postgresql'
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
import { Message, MessageConfirmation, MessageRecipient } from '../data/entities'
import { confirmMessageSchema } from '../data/validators'
import { isTechnicalSenderMessage } from '../lib/technicalSender'
import {
  asMessageRecord,
  ensureMessageReplayScope,
  isMessageSenderOwnerForReplay,
  messageReplayForbidden,
  normalizeMessageOwnerId,
  readOptionalString,
  resolveConsistentId,
  resolveConsistentOrganizationId,
  resolveMessageRedoInput,
  resolveMessageReplayActorUserId,
  resolveMessageReplayEm,
} from './shared'

type ConfirmMessageResult = {
  messageId: string
  confirmed: boolean
  confirmedAt: string | null
  confirmedByUserId: string | null
}

type ConfirmationSnapshot = {
  id: string | null
  messageId: string
  confirmed: boolean
  confirmedAt: string | null
  confirmedByUserId: string | null
  tenantId: string
  organizationId: string | null
}

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null
  return new Date(value)
}

async function evaluateConfirmMessageReplayAccess(params: {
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

  const undoPayload = extractUndoPayload<UndoPayload<ConfirmationSnapshot>>(logEntry)
  const before = asMessageRecord(undoPayload?.before ?? logEntry.snapshotBefore)
  const after = asMessageRecord(undoPayload?.after ?? logEntry.snapshotAfter)
  const redoInput = resolveMessageRedoInput(operation, input, logEntry)
  if (operation === 'redo' && !redoInput) return false

  const messageIdRes = resolveConsistentId([
    readOptionalString(redoInput?.messageId),
    readOptionalString(before?.messageId),
    readOptionalString(after?.messageId),
    logEntry.resourceId,
  ])
  if (!messageIdRes.ok || !messageIdRes.value) return false
  const messageId = messageIdRes.value

  const initialTenantRes = resolveConsistentId([
    readOptionalString(redoInput?.tenantId),
    readOptionalString(before?.tenantId),
    readOptionalString(after?.tenantId),
    logEntry.tenantId,
  ])
  if (!initialTenantRes.ok || !initialTenantRes.value) return false

  const message = await em.findOne(Message, {
    id: messageId,
    tenantId: initialTenantRes.value,
    deletedAt: null,
  })
  if (!message) return false

  const tenantRes = resolveConsistentId([initialTenantRes.value, message.tenantId])
  const redoOrgId = redoInput && 'organizationId' in redoInput
    ? (redoInput.organizationId === null ? null : readOptionalString(redoInput.organizationId))
    : undefined
  const beforeOrgId = before && 'organizationId' in before
    ? (before.organizationId === null ? null : readOptionalString(before.organizationId))
    : undefined
  const afterOrgId = after && 'organizationId' in after
    ? (after.organizationId === null ? null : readOptionalString(after.organizationId))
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

  const isSender = await isMessageSenderOwnerForReplay(
    ctx,
    em,
    { tenantId: tenantRes.value, organizationId: orgRes.value },
    message,
    actorUserId,
  )
  const recipient = message.isDraft
    ? null
    : await em.findOne(MessageRecipient, {
        messageId,
        recipientUserId: actorUserId,
        deletedAt: null,
      })
  if (!isSender && !recipient) return false

  const afterConfirmedBy = normalizeMessageOwnerId(readOptionalString(after?.confirmedByUserId))
  if (afterConfirmedBy && afterConfirmedBy !== normalizedActorUserId) return false
  let liveConfirmedBy: string | null = null
  if (operation === 'undo') {
    const confirmation = await em.findOne(MessageConfirmation, {
      messageId,
      tenantId: tenantRes.value,
      organizationId: orgRes.value,
    })
    liveConfirmedBy = normalizeMessageOwnerId(confirmation?.confirmedByUserId)
    if (liveConfirmedBy && liveConfirmedBy !== normalizedActorUserId) {
      return false
    }
  }
  if (!logActorId && !afterConfirmedBy && !liveConfirmedBy) return false

  return true
}

const authorizeConfirmMessageReplay = async (
  args: CommandReplayAuthorizationArgs<unknown>,
): Promise<void> => {
  const allowed = await evaluateConfirmMessageReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) throw await messageReplayForbidden()
}

const canReplayConfirmMessage: CommandReplayCanReplayCheck = async ({
  operation,
  ctx,
  logEntry,
  em,
}) => {
  try {
    return await evaluateConfirmMessageReplayAccess({ operation, ctx, logEntry, em })
  } catch (err) {
    if (isCrudHttpError(err)) return false
    throw err
  }
}

const confirmMessageCommand: CommandHandler<unknown, ConfirmMessageResult> = {
  id: 'messages.confirmations.confirm',
  replayAuthorization: {
    features: ['messages.actions'],
    canReplay: canReplayConfirmMessage,
  },
  authorizeReplay: authorizeConfirmMessageReplay,
  async prepare(rawInput, ctx) {
    const input = confirmMessageSchema.parse(rawInput)
    const tenantId = input.tenantId ?? ctx.auth?.tenantId ?? null
    if (!tenantId) throw new Error('Tenant scope is required')
    const organizationId = input.organizationId ?? ctx.selectedOrganizationId ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const existing = await em.findOne(MessageConfirmation, { messageId: input.messageId })
    return {
      before: {
        id: existing?.id ?? null,
        messageId: input.messageId,
        confirmed: existing?.confirmed ?? false,
        confirmedAt: toIso(existing?.confirmedAt),
        confirmedByUserId: existing?.confirmedByUserId ?? null,
        tenantId,
        organizationId,
      } satisfies ConfirmationSnapshot,
    }
  },
  async execute(rawInput, ctx) {
    const input = confirmMessageSchema.parse(rawInput)
    const tenantId = input.tenantId ?? ctx.auth?.tenantId ?? null

    if (!tenantId) {
      throw new Error('Tenant scope is required')
    }

    const organizationId = input.organizationId ?? ctx.selectedOrganizationId ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const message = await em.findOne(Message, {
      id: input.messageId,
      tenantId,
      organizationId,
      deletedAt: null,
    })

    if (!message) {
      throw new Error('Message not found')
    }

    const actorUserId = ctx.auth?.sub ?? null
    if (!actorUserId) {
      throw new Error('Authentication required')
    }

    const isSender = message.senderUserId === actorUserId
      && !(await isTechnicalSenderMessage(ctx.container, em, { tenantId, organizationId }, message))
    const recipient = message.isDraft
      ? null
      : await em.findOne(MessageRecipient, {
          messageId: message.id,
          recipientUserId: actorUserId,
          deletedAt: null,
        })
    if (!isSender && !recipient) {
      throw new Error('Access denied')
    }

    let confirmation = await em.findOne(MessageConfirmation, { messageId: message.id })
    if (!confirmation) {
      confirmation = em.create(MessageConfirmation, {
        messageId: message.id,
        tenantId,
        organizationId,
      })
    }

    confirmation.confirmed = input.confirmed
    confirmation.confirmedByUserId = actorUserId
    confirmation.confirmedAt = input.confirmed ? new Date() : null

    await em.persist(confirmation).flush()

    return {
      messageId: confirmation.messageId,
      confirmed: confirmation.confirmed,
      confirmedAt: confirmation.confirmedAt ? confirmation.confirmedAt.toISOString() : null,
      confirmedByUserId: confirmation.confirmedByUserId ?? null,
    }
  },
  async captureAfter(rawInput, _result, ctx) {
    const input = confirmMessageSchema.parse(rawInput)
    const tenantId = input.tenantId ?? ctx.auth?.tenantId ?? null
    if (!tenantId) return null
    const organizationId = input.organizationId ?? ctx.selectedOrganizationId ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const confirmation = await em.findOne(MessageConfirmation, { messageId: input.messageId })
    return {
      id: confirmation?.id ?? null,
      messageId: input.messageId,
      confirmed: confirmation?.confirmed ?? false,
      confirmedAt: toIso(confirmation?.confirmedAt),
      confirmedByUserId: confirmation?.confirmedByUserId ?? null,
      tenantId,
      organizationId,
    } satisfies ConfirmationSnapshot
  },
  async buildLog({ input, snapshots }) {
    const parsed = confirmMessageSchema.parse(input)
    return {
      actionLabel: parsed.confirmed ? 'Confirm message' : 'Unconfirm message',
      resourceKind: 'messages.message',
      resourceId: parsed.messageId,
      tenantId: parsed.tenantId ?? null,
      organizationId: parsed.organizationId ?? null,
      payload: {
        undo: {
          before: (snapshots.before as ConfirmationSnapshot | undefined) ?? null,
          after: (snapshots.after as ConfirmationSnapshot | undefined) ?? null,
        } satisfies UndoPayload<ConfirmationSnapshot>,
      },
      snapshotBefore: snapshots.before ?? null,
      snapshotAfter: snapshots.after ?? null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<UndoPayload<ConfirmationSnapshot>>(logEntry)
    const before = undo?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const existing = await em.findOne(MessageConfirmation, {
      messageId: before.messageId,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
    })
    if (!before.id) {
      if (existing) {
        em.remove(existing)
        await em.flush()
      }
      return
    }
    if (!existing) {
      em.persist(em.create(MessageConfirmation, {
        id: before.id,
        messageId: before.messageId,
        confirmed: before.confirmed,
        confirmedAt: toDate(before.confirmedAt),
        confirmedByUserId: before.confirmedByUserId,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
      }))
    } else {
      existing.confirmed = before.confirmed
      existing.confirmedAt = toDate(before.confirmedAt)
      existing.confirmedByUserId = before.confirmedByUserId
      existing.tenantId = before.tenantId
      existing.organizationId = before.organizationId
    }
    await em.flush()
  },
}

registerCommand(confirmMessageCommand)
