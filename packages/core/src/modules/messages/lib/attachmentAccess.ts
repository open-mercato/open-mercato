import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { hasUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { Message, MessageRecipient } from '../data/entities'
import { resolveMessageReadAccess } from './routeHelpers'
import { MESSAGE_ATTACHMENT_ENTITY_ID } from './constants'
import { resolveTechnicalSenderMessageIds } from './technicalSender'

const LIBRARY_ATTACHMENT_ENTITY_ID = 'attachments:library'

export type MessageAttachmentAccess = {
  container: AwilixContainer
  auth: AuthContext | null
}

type RbacFeatureService = {
  userHasAllFeatures?: (
    userId: string,
    features: string[],
    scope: { tenantId: string; organizationId: string | null },
  ) => Promise<boolean>
}

export async function denyMessageAttachmentAccess(): Promise<never> {
  const translations = await resolveTranslations()
  const translator = translations.t ?? translations.translate
  const fallback = 'You cannot attach one or more of these files.'
  throw new CrudHttpError(403, {
    error: typeof translator === 'function'
      ? translator('messages.errors.attachmentAccessDenied', fallback)
      : fallback,
  })
}

export async function assertMessageAttachmentSource(
  em: EntityManager,
  attachment: Attachment,
  organizationId: string | null,
  tenantId: string,
  access?: MessageAttachmentAccess,
  action: 'read' | 'reassign' | 'delete' = 'reassign',
): Promise<void> {
  return assertMessageAttachmentSources(em, [attachment], organizationId, tenantId, access, action)
}

export async function assertMessageAttachmentSources(
  em: EntityManager,
  attachments: readonly Attachment[],
  organizationId: string | null,
  tenantId: string,
  access?: MessageAttachmentAccess,
  action: 'read' | 'reassign' | 'delete' = 'reassign',
  destinations: readonly Attachment[] = [],
): Promise<void> {
  if (!attachments.length) return
  const auth = access?.auth
  if (
    !access
    || !auth?.sub
    || auth.tenantId !== tenantId
    || (auth.orgId ?? null) !== organizationId
    || attachments.some((attachment) => (
      attachment.tenantId !== tenantId || (attachment.organizationId ?? null) !== organizationId
    ))
  ) {
    return denyMessageAttachmentAccess()
  }

  const [{ createAttachmentAccessContext }, { assertAttachmentOwnersAccess }] = await Promise.all([
    import('@open-mercato/core/modules/attachments/lib/access-runner'),
    import('@open-mercato/core/modules/attachments/lib/access-query'),
  ])
  const context = createAttachmentAccessContext(access.container)
  const requests = attachments.flatMap((attachment) => {
    if (attachment.entityId === LIBRARY_ATTACHMENT_ENTITY_ID) {
      return [{ attachment, action, requireParentEntityAccess: false }]
    }
    if (attachment.entityId === MESSAGE_ATTACHMENT_ENTITY_ID) {
      return [{
        attachment,
        action: action === 'reassign' ? 'read' as const : action,
        requireParentEntityAccess: false,
      }]
    }
    return [
      { attachment, action: 'reassign' as const, requireParentEntityAccess: false },
      {
        attachment: { ...attachment, storageMetadata: { assignments: [] } },
        action: 'reassign' as const,
        requireProtected: true,
        requireParentEntityAccess: false,
      },
    ]
  })
  try {
    await assertAttachmentOwnersAccess({
      em: em as PostgreSqlEntityManager,
      auth,
      context,
      requests: [
        ...requests,
        ...destinations.map((attachment) => ({ attachment, action: 'reassign' as const, requireParentEntityAccess: false })),
      ],
    })
  } catch (error) {
    if (isCrudHttpError(error) && [401, 403, 404].includes(error.status)) return denyMessageAttachmentAccess()
    throw error
  }

  for (const attachment of attachments) {
    if (attachment.entityId === LIBRARY_ATTACHMENT_ENTITY_ID && !hasUploadProvenance(attachment.storageMetadata, auth)) {
      return denyMessageAttachmentAccess()
    }
  }

  const messageIds = [...new Set(
    attachments
      .filter((attachment) => attachment.entityId === MESSAGE_ATTACHMENT_ENTITY_ID)
      .map((attachment) => attachment.recordId),
  )]
  if (messageIds.length > 0) {
    const messages = await findWithDecryption(
      em as PostgreSqlEntityManager,
      Message,
      { id: { $in: messageIds }, tenantId, organizationId, deletedAt: null },
      undefined,
      { tenantId, organizationId },
    )
    if (messages.length !== messageIds.length) return denyMessageAttachmentAccess()
    const recipients = await findWithDecryption(
      em as PostgreSqlEntityManager,
      MessageRecipient,
      { messageId: { $in: messages.map((message) => message.id) }, recipientUserId: auth.sub, deletedAt: null },
      undefined,
      { tenantId, organizationId },
    )
    const recipientsByMessage = new Map(recipients.map((recipient) => [recipient.messageId, recipient]))
    const scope = { tenantId, organizationId, userId: auth.sub }
    const technicalSenderIds = await resolveTechnicalSenderMessageIds(
      access.container,
      em as PostgreSqlEntityManager,
      scope,
      messages.filter((message) => message.senderUserId === auth.sub),
    )
    const checkedThreadAccess = new Map<string, boolean>()
    for (const message of messages) {
      const recipient = recipientsByMessage.get(message.id) ?? null
      const isAuthor = message.senderUserId === auth.sub && !technicalSenderIds.has(message.id)
      if (isAuthor) continue
      if (message.isDraft) return denyMessageAttachmentAccess()
      if (recipient) continue
      const threadKey = JSON.stringify([
        message.threadId ?? message.id,
        message.visibility ?? null,
        message.sourceEntityType ?? null,
      ])
      let canRead = checkedThreadAccess.get(threadKey)
      if (canRead === undefined) {
        const readAccess = await resolveMessageReadAccess(access, scope, message, { recipient })
        canRead = readAccess.canRead
        checkedThreadAccess.set(threadKey, canRead)
      }
      if (!canRead) return denyMessageAttachmentAccess()
    }
  }

  if (attachments.some((attachment) => (
    attachment.entityId !== LIBRARY_ATTACHMENT_ENTITY_ID && attachment.entityId !== MESSAGE_ATTACHMENT_ENTITY_ID
  ))) {
    let rbac: RbacFeatureService | null = null
    try {
      rbac = access.container.resolve<RbacFeatureService>('rbacService')
    } catch (error) {
      reportTelemetryError(error, {
        module: 'messages',
        code: 'messages.attachment_rbac_unavailable',
        attributes: { tenantId, organizationId: organizationId ?? undefined },
      })
      rbac = null
    }
    if (
      typeof rbac?.userHasAllFeatures !== 'function'
      || !(await rbac.userHasAllFeatures(auth.sub, ['attachments.manage'], { tenantId, organizationId }))
    ) {
      return denyMessageAttachmentAccess()
    }
  }
}
