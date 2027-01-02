import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { Message, MessageAccessToken, MessageObject, MessageRecipient } from '../../../data/entities'
import { User } from '../../../../auth/data/entities'
import { MAX_TOKEN_USE_COUNT } from '../../../commands/tokens'
import { resolveStoredMessageActionsForToken } from '../../../lib/actions'
import { resolveMessageObjectPresentation, resolveMessageViewerFeatures } from '../../../lib/objectPresentation'
import { messageTokenResponseSchema } from '../../openapi'
import { hashAuthToken } from '../../../../auth/lib/tokenHash'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

export const metadata = {
  GET: { requireAuth: false },
}

type TokenAccess = {
  message: Message
  recipientUserId: string
}

function responseForTokenError(error: unknown): Response | null {
  if (!(error instanceof Error)) return null
  if (error.message === 'Invalid or expired link') {
    return Response.json({ error: 'Invalid or expired link' }, { status: 404 })
  }
  if (error.message === 'This link has expired') {
    return Response.json({ error: 'This link has expired' }, { status: 410 })
  }
  if (error.message === 'This link can no longer be used') {
    return Response.json({ error: 'This link can no longer be used' }, { status: 409 })
  }
  if (error.message === 'Message not found') {
    return Response.json({ error: 'Message not found' }, { status: 404 })
  }
  return null
}

async function resolveTokenAccess(em: EntityManager, token: string): Promise<TokenAccess> {
  const hashedToken = hashAuthToken(token)
  const accessToken = await findOneWithDecryption(em, MessageAccessToken, { token: hashedToken })
  if (!accessToken) {
    throw new Error('Invalid or expired link')
  }
  if (accessToken.expiresAt < new Date()) {
    throw new Error('This link has expired')
  }
  if (accessToken.useCount >= MAX_TOKEN_USE_COUNT) {
    throw new Error('This link can no longer be used')
  }

  const message = await findOneWithDecryption(em, Message, {
    id: accessToken.messageId,
    deletedAt: null,
    isDraft: false,
  })
  if (!message) {
    throw new Error('Message not found')
  }

  const tenantScope = { tenantId: message.tenantId, organizationId: normalizeOrganizationId(message.organizationId) }

  const recipient = await findOneWithDecryption(
    em,
    MessageRecipient,
    {
      messageId: accessToken.messageId,
      recipientUserId: accessToken.recipientUserId,
      deletedAt: null,
    },
    undefined,
    tenantScope,
  )
  if (!recipient) {
    throw new Error('Invalid or expired link')
  }

  const recipientUser = await findOneWithDecryption(
    em,
    User,
    {
      id: accessToken.recipientUserId,
      tenantId: message.tenantId,
      deletedAt: null,
      isConfirmed: true,
    },
    undefined,
    tenantScope,
  )
  if (!recipientUser || recipientUser.isConfirmed === false) {
    throw new Error('Invalid or expired link')
  }

  return {
    message,
    recipientUserId: accessToken.recipientUserId,
  }
}

function normalizeOrganizationId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function resolveAuthenticatedUserId(auth: AuthContext): string | null {
  if (!auth) return null
  if (auth.isApiKey && typeof auth.userId === 'string') return auth.userId
  return auth.sub
}

function isOrganizationAuthorizedByScope(
  orgScope: OrganizationScope,
  tenantScope: { tenantId: string; organizationId: string | null },
): boolean {
  if (orgScope.tenantId !== tenantScope.tenantId) return false
  if (orgScope.selectionRejected === true) return false
  if (isExplicitlyEmptyOrganizationScope(orgScope)) return false

  const selectedId = normalizeOrganizationId(orgScope.selectedId)
  const targetOrganizationId = tenantScope.organizationId
  if (targetOrganizationId === null) {
    return selectedId === null
      && orgScope.filterIds == null
      && orgScope.allowedIds == null
  }

  if (Array.isArray(orgScope.allowedIds) && !orgScope.allowedIds.includes(targetOrganizationId)) {
    return false
  }
  if (Array.isArray(orgScope.filterIds)) {
    return orgScope.filterIds.includes(targetOrganizationId)
  }
  if (selectedId !== null) {
    return selectedId === targetOrganizationId
  }
  return true
}

async function resolveAuthorizedViewerScope({
  container,
  auth,
  req,
  recipientUserId,
  tenantScope,
  preResolvedOrgScope,
}: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: AuthContext
  req: Request
  recipientUserId: string
  tenantScope: { tenantId: string; organizationId: string | null }
  preResolvedOrgScope?: OrganizationScope | null
}): Promise<{ tenantId: string; organizationId: string | null; userId: string } | null> {
  const viewerId = resolveAuthenticatedUserId(auth)
  if (!auth || !auth.sub || !viewerId || viewerId !== recipientUserId || auth.tenantId !== tenantScope.tenantId) {
    return null
  }
  const orgScope = preResolvedOrgScope ?? await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    tenantId: tenantScope.tenantId,
  })
  if (!isOrganizationAuthorizedByScope(orgScope, tenantScope)) {
    return null
  }
  return { ...tenantScope, userId: auth.sub }
}

export async function GET(req: Request, { params }: { params: { token: string } }) {
  const container = await createRequestContainer()
  const commandBus = container.resolve('commandBus') as CommandBus
  const em = container.resolve('em') as EntityManager

  let access: TokenAccess
  try {
    access = await resolveTokenAccess(em, params.token)
  } catch (error) {
    const errorResponse = responseForTokenError(error)
    if (errorResponse) return errorResponse
    throw error
  }

  const tenantScope = { tenantId: access.message.tenantId, organizationId: normalizeOrganizationId(access.message.organizationId) }
  const objects = await findWithDecryption(
    em,
    MessageObject,
    { messageId: access.message.id },
    undefined,
    tenantScope,
  )
  const requiresAuth = objects.some((item) => item.actionRequired)
  const auth = await getAuthFromRequest(req)
  let preResolvedOrgScope: OrganizationScope | null = null
  if (requiresAuth) {
    if (!auth) {
      return Response.json({ requiresAuth: true })
    }
    if (
      !auth.sub
      || resolveAuthenticatedUserId(auth) !== access.recipientUserId
      || auth.tenantId !== tenantScope.tenantId
    ) {
      return Response.json({ error: 'Forbidden', requiresAuth: true }, { status: 403 })
    }
    preResolvedOrgScope = await resolveOrganizationScopeForRequest({
      container,
      auth,
      request: req,
      tenantId: tenantScope.tenantId,
    })
    if (!isOrganizationAuthorizedByScope(preResolvedOrgScope, tenantScope)) {
      return Response.json({ error: 'Forbidden', requiresAuth: true }, { status: 403 })
    }
  }

  let commandResult: { messageId: string; recipientUserId: string }
  try {
    const executed = await commandBus.execute<unknown, { messageId: string; recipientUserId: string }>('messages.tokens.consume', {
      input: { token: params.token },
      ctx: {
        container,
        auth: requiresAuth ? auth : null,
        organizationScope: requiresAuth ? preResolvedOrgScope : null,
        selectedOrganizationId: requiresAuth ? (preResolvedOrgScope?.selectedId ?? null) : null,
        organizationIds: requiresAuth ? (preResolvedOrgScope?.filterIds ?? null) : null,
        request: req,
      },
    })
    commandResult = executed.result
  } catch (error) {
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return Response.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const errorResponse = responseForTokenError(error)
    if (errorResponse) return errorResponse
    throw error
  }

  const message = await findOneWithDecryption(
    em,
    Message,
    { id: commandResult.messageId, tenantId: access.message.tenantId, deletedAt: null, isDraft: false },
    undefined,
    tenantScope,
  )
  if (!message) {
    return Response.json({ error: 'Message not found' }, { status: 404 })
  }

  const messageScope = {
    tenantId: message.tenantId,
    organizationId: normalizeOrganizationId(message.organizationId),
  }
  const canReusePreResolvedScope = preResolvedOrgScope !== null
    && messageScope.tenantId === tenantScope.tenantId
    && messageScope.organizationId === tenantScope.organizationId
  const viewerScope = objects.length > 0
    ? await resolveAuthorizedViewerScope({
      container,
      auth,
      req,
      recipientUserId: commandResult.recipientUserId,
      tenantScope: messageScope,
      preResolvedOrgScope: canReusePreResolvedScope ? preResolvedOrgScope : null,
    })
    : null
  const grantedFeatures = viewerScope ? await resolveMessageViewerFeatures(container, viewerScope) : undefined
  const objectSnapshots = await Promise.all(objects.map(async (item) => viewerScope
    ? (await resolveMessageObjectPresentation(item, viewerScope, container, grantedFeatures, {
      loadPreview: false, allowRecordAuthorization: auth?.isApiKey !== true,
    })).snapshot
    : null))

  return Response.json({
    id: message.id,
    type: message.type,
    subject: message.subject,
    body: message.body,
    bodyFormat: message.bodyFormat,
    priority: message.priority,
    senderUserId: message.senderUserId,
    sentAt: message.sentAt,
    actionData: resolveStoredMessageActionsForToken(message),
    actionTaken: message.actionTaken,
    actionTakenAt: message.actionTakenAt,
    actionTakenByUserId: message.actionTakenByUserId,
    objects: objects.map((item, index) => ({
      id: item.id,
      entityModule: item.entityModule,
      entityType: item.entityType,
      entityId: item.entityId,
      actionRequired: item.actionRequired,
      actionType: item.actionType,
      actionLabel: item.actionLabel,
      snapshot: objectSnapshots[index] ?? null,
    })),
    requiresAuth: objects.some((item) => item.actionRequired),
    recipientUserId: commandResult.recipientUserId,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Messages',
  methods: {
    GET: {
      summary: 'Access message via token',
      responses: [
        {
          status: 200,
          description: 'Message detail via token',
          schema: messageTokenResponseSchema,
        },
        { status: 403, description: 'Forbidden' },
        { status: 404, description: 'Invalid or expired link' },
        { status: 409, description: 'Token usage exceeded' },
        { status: 410, description: 'Token expired' },
      ],
    },
  },
}
