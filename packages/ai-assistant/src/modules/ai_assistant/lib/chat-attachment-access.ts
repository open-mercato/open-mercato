import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isGuidShape } from '@open-mercato/shared/lib/crud/ids'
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
  }, {
    disableIdentityMap: true,
    fields: ['id', 'tenantId', 'organizationId', 'entityId', 'recordId', 'partitionCode', 'fileName', 'mimeType', 'storageMetadata'],
  }, { tenantId, organizationId })
  return rows.filter(row => row.tenantId === tenantId && row.organizationId === organizationId
    && chatOwners.includes(row.entityId)
    && hasUploadProvenance(row.storageMetadata, { sub: owner.userId, tenantId, orgId: organizationId } as NonNullable<AuthContext>))
}

async function authorizedUploadMediaTypes(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  distinct: readonly string[],
): Promise<string[] | null> {
  if (!auth.tenantId || !auth.orgId) return null
  const em = container.resolve<EntityManager>('em')
  const owner = { tenantId: auth.tenantId, organizationId: auth.orgId, userId: auth.sub }
  const rows = await readOwnedChatUploads(em, distinct, owner)
  if (rows.length !== distinct.length) return null
  const { allowed } = await filterAttachmentRowsByOwnerAccess(
    { ...owner, container, em, ...(await resolveToolPrincipalIds(container, auth)) }, rows, 'read',
  )
  const allowedIds = new Set(allowed.map(row => row.id.toLowerCase()))
  if (distinct.some(id => !allowedIds.has(id))) return null
  return allowed.map(row => row.mimeType)
}

/** Only current-turn attachments can be hydrated and sent to a provider. */
export async function validateChatUploads(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  ids?: readonly string[],
): Promise<string[] | null> {
  if (!ids?.length) return []
  if (ids.length > 20) return null
  return authorizedUploadMediaTypes(container, auth, [...new Set(ids.map(id => id.toLowerCase()))])
}

/**
 * Local history stores up to 32 references per message, including opaque UI
 * identifiers. Only UUID-shaped references identify server attachments. Check
 * those in bounded batches across the transcript, without loading file bytes.
 */
export async function validateImportedChatUploads(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  ids: readonly string[],
): Promise<boolean> {
  const uploads = [...new Set(ids.filter(isGuidShape).map(id => id.toLowerCase()))]
  const batchSize = 100
  for (let offset = 0; offset < uploads.length; offset += batchSize) {
    if (!await authorizedUploadMediaTypes(container, auth, uploads.slice(offset, offset + batchSize))) return false
  }
  return true
}
