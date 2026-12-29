import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type {
  AttachmentAccessInput,
  AttachmentAccessResolver,
  ProtectedAttachmentTarget,
} from '@open-mercato/core/modules/attachments'
import {
  CHANNEL_THREAD_FALLBACK_FEATURE,
  EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
  resolveMessageChannelThreadAccess,
} from '../lib/channelThreadAccess'
import { MESSAGE_ATTACHMENT_ENTITY_ID } from '../lib/constants'
import { hasOrganizationAccess } from '../lib/routeHelpers'
import { isTechnicalSenderMessage } from '../lib/technicalSender'
import { Message, MessageRecipient } from './entities'

const uuidSchema = z.string().uuid()
const resolverId = 'messages.message-attachments'

type MessageAttachmentCapabilities = {
  canRead: boolean
  canManage: boolean
}

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return uuidSchema.safeParse(trimmed).success ? trimmed : null
}

function isApiKeyAuth(auth: NonNullable<AuthContext>): boolean {
  return auth.isApiKey === true || auth.sub.trim().startsWith('api_key:')
}

function resolveActorUserId(
  auth: NonNullable<AuthContext>,
): { valid: true; userId: string | null } | { valid: false } {
  const subject = auth.sub.trim()
  if (isApiKeyAuth(auth)) {
    const keyId = normalizeUuid(auth.keyId)
    if (!keyId || subject !== `api_key:${keyId}`) return { valid: false }
    if (auth.userId === undefined || auth.userId === null) {
      return { valid: true, userId: null }
    }
    const backingUserId = normalizeUuid(auth.userId)
    return backingUserId ? { valid: true, userId: backingUserId } : { valid: false }
  }
  const actorUserId = normalizeUuid(subject)
  if (!actorUserId) return { valid: false }
  if (auth.userId !== undefined && auth.userId !== null && normalizeUuid(auth.userId) !== actorUserId) {
    return { valid: false }
  }
  return { valid: true, userId: actorUserId }
}

async function capabilitiesForMessage(
  input: AttachmentAccessInput,
  messageId: string,
): Promise<MessageAttachmentCapabilities> {
  const denied: MessageAttachmentCapabilities = { canRead: false, canManage: false }
  const { subject, container, cache, signal } = input
  const { tenantId, organizationId } = subject
  if (!tenantId || !uuidSchema.safeParse(messageId).success || signal.aborted) return denied

  const actor = resolveActorUserId(subject.auth)
  if (!actor.valid || !actor.userId) return denied
  const actorUserId = actor.userId

  const principalKey = JSON.stringify([subject.auth.sub, actorUserId, tenantId, organizationId ?? null])
  const cacheKey = JSON.stringify(['message', principalKey, messageId])
  const cached = cache.get(cacheKey) as Promise<MessageAttachmentCapabilities> | undefined
  if (cached) return cached

  const pending = (async (): Promise<MessageAttachmentCapabilities> => {
    const em = input.em ?? container.resolve<EntityManager>('em')
    const scope = { tenantId, organizationId: organizationId ?? null }
    const message = await findOneWithDecryption(
      em,
      Message,
      {
        id: messageId,
        tenantId,
        deletedAt: null,
      },
      undefined,
      scope,
    )
    if (!message || signal.aborted) return denied
    if (!hasOrganizationAccess(scope.organizationId, message.organizationId)) return denied

    if (
      message.senderUserId === actorUserId
      && !(await isTechnicalSenderMessage(container, em, scope, message))
    ) {
      return { canRead: true, canManage: true }
    }

    if (message.isDraft) {
      return denied
    }

    const recipient = await findOneWithDecryption(
      em,
      MessageRecipient,
      {
        messageId: message.id,
        recipientUserId: actorUserId,
        deletedAt: null,
      },
      undefined,
      scope,
    )
    if (signal.aborted) return denied
    if (recipient) {
      return { canRead: true, canManage: false }
    }

    if (
      message.visibility === 'public'
      && message.sourceEntityType === EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE
      && authorizeFeatures([CHANNEL_THREAD_FALLBACK_FEATURE], {
        grantedFeatures: subject.userFeatures,
        unrestricted: subject.isSuperAdmin,
      })
    ) {
      const channelThread = await resolveMessageChannelThreadAccess(
        container,
        scope,
        { messageThreadId: message.threadId ?? message.id },
        { userId: actorUserId, features: [...subject.userFeatures] },
      )
      if (!signal.aborted && channelThread?.canAccess === true) {
        return { canRead: true, canManage: false }
      }
    }

    return denied
  })()

  cache.set(cacheKey, pending)
  return pending
}

export const attachmentAccessResolvers: AttachmentAccessResolver[] = [{
  id: resolverId,
  targetPartition: '*',
  targetEntity: MESSAGE_ATTACHMENT_ENTITY_ID,
  async resolve(input) {
    const targets = input.targets.filter((target) => target.entityId === MESSAGE_ATTACHMENT_ENTITY_ID)
    if (targets.length === 0 || targets.some((target) => !uuidSchema.safeParse(target.recordId).success)) {
      return { ok: false, status: 404, reason: 'message_not_found' }
    }
    const requireEvery = input.action !== 'read' && input.action !== 'render'
    let allowedAny = false
    for (const target of targets) {
      const capabilities = await capabilitiesForMessage(input, target.recordId)
      const allowed = input.action === 'delete' || input.action === 'reassign' || input.action === 'create'
        ? capabilities.canManage
        : capabilities.canRead
      if (!allowed && requireEvery) {
        return { ok: false, status: 404, reason: 'message_not_found' }
      }
      if (allowed) allowedAny = true
    }
    return allowedAny ? { ok: true } : { ok: false, status: 404, reason: 'message_not_found' }
  },
}]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = [{
  resolverId,
  targetPartition: '*',
  targetEntity: MESSAGE_ATTACHMENT_ENTITY_ID,
}]
