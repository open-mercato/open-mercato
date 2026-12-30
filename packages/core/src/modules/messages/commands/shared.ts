import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  CommandReplayOperation,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import type { ReplayRbacService } from '@open-mercato/shared/lib/commands/replay-authorization'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { conflict, CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Message, MessageExternalParticipant, MessageObject, MessageRecipient, type MessageActionData, type MessageStatus, type RecipientStatus } from '../data/entities'
import { MESSAGE_ATTACHMENT_ENTITY_ID } from '../lib/constants'
import { SEND_AS_USER_SOURCE_ENTITY_TYPE } from '../lib/messageSourceEntityTypes'
import { isAttachmentsModuleAvailable } from '../lib/optionalModules'
import { isTechnicalSenderMessage, type TechnicalSenderMessageLike } from '../lib/technicalSender'
import {
  deleteMessageAttachmentRows,
  enqueueMessageAttachmentSectionCleanup,
  type DeletedMessageAttachmentRows,
} from '../lib/attachments'

export type MessageCommandExecuteResult = {
  id: string
  externalEmail: string | null
  recipientUserIds: string[]
}

export type MessageScopeInput = {
  tenantId: string
  organizationId: string | null
  userId: string
}

export type MessageRecipientSnapshot = {
  id: string
  messageId: string
  recipientUserId: string
  recipientType: 'to' | 'cc' | 'bcc'
  status: RecipientStatus
  readAt: string | null
  archivedAt: string | null
  deletedAt: string | null
}

export type MessageObjectSnapshot = {
  id: string
  messageId: string
  entityModule: string
  entityType: string
  entityId: string
  actionRequired: boolean
  actionType: string | null
  actionLabel: string | null
  entitySnapshot: Record<string, unknown> | null
}

export type MessageSnapshot = {
  id: string
  type: string
  visibility: 'public' | 'internal' | null
  sourceEntityType: string | null
  sourceEntityId: string | null
  externalEmail: string | null
  externalName: string | null
  threadId: string | null
  parentMessageId: string | null
  senderUserId: string
  subject: string
  body: string
  bodyFormat: 'text' | 'markdown'
  priority: 'low' | 'normal' | 'high' | 'urgent'
  status: MessageStatus
  isDraft: boolean
  sentAt: string | null
  scheduledAt?: string | null
  actionData: MessageActionData | null
  actionResult: Record<string, unknown> | null
  actionTaken: string | null
  actionTakenByUserId: string | null
  actionTakenAt: string | null
  sendViaEmail: boolean
  tenantId: string
  organizationId: string | null
  deletedAt: string | null
}

export type MessageAggregateSnapshot = {
  message: MessageSnapshot
  draftDelivery?: {
    senderChannelId: string | null
    emailSendSeparately: boolean
    participants: Pick<MessageExternalParticipant, 'id' | 'role' | 'email' | 'name'>[]
  }
  recipients: MessageRecipientSnapshot[]
  objects: MessageObjectSnapshot[]
  attachmentIds: string[]
}

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null
  return new Date(value)
}

function hasOrganizationAccess(scopeOrganizationId: string | null, messageOrganizationId: string | null | undefined): boolean {
  if (scopeOrganizationId) {
    return messageOrganizationId === scopeOrganizationId
  }
  return messageOrganizationId == null
}

export function assertOrganizationAccess(scope: MessageScopeInput, message: Message): void {
  if (!hasOrganizationAccess(scope.organizationId, message.organizationId)) {
    throw new Error('Access denied')
  }
}

export async function getAttachmentIdsForMessage(
  em: EntityManager,
  messageId: string,
  scope: { tenantId: string; organizationId: string | null },
): Promise<string[]> {
  if (!(await isAttachmentsModuleAvailable(em))) return []
  const { Attachment } = await import('@open-mercato/core/modules/attachments/data/entities')
  const attachments = await em.find(Attachment, {
    entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
    recordId: messageId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  return attachments.map((item) => item.id)
}

export async function loadMessageAggregateSnapshot(
  em: EntityManager,
  messageId: string,
  scope?: { tenantId: string; organizationId: string | null },
): Promise<MessageAggregateSnapshot | null> {
  const where: Record<string, unknown> = { id: messageId }
  if (scope) {
    where.tenantId = scope.tenantId
    where.organizationId = scope.organizationId
  }
  const message = scope
    ? await findOneWithDecryption(em, Message, where, undefined, scope)
    : await em.findOne(Message, where)
  if (!message) return null
  const draftDelivery = scope && message.isDraft ? {
    senderChannelId: message.senderChannelId ?? null,
    emailSendSeparately: message.emailSendSeparately ?? false,
    participants: (await findWithDecryption(
      em,
      MessageExternalParticipant,
      { messageId, ...scope },
      { orderBy: { createdAt: 'asc' } },
      scope,
    )).map(({ id, role, email, name }) => ({ id, role, email, name: name ?? null })),
  } : undefined
  const recipients = await em.find(MessageRecipient, { messageId })
  const objects = await em.find(MessageObject, { messageId })
  const attachmentIds = await getAttachmentIdsForMessage(em, messageId, {
    tenantId: message.tenantId,
    organizationId: message.organizationId ?? null,
  })

  return {
    message: {
      id: message.id,
      type: message.type,
      visibility: message.visibility ?? null,
      sourceEntityType: message.sourceEntityType ?? null,
      sourceEntityId: message.sourceEntityId ?? null,
      externalEmail: message.externalEmail ?? null,
      externalName: message.externalName ?? null,
      threadId: message.threadId ?? null,
      parentMessageId: message.parentMessageId ?? null,
      senderUserId: message.senderUserId,
      subject: message.subject,
      body: message.body,
      bodyFormat: message.bodyFormat,
      priority: message.priority,
      status: message.status,
      isDraft: message.isDraft,
      sentAt: toIso(message.sentAt),
      scheduledAt: toIso(message.scheduledAt),
      actionData: (message.actionData as MessageActionData | null) ?? null,
      actionResult: message.actionResult ?? null,
      actionTaken: message.actionTaken ?? null,
      actionTakenByUserId: message.actionTakenByUserId ?? null,
      actionTakenAt: toIso(message.actionTakenAt),
      sendViaEmail: message.sendViaEmail,
      tenantId: message.tenantId,
      organizationId: message.organizationId ?? null,
      deletedAt: toIso(message.deletedAt),
    },
    ...(draftDelivery ? { draftDelivery } : {}),
    recipients: recipients.map((item) => ({
      id: item.id,
      messageId: item.messageId,
      recipientUserId: item.recipientUserId,
      recipientType: item.recipientType,
      status: item.status,
      readAt: toIso(item.readAt),
      archivedAt: toIso(item.archivedAt),
      deletedAt: toIso(item.deletedAt),
    })),
    objects: objects.map((item) => ({
      id: item.id,
      messageId: item.messageId,
      entityModule: item.entityModule,
      entityType: item.entityType,
      entityId: item.entityId,
      actionRequired: item.actionRequired,
      actionType: item.actionType ?? null,
      actionLabel: item.actionLabel ?? null,
      entitySnapshot: item.entitySnapshot ?? null,
    })),
    attachmentIds,
  }
}

export async function restoreMessageAggregateSnapshot(
  em: EntityManager,
  snapshot: MessageAggregateSnapshot,
): Promise<void> {
  let deletedAttachments: DeletedMessageAttachmentRows | null = null
  await withAtomicFlush(em, [async () => {
    // Resolve every read before mutating: a query issued between a scalar
    // mutation and the flush can silently reset the Unit of Work (SPEC-018
    // Problem 1). withAtomicFlush flushes once at the end, so ordering is ours.
    const AttachmentEntity = (await isAttachmentsModuleAvailable(em))
      ? (await import('@open-mercato/core/modules/attachments/data/entities')).Attachment
      : null
    const scope = { tenantId: snapshot.message.tenantId, organizationId: snapshot.message.organizationId }
    const where = { id: snapshot.message.id, ...scope }
    const existingMessage = snapshot.message.isDraft
      ? await findOneWithDecryption(em, Message, where, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
      : await em.findOne(Message, where)
    if (snapshot.message.isDraft && existingMessage?.sourceEntityType === SEND_AS_USER_SOURCE_ENTITY_TYPE && !existingMessage.isDraft) {
      throw new Error('[internal] Undo cannot reopen a draft sent through a mailbox')
    }
    const delivery = snapshot.draftDelivery
    if (snapshot.message.isDraft && (
      existingMessage?.status === 'releasing'
      || (snapshot.message.status === 'scheduled' && existingMessage && !existingMessage.isDraft)
      || (!delivery && (snapshot.message.visibility === 'public' || snapshot.message.externalEmail || existingMessage?.externalEmail || existingMessage?.senderChannelId))
    )) {
      const { translate } = await resolveTranslations()
      throw conflict(translate('messages.errors.terminalActionNotUndoable', 'This action cannot be undone.'))
    }
    const existingRecipients = await em.find(MessageRecipient, { messageId: snapshot.message.id })
    const existingObjects = await em.find(MessageObject, { messageId: snapshot.message.id })
    const attachmentsToRelink = AttachmentEntity && snapshot.attachmentIds.length > 0
      ? await em.find(AttachmentEntity, {
          id: { $in: snapshot.attachmentIds },
          entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
          recordId: snapshot.message.id,
          tenantId: snapshot.message.tenantId,
          organizationId: snapshot.message.organizationId,
        })
      : []

    deletedAttachments = await deleteMessageAttachmentRows(em, {
      messageId: snapshot.message.id,
      tenantId: snapshot.message.tenantId,
      organizationId: snapshot.message.organizationId,
      excludeIds: snapshot.attachmentIds,
    })
    if (delivery) {
      const participantScope = { messageId: snapshot.message.id, ...scope }
      await em.nativeDelete(MessageExternalParticipant, participantScope)
      for (const participant of delivery.participants) {
        em.persist(em.create(MessageExternalParticipant, {
          ...participantScope,
          id: participant.id,
          role: participant.role,
          email: participant.email,
          name: participant.name ?? null,
          emailHash: hashForLookup(participant.email),
          deliveryStatus: null,
        }))
      }
    }
    if (!existingMessage) {
      const created = em.create(Message, {
        senderChannelId: delivery?.senderChannelId,
        emailSendSeparately: delivery?.emailSendSeparately ?? false,
        id: snapshot.message.id,
        type: snapshot.message.type,
        visibility: snapshot.message.visibility,
        sourceEntityType: snapshot.message.sourceEntityType,
        sourceEntityId: snapshot.message.sourceEntityId,
        externalEmail: snapshot.message.externalEmail,
        externalName: snapshot.message.externalName,
        threadId: snapshot.message.threadId,
        parentMessageId: snapshot.message.parentMessageId,
        senderUserId: snapshot.message.senderUserId,
        subject: snapshot.message.subject,
        body: snapshot.message.body,
        bodyFormat: snapshot.message.bodyFormat,
        priority: snapshot.message.priority,
        status: snapshot.message.status,
        isDraft: snapshot.message.isDraft,
        sentAt: toDate(snapshot.message.sentAt),
        scheduledAt: toDate(snapshot.message.scheduledAt),
        actionData: snapshot.message.actionData as MessageActionData,
        actionResult: snapshot.message.actionResult,
        actionTaken: snapshot.message.actionTaken,
        actionTakenByUserId: snapshot.message.actionTakenByUserId,
        actionTakenAt: toDate(snapshot.message.actionTakenAt),
        sendViaEmail: snapshot.message.sendViaEmail,
        tenantId: snapshot.message.tenantId,
        organizationId: snapshot.message.organizationId,
        deletedAt: toDate(snapshot.message.deletedAt),
      })
      em.persist(created)
    } else {
      existingMessage.type = snapshot.message.type
      existingMessage.visibility = snapshot.message.visibility
      existingMessage.sourceEntityType = snapshot.message.sourceEntityType
      existingMessage.sourceEntityId = snapshot.message.sourceEntityId
      existingMessage.externalEmail = snapshot.message.externalEmail
      existingMessage.externalEmailHash = snapshot.message.externalEmail ? hashForLookup(snapshot.message.externalEmail) : null
      if (delivery) {
        existingMessage.senderChannelId = delivery.senderChannelId
        existingMessage.emailSendSeparately = delivery.emailSendSeparately
      }
      existingMessage.externalName = snapshot.message.externalName
      existingMessage.threadId = snapshot.message.threadId
      existingMessage.parentMessageId = snapshot.message.parentMessageId
      existingMessage.senderUserId = snapshot.message.senderUserId
      existingMessage.subject = snapshot.message.subject
      existingMessage.body = snapshot.message.body
      existingMessage.bodyFormat = snapshot.message.bodyFormat
      existingMessage.priority = snapshot.message.priority
      existingMessage.status = snapshot.message.status
      existingMessage.isDraft = snapshot.message.isDraft
      existingMessage.sentAt = toDate(snapshot.message.sentAt)
      existingMessage.scheduledAt = toDate(snapshot.message.scheduledAt)
      existingMessage.actionData = snapshot.message.actionData as MessageActionData
      existingMessage.actionResult = snapshot.message.actionResult
      existingMessage.actionTaken = snapshot.message.actionTaken
      existingMessage.actionTakenByUserId = snapshot.message.actionTakenByUserId
      existingMessage.actionTakenAt = toDate(snapshot.message.actionTakenAt)
      existingMessage.sendViaEmail = snapshot.message.sendViaEmail
      existingMessage.tenantId = snapshot.message.tenantId
      existingMessage.organizationId = snapshot.message.organizationId
      existingMessage.deletedAt = toDate(snapshot.message.deletedAt)
    }

    const recipientById = new Map(existingRecipients.map((item) => [item.id, item]))
    const snapshotRecipientIds = new Set(snapshot.recipients.map((item) => item.id))
    for (const current of existingRecipients) {
      if (!snapshotRecipientIds.has(current.id)) {
        em.remove(current)
      }
    }
    for (const recipient of snapshot.recipients) {
      const existing = recipientById.get(recipient.id)
      if (!existing) {
        em.persist(em.create(MessageRecipient, {
          id: recipient.id,
          messageId: recipient.messageId,
          recipientUserId: recipient.recipientUserId,
          recipientType: recipient.recipientType,
          status: recipient.status,
          readAt: toDate(recipient.readAt),
          archivedAt: toDate(recipient.archivedAt),
          deletedAt: toDate(recipient.deletedAt),
        }))
        continue
      }
      existing.messageId = recipient.messageId
      existing.recipientUserId = recipient.recipientUserId
      existing.recipientType = recipient.recipientType
      existing.status = recipient.status
      existing.readAt = toDate(recipient.readAt)
      existing.archivedAt = toDate(recipient.archivedAt)
      existing.deletedAt = toDate(recipient.deletedAt)
    }

    const objectById = new Map(existingObjects.map((item) => [item.id, item]))
    const snapshotObjectIds = new Set(snapshot.objects.map((item) => item.id))
    for (const current of existingObjects) {
      if (!snapshotObjectIds.has(current.id)) {
        em.remove(current)
      }
    }
    for (const object of snapshot.objects) {
      const existing = objectById.get(object.id)
      if (!existing) {
        em.persist(em.create(MessageObject, {
          id: object.id,
          messageId: object.messageId,
          entityModule: object.entityModule,
          entityType: object.entityType,
          entityId: object.entityId,
          actionRequired: object.actionRequired,
          actionType: object.actionType,
          actionLabel: object.actionLabel,
          entitySnapshot: object.entitySnapshot,
        }))
        continue
      }
      existing.messageId = object.messageId
      existing.entityModule = object.entityModule
      existing.entityType = object.entityType
      existing.entityId = object.entityId
      existing.actionRequired = object.actionRequired
      existing.actionType = object.actionType
      existing.actionLabel = object.actionLabel
      existing.entitySnapshot = object.entitySnapshot
    }

    for (const attachment of attachmentsToRelink) {
      attachment.entityId = MESSAGE_ATTACHMENT_ENTITY_ID
      attachment.recordId = snapshot.message.id
    }
  }], { transaction: true })
  if (deletedAttachments) await enqueueMessageAttachmentSectionCleanup(deletedAttachments)
}

export function buildCommandLogBase(
  actionLabel: string,
  resourceId: string,
  snapshot: { tenantId: string; organizationId: string | null },
) {
  return {
    actionLabel,
    resourceKind: 'messages.message',
    resourceId,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
  }
}

export function normalizeMessageOwnerId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

export function resolveMessageReplayActorUserId(ctx: CommandRuntimeContext): string | null {
  if (!ctx.auth || ctx.auth.isApiKey === true) return null
  if (typeof ctx.auth.sub !== 'string') return null
  const trimmed = ctx.auth.sub.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function resolveMessageReplayEm(
  ctx: CommandRuntimeContext,
  explicitEm?: unknown,
): EntityManager | null {
  if (explicitEm && typeof explicitEm === 'object') {
    return explicitEm as EntityManager
  }
  if (ctx.transactionalEm) return ctx.transactionalEm
  try {
    const resolved = tryResolve<EntityManager>(ctx.container, 'em')
    if (!resolved || typeof resolved !== 'object') return null
    return typeof resolved.fork === 'function' ? resolved.fork() : resolved
  } catch (error) {
    reportTelemetryError(error, { module: 'messages', code: 'messages.replay_em_unavailable' })
    return null
  }
}

export function asMessageRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

export function readOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function readNullableOrgField(rec: Record<string, unknown> | null): string | null | undefined {
  if (!rec || !('organizationId' in rec) || rec.organizationId === undefined) return undefined
  if (rec.organizationId === null) return null
  return readOptionalString(rec.organizationId)
}

export function readRedoInputFromLogEntry(
  logEntry: CommandUndoLogEntry | null | undefined,
): Record<string, unknown> | null {
  const payload = asMessageRecord(logEntry?.commandPayload)
  if (!payload) return null
  return asMessageRecord(payload.__redoInput)
}

export function resolveMessageRedoInput(
  operation: CommandReplayOperation,
  input: unknown,
  logEntry: CommandUndoLogEntry,
): Record<string, unknown> | null {
  if (operation !== 'redo') return null
  return asMessageRecord(input) ?? readRedoInputFromLogEntry(logEntry)
}

export function resolveConsistentId(
  values: readonly (string | null | undefined)[],
): { ok: true; value: string | null } | { ok: false } {
  let resolved: string | null = null
  for (const raw of values) {
    const normalized = readOptionalString(raw)
    if (!normalized) continue
    if (resolved !== null && resolved !== normalized) return { ok: false }
    resolved = normalized
  }
  return { ok: true, value: resolved }
}

export function resolveConsistentOrganizationId(
  values: readonly (string | null | undefined)[],
): { ok: true; value: string | null } | { ok: false } {
  let seen = false
  let resolved: string | null = null
  for (const raw of values) {
    if (raw === undefined) continue
    const normalized = raw === null ? null : readOptionalString(raw)
    if (seen && resolved !== normalized) return { ok: false }
    seen = true
    resolved = normalized
  }
  return { ok: true, value: resolved }
}

export function ensureMessageReplayScope(
  ctx: CommandRuntimeContext,
  tenantId: string | null,
  organizationId: string | null,
): boolean {
  if (!tenantId) return false
  try {
    ensureTenantScope(ctx, tenantId)
  } catch {
    return false
  }
  if (organizationId !== null) {
    try {
      ensureOrganizationScope(ctx, organizationId)
      return true
    } catch {
      return false
    }
  }
  if (ctx.auth?.isSuperAdmin === true) return true
  if (ctx.organizationScope) {
    return ctx.organizationScope.allowedIds === null
  }
  const currentOrg = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  return currentOrg === null
}

export async function hasLiveMessagesEmailFeature(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  userId: string,
  scope: { tenantId: string; organizationId: string | null },
): Promise<boolean> {
  if (!userId || !scope.tenantId) return false
  try {
    const rbac = tryResolve<ReplayRbacService>(ctx.container, 'rbacService')
    if (!rbac || typeof rbac !== 'object') return false
    if (scope.organizationId === null) {
      if (typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function') {
        const access = await rbac.resolveFeatureOrganizationAccessWithEntityManager(
          em,
          userId,
          ['messages.email'],
          { tenantId: scope.tenantId },
        )
        return access?.unrestricted === true
      }
      if (typeof rbac.resolveFeatureOrganizationAccess === 'function') {
        const access = await rbac.resolveFeatureOrganizationAccess(
          userId,
          ['messages.email'],
          { tenantId: scope.tenantId },
        )
        return access?.unrestricted === true
      }
    }
    if (typeof rbac.userHasAllFeaturesWithEntityManager === 'function') {
      return await rbac.userHasAllFeaturesWithEntityManager(em, userId, ['messages.email'], scope)
    }
    if (typeof rbac.userHasAllFeatures === 'function') {
      return await rbac.userHasAllFeatures(userId, ['messages.email'], scope)
    }
    return false
  } catch (error) {
    reportTelemetryError(error, {
      module: 'messages',
      code: 'messages.replay_email_feature_check_failed',
    })
    return false
  }
}

export async function isMessageSenderOwnerForReplay(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string | null },
  message: TechnicalSenderMessageLike,
  actorUserId: string,
): Promise<boolean> {
  const normalizedActorId = normalizeMessageOwnerId(actorUserId)
  if (!normalizedActorId || normalizeMessageOwnerId(message.senderUserId) !== normalizedActorId) return false
  if (await isTechnicalSenderMessage(ctx.container, em, scope, message)) return false
  return true
}

export async function messageReplayForbidden(): Promise<CrudHttpError> {
  const fallback = 'Access denied'
  try {
    const { translate } = await resolveTranslations()
    return forbidden(translate('messages.errors.accessDenied', fallback))
  } catch (error) {
    reportTelemetryError(error, {
      module: 'messages',
      code: 'messages.replay_error_translation_failed',
    })
    return forbidden(fallback)
  }
}
