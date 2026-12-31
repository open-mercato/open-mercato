import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { applyResponseEnricherToRecord } from '@open-mercato/shared/lib/crud/enricher-runner'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { User } from '../../../auth/data/entities'
import { Message, MessageExternalParticipant, MessageObject, MessageRecipient } from '../../data/entities'
import { updateDraftSchema } from '../../data/validators'
import { buildResolvedMessageActions } from '../../lib/actions'
import { ensureChannelInboxRecipient } from '../../lib/channelInboxRecipient'
import { MESSAGE_OPTIMISTIC_LOCK_RESOURCE_KIND } from '../../lib/constants'
import { getMessageTypeOrDefault } from '../../lib/message-types-registry'
import {
  resolveMessageObjectPresentationWithVisibility,
  resolveMessageViewerFeatures,
} from '../../lib/objectPresentation'
import { attachOperationMetadataHeader } from '../../lib/operationMetadata'
import {
  buildValidationFieldErrors,
  canPostToChannelThread,
  canUseMessageEmailFeature,
  hasOrganizationAccess,
  refuseUnsupportedSchedule,
  resolveMessageContext,
  resolveMessageReadAccess,
} from '../../lib/routeHelpers'
import { isTechnicalSenderMessage, resolveTechnicalSenderMessageIds } from '../../lib/technicalSender'
import { validateMessageSender } from '../../lib/composeSenderDelegation'
import { getMessageAttachments } from '../../lib/attachments'
import { resolveUserFeatures, runMessageMutationGuardAfterSuccess, runMessageMutationGuards } from '../guards'
import {
  errorResponseSchema,
  messageDetailResponseSchema,
  okResponseSchema,
  updateDraftSchema as updateDraftOpenApiSchema,
} from '../openapi'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { getExternalEmailBudgetErrorResponse } from '../../lib/externalEmailBudget'
import { resolveDraftRouting } from '../../lib/externalParticipants'
import { getOutboundPolicyErrorResponse } from '../../lib/outboundPolicy'

const draftErrorResponseSchema = errorResponseSchema.extend({
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

export const metadata = {
  GET: { requireAuth: true },
  PATCH: { requireAuth: true, requireFeatures: ['messages.compose'] },
  DELETE: { requireAuth: true, requireFeatures: ['messages.view'] },
}

export async function GET(req: Request, { params }: { params: { id: string } }) {
  const { ctx, scope } = await resolveMessageContext(req, params.id)
  const em = ctx.container.resolve('em') as EntityManager
  const url = new URL(req.url)
  const skipMarkReadParam = url.searchParams.get('skipMarkRead')
  const skipMarkRead = skipMarkReadParam === '1'

  const message = await findOneWithDecryption(
    em,
    Message,
    {
      id: params.id,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )

  if (!message) {
    return Response.json({ error: 'Message not found' }, { status: 404 })
  }

  if (!hasOrganizationAccess(scope.organizationId, message.organizationId)) {
    return Response.json({ error: 'Access denied' }, { status: 403 })
  }

  const readAccess = await resolveMessageReadAccess(ctx, scope, message)
  if (!readAccess.canRead) {
    return Response.json({ error: 'Access denied' }, { status: 403 })
  }

  const { hasChannelThreadAccess } = readAccess
  const recipient = readAccess.recipient ?? (hasChannelThreadAccess && !readAccess.isSender
    ? await ensureChannelInboxRecipient(ctx.container, em, scope, params.id, skipMarkRead ? 'preview' : 'create')
    : null)
  const autoMarkRead = !skipMarkRead && recipient?.status === 'unread'
  const readAt = autoMarkRead ? new Date() : recipient?.readAt ?? null

  const objects = await em.find(MessageObject, { messageId: params.id })
  const grantedFeatures = await resolveMessageViewerFeatures(ctx.container, scope)
  const objectPreviews = await Promise.all(objects.map((item) => resolveMessageObjectPresentationWithVisibility(
    item, scope, ctx.container, grantedFeatures, { loadPreview: true, allowRecordAuthorization: !!ctx.auth && !ctx.auth.isApiKey },
  )))
  const visibleObjectIds = new Set(
    objects
      .filter((_, index) => objectPreviews[index]?.visible)
      .map((item) => item.id),
  )
  const allRecipients = await em.find(MessageRecipient, { messageId: params.id, deletedAt: null })

  const threadMessages = await findWithDecryption(
    em,
    Message,
    {
      threadId: message.threadId ?? message.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
      isDraft: false,
    },
    { orderBy: { sentAt: 'ASC' } },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const threadMessageIds = threadMessages.map((item) => item.id)
  const visibleRecipientRows = threadMessageIds.length > 0
    ? await em.find(MessageRecipient, {
      messageId: { $in: threadMessageIds },
      recipientUserId: scope.userId,
      deletedAt: null,
    })
    : []
  const visibleRecipientMessageIds = new Set(visibleRecipientRows.map((item) => item.messageId))
  // On a channel-linked thread the conversation IS the thread: the correspondent
  // is not a platform user, so filtering by participation would hide the inbound
  // messages and every other operator's answer, leaving the operator looking at
  // half a conversation (#5535).
  //
  // Internal notes are the exception: they are addressed to platform
  // participants, so they keep the participant rule even on a channel thread.
  // Same polarity as the direct-read gate above — an absent visibility is
  // internal by the messages module's own convention, so only an explicitly
  // public message is shown to a non-participant.
  const threadTechnicalSenderIds = await resolveTechnicalSenderMessageIds(
    ctx.container,
    em,
    scope,
    threadMessages.filter((threadMessage) => threadMessage.senderUserId === scope.userId),
  )
  const isThreadMessageParticipant = (threadMessage: { id: string; senderUserId?: string | null }) => (
    (threadMessage.senderUserId === scope.userId && !threadTechnicalSenderIds.has(threadMessage.id))
    || visibleRecipientMessageIds.has(threadMessage.id)
  )
  const actorVisibleThreadMessages = hasChannelThreadAccess
    ? threadMessages.filter((threadMessage) => (
      threadMessage.visibility === 'public' || isThreadMessageParticipant(threadMessage)
    ))
    : threadMessages.filter(isThreadMessageParticipant)

  const actorRecipientStatusByMessageId = new Map<string, string>()
  for (const row of visibleRecipientRows) {
    actorRecipientStatusByMessageId.set(row.messageId, row.status)
  }
  if (recipient) {
    actorRecipientStatusByMessageId.set(params.id, autoMarkRead ? 'read' : recipient.status)
  }
  const actorRecipientStatuses = Array.from(actorRecipientStatusByMessageId.values())
  const conversationArchived = actorRecipientStatuses.length > 0
    && actorRecipientStatuses.every((status) => status === 'archived')
  const conversationAllUnread = actorRecipientStatuses.length > 0
    && actorRecipientStatuses.every((status) => status === 'unread')

  const threadSenderIds = actorVisibleThreadMessages
    .map((threadMessage) => threadMessage.senderUserId)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)

  const threadSenders = threadSenderIds.length > 0
    ? (await findWithDecryption(
        em,
        User,
        { id: { $in: Array.from(new Set(threadSenderIds)) }, tenantId: scope.tenantId },
        undefined,
        { tenantId: scope.tenantId, organizationId: scope.organizationId }
      )).filter((user) => user.tenantId === undefined || user.tenantId === scope.tenantId)
    : []

  const threadSenderMap = new Map(threadSenders.map((user) => [user.id, user]))

  const rawSenderUser = await findOneWithDecryption(
    em,
    User,
    { id: message.senderUserId, tenantId: scope.tenantId },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId }
  )
  const senderUser = rawSenderUser && (rawSenderUser.tenantId === undefined || rawSenderUser.tenantId === scope.tenantId)
    ? rawSenderUser
    : null

  const senderName = typeof senderUser?.name === 'string' && senderUser.name.trim().length
    ? senderUser.name.trim()
    : null
  const senderEmail = senderUser?.email ?? null

  // Blind copies stay visible only to the sender and to that BCC recipient themselves.
  const visibleRecipients = allRecipients.filter(
    (item) => item.recipientType !== 'bcc' || readAccess.isSender || item.recipientUserId === scope.userId,
  )
  const recipientUserMap = new Map<string, User>(threadSenderMap)
  if (senderUser) {
    recipientUserMap.set(senderUser.id, senderUser)
  }
  const missingRecipientUserIds = Array.from(new Set(
    visibleRecipients
      .map((item) => item.recipientUserId)
      .filter((id) => typeof id === 'string' && id.length > 0 && !recipientUserMap.has(id)),
  ))
  if (missingRecipientUserIds.length > 0) {
    const recipientUsers = (await findWithDecryption(
      em,
      User,
      { id: { $in: missingRecipientUserIds }, tenantId: scope.tenantId },
      undefined,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )).filter((user) => user.tenantId === undefined || user.tenantId === scope.tenantId)
    for (const user of recipientUsers) {
      recipientUserMap.set(user.id, user)
    }
  }

  const messageType = getMessageTypeOrDefault(message.type)
  const resolvedActionData = buildResolvedMessageActions(message, objects, {
    visibleObjectIds,
    omitDisallowedMessageCommands: true,
  })

  if (autoMarkRead) {
    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    await commandBus.execute('messages.recipients.mark_read', {
      input: {
        messageId: params.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: scope.userId,
      },
      ctx: {
        container: ctx.container,
        auth: ctx.auth ?? null,
        organizationScope: null,
        selectedOrganizationId: scope.organizationId,
        organizationIds: scope.organizationId ? [scope.organizationId] : null,
        request: req,
      },
    })
  }

  const externalParticipants = await findWithDecryption(
    em,
    MessageExternalParticipant,
    {
      messageId: message.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
    },
    { orderBy: { createdAt: 'asc' } },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )

  const detail: Record<string, unknown> = {
    id: message.id,
    updatedAt: message.updatedAt ?? null,
    type: message.type,
    isDraft: message.isDraft,
    status: message.status,
    scheduledAt: message.scheduledAt ? message.scheduledAt.toISOString() : null,
    senderChannelId: readAccess.isSender ? message.senderChannelId ?? null : null,
    canEditDraft: message.isDraft && message.status !== 'releasing' && readAccess.isSender,
    canArchive: Boolean(recipient),
    isArchived: recipient?.status === 'archived',
    visibility: message.visibility,
    sourceEntityType: message.sourceEntityType,
    sourceEntityId: message.sourceEntityId,
    externalEmail: message.externalEmail,
    externalName: message.externalName,
    emailSendSeparately: message.emailSendSeparately ?? false,
    canResendFailed: readAccess.isSender && !message.isDraft,
    // Blind copies stay with the author: other thread viewers must not learn who was copied.
    externalParticipants: externalParticipants
      .filter((participant) => participant.role !== 'bcc' || readAccess.isSender)
      .map((participant) => ({
      id: participant.id,
      role: participant.role,
      email: participant.email,
      name: participant.name ?? null,
      deliveryStatus: participant.deliveryStatus ?? null,
      deliveryError: participant.deliveryError ?? null,
      sentAt: participant.sentAt ? participant.sentAt.toISOString() : null,
    })),
    typeDefinition: {
      labelKey: messageType.labelKey,
      icon: messageType.icon,
      color: messageType.color,
      allowReply: messageType.allowReply ?? true,
      allowForward: messageType.allowForward ?? true,
      ui: {
        listItemComponent: messageType.ui?.listItemComponent ?? null,
        contentComponent: messageType.ui?.contentComponent ?? null,
        actionsComponent: messageType.ui?.actionsComponent ?? null,
      },
    },
    threadId: message.threadId,
    parentMessageId: message.parentMessageId,
    senderUserId: message.senderUserId,
    senderName,
    senderEmail,
    subject: message.subject,
    body: message.body,
    bodyFormat: message.bodyFormat,
    priority: message.priority,
    sentAt: message.sentAt,
    actionData: resolvedActionData,
    actionTaken: message.actionTaken,
    actionTakenAt: message.actionTakenAt,
    actionTakenByUserId: message.actionTakenByUserId,
    // Blind copies stay visible only to the sender and to that BCC recipient themselves.
    recipients: visibleRecipients.map((item) => {
      const recipientUser = recipientUserMap.get(item.recipientUserId)
      const recipientEmail = typeof recipientUser?.email === 'string' && recipientUser.email.trim().length > 0
        ? recipientUser.email.trim()
        : null
      const recipientName = typeof recipientUser?.name === 'string' && recipientUser.name.trim().length > 0
        ? recipientUser.name.trim()
        : null
      return {
        userId: item.recipientUserId,
        email: recipientEmail,
        name: recipientName,
        type: item.recipientType,
        status: autoMarkRead && item.recipientUserId === scope.userId ? 'read' : item.status,
        readAt: autoMarkRead && item.recipientUserId === scope.userId ? readAt : item.readAt,
      }
    }),
    objects: objects.map((item, index) => ({
      id: item.id,
      entityModule: item.entityModule,
      entityType: item.entityType,
      entityId: item.entityId,
      actionRequired: item.actionRequired,
      actionType: item.actionType,
      actionLabel: item.actionLabel,
      snapshot: objectPreviews[index]?.snapshot ?? null,
      preview: objectPreviews[index]?.preview ?? null,
    })),
    thread: actorVisibleThreadMessages.map((threadMessage) => {
      const sender = threadSenderMap.get(threadMessage.senderUserId)
      const threadSenderName = typeof sender?.name === 'string' && sender.name.trim().length
        ? sender.name.trim()
        : null

      return {
        id: threadMessage.id,
        senderUserId: threadMessage.senderUserId,
        senderName: threadSenderName,
        senderEmail: sender?.email ?? null,
        externalName: threadMessage.externalName ?? null,
        externalEmail: threadMessage.externalEmail ?? null,
        sourceEntityType: threadMessage.sourceEntityType ?? null,
        body: threadMessage.body,
        bodyFormat: threadMessage.bodyFormat,
        sentAt: threadMessage.sentAt,
      }
    }),
    isRead: recipient ? (autoMarkRead || recipient.status !== 'unread') : true,
    conversationArchived,
    conversationAllUnread,
  }

  // Mirrors `enrichSingleRecord` in `shared/lib/crud/factory.ts`, which every
  // `makeCrudRoute` host gets for free: same `_meta` envelope, and no blanket
  // catch so a `critical: true` enricher still surfaces as an HTTP error.
  // Non-critical failures never escape the runner — it merges `fallback` and
  // records the id in `_meta.enricherErrors`.
  const enriched = await applyResponseEnricherToRecord(detail, 'messages.message', {
    organizationId: scope.organizationId ?? '',
    tenantId: scope.tenantId,
    userId: scope.userId,
    em,
    container: ctx.container,
    userFeatures: grantedFeatures,
  })

  if (enriched._meta.enrichedBy.length > 0 || enriched._meta.enricherErrors?.length) {
    return Response.json({ ...enriched.record, _meta: enriched._meta })
  }

  return Response.json(enriched.record)
}

export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  const { ctx, scope } = await resolveMessageContext(req, params.id)
  const rawBody = await req.text()
  const parsed = updateDraftSchema.safeParse(await readJsonSafe(rawBody || '{}'))
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return Response.json(
      {
        error: translate('messages.errors.invalidComposePayload', 'Invalid message payload'),
        details: parsed.error.issues,
        fieldErrors: buildValidationFieldErrors(parsed.error),
      },
      { status: 400 },
    )
  }
  const input = parsed.data
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const commandBus = ctx.container.resolve('commandBus') as CommandBus

  const message = await em.findOne(Message, {
    id: params.id,
    tenantId: scope.tenantId,
    deletedAt: null,
  })

  if (!message) {
    return Response.json({ error: 'Message not found' }, { status: 404 })
  }

  if (!hasOrganizationAccess(scope.organizationId, message.organizationId)) {
    return Response.json({ error: 'Access denied' }, { status: 403 })
  }

  if (
    message.senderUserId !== scope.userId
    || await isTechnicalSenderMessage(ctx.container, em, scope, message)
  ) {
    return Response.json({ error: 'Access denied' }, { status: 403 })
  }

  if (!message.isDraft) {
    return Response.json({ error: 'Only draft messages can be edited' }, { status: 409 })
  }

  if (input.scheduledAt) {
    const scheduleRefusal = await refuseUnsupportedSchedule(ctx.container, message.organizationId)
    if (scheduleRefusal) return scheduleRefusal
  }

  const finalVisibility = input.visibility !== undefined ? input.visibility : message.visibility
  const { senderChannelId } = resolveDraftRouting(message, input)
  if (input.isDraft === false && senderChannelId && !(await canUseMessageEmailFeature(ctx, scope))) {
    const { t } = await resolveTranslations()
    const error = t('messages.errors.senderUnavailable', 'Sending from your own mailbox is not available.')
    return Response.json({ error, fieldErrors: { senderChannelId: error } }, { status: 403 })
  }

  if (
    input.isDraft === false &&
    senderChannelId &&
    !(await canPostToChannelThread(ctx, scope, message.threadId ?? message.id))
  ) {
    const { t } = await resolveTranslations()
    return Response.json({ error: t('messages.errors.accessDenied', 'Access denied') }, { status: 403 })
  }
  if (senderChannelId && (input.isDraft === false || input.scheduledAt instanceof Date)) {
    const senderCheck = await validateMessageSender(
      ctx.container,
      { userId: scope.userId, tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
      {
        senderChannelId,
        visibility: finalVisibility,
        externalEmails: input.externalEmails
          ?? (input.externalEmail ? [input.externalEmail] : message.externalEmail ? [message.externalEmail] : []),
        attachmentIds: input.attachmentIds
          ?? (await getMessageAttachments(em, message.id, message.organizationId ?? null, message.tenantId)).map((attachment) => attachment.id),
        objects: input.objects,
      },
    )
    if (!senderCheck.ok) {
      return Response.json({ error: senderCheck.error, fieldErrors: senderCheck.fieldErrors }, { status: senderCheck.status })
    }
  }

  const guardResult = await runMessageMutationGuards(
    ctx.container,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      resourceKind: 'messages.message',
      resourceId: message.id,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: input as Record<string, unknown>,
    },
    resolveUserFeatures(ctx.auth),
  )
  if (!guardResult.ok) {
    return Response.json(
      guardResult.errorBody ?? { error: 'Operation blocked by guard' },
      { status: guardResult.errorStatus ?? 422 },
    )
  }

  try {
    // Reject stale draft edits/sends before mutating: compare the client's
    // expected version (extension header) against the loaded draft.
    enforceCommandOptimisticLock({
      resourceKind: MESSAGE_OPTIMISTIC_LOCK_RESOURCE_KIND,
      resourceId: message.id,
      current: message.updatedAt,
      request: req,
    })

    const { logEntry } = await commandBus.execute('messages.messages.update_draft', {
      input: {
        ...input,
        messageId: message.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: scope.userId,
      },
      ctx: {
        container: ctx.container,
        auth: ctx.auth ?? null,
        organizationScope: null,
        selectedOrganizationId: scope.organizationId,
        organizationIds: scope.organizationId ? [scope.organizationId] : null,
        request: req,
      },
    })

    const response = Response.json({ ok: true, id: message.id })
    attachOperationMetadataHeader(response, logEntry, {
      resourceKind: 'messages.message',
      resourceId: message.id,
    })
    await runMessageMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      resourceKind: 'messages.message',
      resourceId: message.id,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
    })
    return response
  } catch (error) {
    const budgetResponse = getExternalEmailBudgetErrorResponse(error)
    if (budgetResponse) return budgetResponse
    const policyResponse = getOutboundPolicyErrorResponse(error)
    if (policyResponse) return policyResponse
    if (isCrudHttpError(error)) {
      return Response.json(error.body, { status: error.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return Response.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    if (error instanceof Error) {
      if (error.message === 'Message type cannot be created by users') {
        return Response.json({ error: error.message }, { status: 400 })
      }
      if (['at least one recipient is required', 'subject is required', 'body is required'].includes(error.message)) {
        const { translate } = await resolveTranslations()
        return Response.json({ error: translate('messages.errors.invalidComposePayload', 'Invalid message payload') }, { status: 422 })
      }
      if (error.message === 'Only draft messages can be edited') {
        return Response.json({ error: error.message }, { status: 409 })
      }
      if (error.message === 'Access denied') {
        return Response.json({ error: error.message }, { status: 403 })
      }
    }
    throw error
  }

}

export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  const { ctx, scope } = await resolveMessageContext(req, params.id)
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const commandBus = ctx.container.resolve('commandBus') as CommandBus

  const message = await em.findOne(Message, {
    id: params.id,
    tenantId: scope.tenantId,
    deletedAt: null,
  })

  if (!message) {
    return Response.json({ error: 'Message not found' }, { status: 404 })
  }

  if (!hasOrganizationAccess(scope.organizationId, message.organizationId)) {
    return Response.json({ error: 'Access denied' }, { status: 403 })
  }

  const isSender = message.senderUserId === scope.userId
    && !(await isTechnicalSenderMessage(ctx.container, em, scope, message))
  // Only look the recipient row up when the actor is not the author and the message
  // has been sent: unsent drafts are author-only (#13912).
  const isRecipient = isSender || message.isDraft
    ? false
    : Boolean(
      (await findOneWithDecryption(
        em,
        MessageRecipient,
        {
          messageId: params.id,
          recipientUserId: scope.userId,
          deletedAt: null,
        },
        undefined,
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )) ?? (await ensureChannelInboxRecipient(ctx.container, em, scope, params.id)),
    )

  if (!isSender && !isRecipient) {
    return Response.json({ error: 'Access denied' }, { status: 403 })
  }

  const guardResult = await runMessageMutationGuards(
    ctx.container,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      resourceKind: 'messages.message',
      resourceId: params.id,
      operation: 'delete',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: null,
    },
    resolveUserFeatures(ctx.auth),
  )
  if (!guardResult.ok) {
    return Response.json(
      guardResult.errorBody ?? { error: 'Operation blocked by guard' },
      { status: guardResult.errorStatus ?? 422 },
    )
  }

  try {
    // Reject a stale delete before mutating: a tab that loaded an older version
    // of the message must refresh rather than silently delete a changed record.
    enforceCommandOptimisticLock({
      resourceKind: MESSAGE_OPTIMISTIC_LOCK_RESOURCE_KIND,
      resourceId: message.id,
      current: message.updatedAt,
      request: req,
    })

    const { logEntry } = await commandBus.execute('messages.messages.delete_for_actor', {
      input: {
        messageId: params.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: scope.userId,
      },
      ctx: {
        container: ctx.container,
        auth: ctx.auth ?? null,
        organizationScope: null,
        selectedOrganizationId: scope.organizationId,
        organizationIds: scope.organizationId ? [scope.organizationId] : null,
        request: req,
      },
    })

    const response = Response.json({ ok: true })
    attachOperationMetadataHeader(response, logEntry, {
      resourceKind: 'messages.message',
      resourceId: params.id,
    })
    await runMessageMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      resourceKind: 'messages.message',
      resourceId: params.id,
      operation: 'delete',
      requestMethod: req.method,
      requestHeaders: req.headers,
    })
    return response
  } catch (error) {
    if (isCrudHttpError(error)) {
      return Response.json(error.body, { status: error.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return Response.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    if (error instanceof Error && error.message === 'Access denied') {
      return Response.json({ error: 'Access denied' }, { status: 403 })
    }
    throw error
  }

}

export const openApi: OpenApiRouteDoc = {
  tag: 'Messages',
  methods: {
    GET: {
      summary: 'Get message detail',
      responses: [
        {
          status: 200,
          description: 'Message detail with actor-visible thread items only',
          schema: messageDetailResponseSchema,
        },
      ],
      errors: [
        { status: 403, description: 'Access denied', schema: errorResponseSchema },
        { status: 404, description: 'Message not found', schema: errorResponseSchema },
      ],
    },
    PATCH: {
      summary: 'Update or send a draft message',
      requestBody: { schema: updateDraftOpenApiSchema },
      responses: [
        { status: 200, description: 'Draft updated or accepted for sending', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid message payload', schema: errorResponseSchema },
        { status: 403, description: 'Access denied', schema: draftErrorResponseSchema },
        { status: 404, description: 'Message or sender mailbox not found', schema: draftErrorResponseSchema },
        { status: 400, description: 'Payload failed validation (e.g. scheduledAt in the past, too far ahead or not a whole minute)', schema: draftErrorResponseSchema },
        { status: 409, description: 'Draft is already sent, changed concurrently, or the sender mailbox is unavailable', schema: draftErrorResponseSchema },
        { status: 422, description: 'Sender mailbox or message payload is unavailable for delivery, or scheduledAt given while scheduling is unavailable', schema: draftErrorResponseSchema },
        { status: 429, description: 'External email rate or recipient budget exceeded', schema: errorResponseSchema },
        { status: 503, description: 'External email budget or mailbox delivery is temporarily unavailable', schema: draftErrorResponseSchema },
      ],
    },
    DELETE: {
      summary: 'Delete message for current sender/recipient context',
      responses: [
        { status: 200, description: 'Message deleted', schema: okResponseSchema },
      ],
      errors: [
        { status: 403, description: 'Access denied', schema: errorResponseSchema },
        { status: 404, description: 'Message not found', schema: errorResponseSchema },
        { status: 409, description: 'Message was modified concurrently (optimistic lock conflict)', schema: errorResponseSchema },
      ],
    },
  },
}
