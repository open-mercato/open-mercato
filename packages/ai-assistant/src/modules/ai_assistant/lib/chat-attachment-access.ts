import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { hasUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { filterAttachmentRowsByOwnerAccess } from './attachment-owner-access'
import { resolveToolPrincipalIds } from './api-key-principal'

const chatOwners = ['ai-chat-draft', 'ai_assistant:chat_attachment']

export async function readOwnedChatUploads(
  em: EntityManager,
  ids: readonly string[],
  owner: { tenantId: string; organizationId?: string | null; userId: string },
) {
  if (!ids.length || !owner.organizationId) return []
  const { Attachment } = await import('@open-mercato/core/modules/attachments/data/entities')
  const { tenantId, organizationId } = owner
  const rows = await findWithDecryption(em, Attachment, {
    tenantId, organizationId, entityId: { $in: chatOwners }, id: { $in: [...ids] },
  }, undefined, { tenantId, organizationId })
  return rows.filter(row => row.tenantId === tenantId && row.organizationId === organizationId
    && chatOwners.includes(row.entityId)
    && hasUploadProvenance(row.storageMetadata, { sub: owner.userId, tenantId, orgId: organizationId } as NonNullable<AuthContext>))
}

export async function validateChatUploads(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  ids?: readonly string[],
): Promise<string[] | null> {
  if (!ids?.length) return []
  const distinct = [...new Set(ids)]
  if (!auth.tenantId || !auth.orgId || distinct.length > 20) return null
  const em = container.resolve<EntityManager>('em')
  const owner = { tenantId: auth.tenantId, organizationId: auth.orgId, userId: auth.sub }
  const rows = await readOwnedChatUploads(em, distinct, owner)
  if (rows.length !== distinct.length) return null
  const { allowed } = await filterAttachmentRowsByOwnerAccess(
    { ...owner, container, em, ...(await resolveToolPrincipalIds(container, auth)) }, rows, 'read',
  )
  if (allowed.length !== distinct.length) return null
  return allowed.map(row => row.mimeType)
}
