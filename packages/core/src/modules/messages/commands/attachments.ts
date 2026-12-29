import { LockMode } from '@mikro-orm/core'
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
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { Message } from '../data/entities'
import { attachmentIdsPayloadSchema, unlinkAttachmentPayloadSchema } from '../data/validators'
import {
  deleteMessageAttachmentRows,
  enqueueMessageAttachmentSectionCleanup,
  linkAttachmentsToMessage,
} from '../lib/attachments'
import { resolveAttachmentLinkAccess } from '../lib/attachmentLinkAccess'
import { MESSAGE_ATTACHMENT_ENTITY_ID } from '../lib/constants'
import { isTechnicalSenderMessage } from '../lib/technicalSender'
import {
  ensureMessageReplayScope,
  getAttachmentIdsForMessage,
  isMessageSenderOwnerForReplay,
  messageReplayForbidden,
  normalizeMessageOwnerId,
  readOptionalString,
  resolveConsistentId,
  resolveConsistentOrganizationId,
  resolveMessageRedoInput,
  resolveMessageReplayActorUserId,
  resolveMessageReplayEm,
  type MessageScopeInput,
} from './shared'

const attachmentMutationScopeSchema = z.object({
  messageId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  userId: z.string().uuid(),
})

const linkDraftAttachmentsSchema = attachmentMutationScopeSchema.extend({
  attachmentIds: attachmentIdsPayloadSchema.shape.attachmentIds,
})

const unlinkDraftAttachmentsSchema = attachmentMutationScopeSchema.extend({
  attachmentIds: z.array(z.string().uuid()).min(1).max(100),
})

type AttachmentState = { attachmentIds: string[] }

type LinkDraftAttachmentsInput = z.infer<typeof linkDraftAttachmentsSchema>
type UnlinkDraftAttachmentsInput = z.infer<typeof unlinkDraftAttachmentsSchema>

async function requireEditableDraftMessage(
  container: SoftResolver,
  em: EntityManager,
  { tenantId, organizationId, userId }: MessageScopeInput,
  messageId: string,
  lock = false,
) {
  const message = await findOneWithDecryption(
    em,
    Message,
    { id: messageId, tenantId, organizationId, deletedAt: null },
    lock ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : undefined,
    { tenantId, organizationId },
  )
  if (!message) {
    const { t } = await resolveTranslations()
    throw new CrudHttpError(404, { error: t('api.errors.notFound', 'Not found') })
  }
  if (
    message.senderUserId !== userId
    || await isTechnicalSenderMessage(container, em, { tenantId, organizationId }, message)
  ) {
    const { t } = await resolveTranslations()
    throw new CrudHttpError(403, { error: t('messages.errors.accessDenied', 'Access denied') })
  }
  if (!message.isDraft) {
    const { t } = await resolveTranslations()
    throw new CrudHttpError(409, { error: t('messages.errors.attachmentsDraftOnly', 'Attachments can only be modified on drafts') })
  }
  return message
}

async function evaluateDraftAttachmentReplayAccess(params: {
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

  const redoInput = resolveMessageRedoInput(operation, input, logEntry)
  if (operation === 'redo') {
    if (!redoInput) return false
    if (normalizeMessageOwnerId(readOptionalString(redoInput.userId)) !== normalizedActorUserId) return false
  }

  const messageIdRes = resolveConsistentId([
    readOptionalString(redoInput?.messageId),
    logEntry.resourceId,
  ])
  if (!messageIdRes.ok || !messageIdRes.value) return false

  const initialTenantRes = resolveConsistentId([
    readOptionalString(redoInput?.tenantId),
    logEntry.tenantId,
  ])
  if (!initialTenantRes.ok || !initialTenantRes.value) return false

  const message = await em.findOne(Message, {
    id: messageIdRes.value,
    tenantId: initialTenantRes.value,
    deletedAt: null,
  })
  if (!message || !message.isDraft) return false

  const tenantRes = resolveConsistentId([initialTenantRes.value, message.tenantId])
  const redoOrgId = redoInput && 'organizationId' in redoInput
    ? (redoInput.organizationId === null ? null : readOptionalString(redoInput.organizationId))
    : undefined
  const orgRes = resolveConsistentOrganizationId([
    redoOrgId,
    logEntry.organizationId,
    message.organizationId ?? null,
  ])
  if (!tenantRes.ok || !tenantRes.value || !orgRes.ok) return false
  if (!ensureMessageReplayScope(ctx, tenantRes.value, orgRes.value)) return false

  return isMessageSenderOwnerForReplay(
    ctx,
    em,
    { tenantId: tenantRes.value, organizationId: orgRes.value },
    message,
    actorUserId,
  )
}

const authorizeDraftAttachmentReplay = async (args: CommandReplayAuthorizationArgs<unknown>): Promise<void> => {
  const allowed = await evaluateDraftAttachmentReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) throw await messageReplayForbidden()
}

const canReplayDraftAttachments: CommandReplayCanReplayCheck = async ({ operation, ctx, logEntry, em }) => {
  try {
    return await evaluateDraftAttachmentReplayAccess({ operation, ctx, logEntry, em })
  } catch (err) {
    if (isCrudHttpError(err)) return false
    throw err
  }
}

const draftAttachmentReplayAuthorization = {
  features: ['messages.attach_files'] as const,
  canReplay: canReplayDraftAttachments,
} as const

const linkDraftAttachmentsCommand: CommandHandler<unknown, { ok: true }> = {
  id: 'messages.attachments.link_to_draft',
  replayAuthorization: draftAttachmentReplayAuthorization,
  authorizeReplay: authorizeDraftAttachmentReplay,
  async prepare(rawInput, ctx) {
    const input = linkDraftAttachmentsSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await requireEditableDraftMessage(ctx.container, em, input, input.messageId)
    return {
      before: {
        attachmentIds: await getAttachmentIdsForMessage(em, message.id, {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        }),
      } satisfies AttachmentState,
    }
  },
  async execute(rawInput, ctx) {
    const input = linkDraftAttachmentsSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (tx) => {
      await requireEditableDraftMessage(ctx.container, tx, input, input.messageId, true)
      await linkAttachmentsToMessage(
        tx,
        input.messageId,
        input.attachmentIds,
        input.organizationId,
        input.tenantId,
        resolveAttachmentLinkAccess(ctx),
      )
    })
    return { ok: true }
  },
  async captureAfter(rawInput, _result, ctx) {
    const input = linkDraftAttachmentsSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return {
      attachmentIds: await getAttachmentIdsForMessage(em, input.messageId, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      }),
    } satisfies AttachmentState
  },
  buildLog: async ({ input, snapshots }) => {
    const parsed = linkDraftAttachmentsSchema.parse(input)
    return {
      actionLabel: 'Link message draft attachments',
      resourceKind: 'messages.message',
      resourceId: parsed.messageId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      payload: {
        undo: {
          before: (snapshots.before as AttachmentState | undefined) ?? null,
          after: (snapshots.after as AttachmentState | undefined) ?? null,
        },
      },
      snapshotBefore: snapshots.before ?? null,
      snapshotAfter: snapshots.after ?? null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<{ before?: AttachmentState | null }>(logEntry)
    const before = undo?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const messageId = logEntry?.resourceId as string | null
    const tenantId = logEntry?.tenantId as string | null
    const organizationId = (logEntry?.organizationId as string | null) ?? null
    if (!messageId || !tenantId) return
    const { Attachment } = await import('@open-mercato/core/modules/attachments/data/entities')
    const deleted = await deleteMessageAttachmentRows(em, {
      messageId,
      tenantId,
      organizationId,
      excludeIds: before.attachmentIds,
    })
    if (before.attachmentIds.length > 0) {
      const attachments = await em.find(Attachment, {
        id: { $in: before.attachmentIds },
        entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
        recordId: messageId,
        tenantId,
        organizationId,
      })
      for (const attachment of attachments) {
        attachment.entityId = MESSAGE_ATTACHMENT_ENTITY_ID
        attachment.recordId = messageId
      }
    }
    await em.flush()
    await enqueueMessageAttachmentSectionCleanup(deleted)
  },
}

const unlinkDraftAttachmentsCommand: CommandHandler<unknown, { ok: true }> = {
  id: 'messages.attachments.unlink_from_draft',
  replayAuthorization: draftAttachmentReplayAuthorization,
  authorizeReplay: authorizeDraftAttachmentReplay,
  async prepare(rawInput, ctx) {
    const input = unlinkDraftAttachmentsSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await requireEditableDraftMessage(ctx.container, em, input, input.messageId)
    return {
      before: {
        attachmentIds: await getAttachmentIdsForMessage(em, message.id, {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        }),
      } satisfies AttachmentState,
    }
  },
  async execute(rawInput, ctx) {
    const input = unlinkDraftAttachmentsSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const deleted = await em.transactional(async (tx) => {
      await requireEditableDraftMessage(ctx.container, tx, input, input.messageId, true)
      return deleteMessageAttachmentRows(tx, {
        messageId: input.messageId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        includeIds: input.attachmentIds,
      })
    })
    await enqueueMessageAttachmentSectionCleanup(deleted)
    return { ok: true }
  },
  async captureAfter(rawInput, _result, ctx) {
    const input = unlinkDraftAttachmentsSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return {
      attachmentIds: await getAttachmentIdsForMessage(em, input.messageId, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      }),
    } satisfies AttachmentState
  },
  buildLog: async ({ input, snapshots }) => {
    const parsed = unlinkDraftAttachmentsSchema.parse(input)
    return {
      actionLabel: 'Unlink message draft attachments',
      resourceKind: 'messages.message',
      resourceId: parsed.messageId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      payload: {
        undo: {
          before: (snapshots.before as AttachmentState | undefined) ?? null,
          after: (snapshots.after as AttachmentState | undefined) ?? null,
        },
      },
      snapshotBefore: snapshots.before ?? null,
      snapshotAfter: snapshots.after ?? null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<{ before?: AttachmentState | null }>(logEntry)
    const before = undo?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const messageId = logEntry?.resourceId as string | null
    const tenantId = logEntry?.tenantId as string | null
    const organizationId = (logEntry?.organizationId as string | null) ?? null
    if (!messageId || !tenantId) return
    const { Attachment } = await import('@open-mercato/core/modules/attachments/data/entities')
    const deleted = await deleteMessageAttachmentRows(em, {
      messageId,
      tenantId,
      organizationId,
      excludeIds: before.attachmentIds,
    })
    if (before.attachmentIds.length > 0) {
      const attachments = await em.find(Attachment, {
        id: { $in: before.attachmentIds },
        entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
        recordId: messageId,
        tenantId,
        organizationId,
      })
      for (const attachment of attachments) {
        attachment.entityId = MESSAGE_ATTACHMENT_ENTITY_ID
        attachment.recordId = messageId
      }
    }
    await em.flush()
    await enqueueMessageAttachmentSectionCleanup(deleted)
  },
}

export function parseUnlinkAttachmentIds(rawInput: unknown): string[] {
  const input = unlinkAttachmentPayloadSchema.parse(rawInput)
  return input.attachmentIds ?? (input.attachmentId ? [input.attachmentId] : [])
}

registerCommand(linkDraftAttachmentsCommand)
registerCommand(unlinkDraftAttachmentsCommand)
