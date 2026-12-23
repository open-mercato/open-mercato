import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { parseUnlinkAttachmentIds } from '../../../commands/attachments'
import { Message, MessageRecipient } from '../../../data/entities'
import { attachmentIdsPayloadSchema, unlinkAttachmentPayloadSchema } from '../../../data/validators'
import { getMessageAttachments, linkAttachmentsToMessage } from '../../../lib/attachments'
import { isAttachmentsModuleAvailable } from '../../../lib/optionalModules'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { attachOperationMetadataHeader } from '../../../lib/operationMetadata'
import { hasChannelThreadReadAccess, resolveMessageContext } from '../../../lib/routeHelpers'
import { isTechnicalSenderMessage } from '../../../lib/technicalSender'
import { resolveUserFeatures, runMessageMutationGuardAfterSuccess, runMessageMutationGuards } from '../../guards'
import {
  attachmentIdsPayloadSchema as attachmentIdsOpenApiSchema,
  errorResponseSchema,
  messageAttachmentResponseSchema,
  okResponseSchema,
  unlinkAttachmentPayloadSchema as unlinkAttachmentOpenApiSchema,
} from '../../openapi'

export const metadata = {
  GET: { requireAuth: true },
  POST: { requireAuth: true, requireFeatures: ['messages.attach_files'] },
  DELETE: { requireAuth: true, requireFeatures: ['messages.attach_files'] },
}

async function attachmentsUnavailableResponse(): Promise<Response> {
  const { t } = await resolveTranslations()
  return Response.json(
    { error: t('messages.errors.attachmentsUnavailable', 'Attachments are not available.') },
    { status: 404 },
  )
}

function hasOrganizationAccess(scopeOrganizationId: string | null, messageOrganizationId: string | null | undefined): boolean {
  if (scopeOrganizationId) {
    return messageOrganizationId === scopeOrganizationId
  }
  return messageOrganizationId == null
}

export async function GET(req: Request, { params }: { params: { id: string } }) {
  const { ctx, scope } = await resolveMessageContext(req, params.id)
  const em = ctx.container.resolve('em') as EntityManager
  if (!(await isAttachmentsModuleAvailable(em))) return attachmentsUnavailableResponse()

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

  const isAuthor = message.senderUserId === scope.userId
    && !(await isTechnicalSenderMessage(ctx.container, em, scope, message))
  if (message.isDraft) {
    if (!isAuthor) {
      return Response.json({ error: 'Access denied' }, { status: 403 })
    }
  } else {
    const recipient = await em.findOne(MessageRecipient, {
      messageId: params.id,
      recipientUserId: scope.userId,
      deletedAt: null,
    })

    // Same widening as the detail read (#6354): an operator who may open an
    // inbound channel message must also see what it carries. Only an explicitly
    // public message is opened this way, so another operator's internal note on
    // the same thread stays participant-only.
    const isParticipant = isAuthor || Boolean(recipient)
    if (!isParticipant) {
      const mayReadViaChannel = message.visibility === 'public'
        && await hasChannelThreadReadAccess(ctx, scope, message)
      if (!mayReadViaChannel) {
        return Response.json({ error: 'Access denied' }, { status: 403 })
      }
    }
  }

  const attachments = await getMessageAttachments(
    em,
    params.id,
    scope.organizationId,
    scope.tenantId
  )

  return Response.json({ attachments })
}

export async function POST(req: Request, { params }: { params: { id: string } }) {
  const { ctx, scope } = await resolveMessageContext(req, params.id)
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  if (!(await isAttachmentsModuleAvailable(em))) return attachmentsUnavailableResponse()
  const body = await req.json().catch(() => ({}))
  const input = attachmentIdsPayloadSchema.parse(body)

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
    return Response.json({ error: 'Attachments can only be modified on drafts' }, { status: 409 })
  }

  const commandBus = ctx.container.resolve('commandBus') as CommandBus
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
  const { logEntry } = await commandBus.execute('messages.attachments.link_to_draft', {
    input: {
      messageId: message.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      attachmentIds: input.attachmentIds,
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
    resourceId: message.id,
    operation: 'update',
    requestMethod: req.method,
    requestHeaders: req.headers,
  })
  return response
}

export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  const { ctx, scope } = await resolveMessageContext(req, params.id)
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  if (!(await isAttachmentsModuleAvailable(em))) return attachmentsUnavailableResponse()
  const body = await req.json().catch(() => ({}))
  const input = unlinkAttachmentPayloadSchema.parse(body)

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
    return Response.json({ error: 'Attachments can only be modified on drafts' }, { status: 409 })
  }

  const commandBus = ctx.container.resolve('commandBus') as CommandBus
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
  const { logEntry } = await commandBus.execute('messages.attachments.unlink_from_draft', {
    input: {
      messageId: message.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      attachmentIds: parseUnlinkAttachmentIds(input),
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
    resourceId: message.id,
    operation: 'update',
    requestMethod: req.method,
    requestHeaders: req.headers,
  })
  return response
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Messages',
  methods: {
    GET: {
      summary: 'List message attachments',
      responses: [
        { status: 200, description: 'Attachments', schema: messageAttachmentResponseSchema },
      ],
      errors: [
        { status: 403, description: 'Access denied', schema: errorResponseSchema },
        { status: 404, description: 'Message not found, or the attachments module is disabled', schema: errorResponseSchema },
      ],
    },
    POST: {
      summary: 'Link attachments to draft message',
      requestBody: { schema: attachmentIdsOpenApiSchema },
      responses: [
        { status: 200, description: 'Attachments linked', schema: okResponseSchema },
      ],
      errors: [
        { status: 403, description: 'Access denied', schema: errorResponseSchema },
        { status: 404, description: 'Message not found, or the attachments module is disabled', schema: errorResponseSchema },
        { status: 409, description: 'Only draft messages can be edited', schema: errorResponseSchema },
      ],
    },
    DELETE: {
      summary: 'Unlink attachments from draft message',
      requestBody: { schema: unlinkAttachmentOpenApiSchema },
      responses: [
        { status: 200, description: 'Attachments unlinked', schema: okResponseSchema },
      ],
      errors: [
        { status: 403, description: 'Access denied', schema: errorResponseSchema },
        { status: 404, description: 'Message not found, or the attachments module is disabled', schema: errorResponseSchema },
        { status: 409, description: 'Only draft messages can be edited', schema: errorResponseSchema },
      ],
    },
  },
}
