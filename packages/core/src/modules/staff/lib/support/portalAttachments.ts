import { z } from 'zod'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { Attachment as AttachmentEntity } from '@open-mercato/core/modules/attachments/data/entities'
import type { SupportPortalScope } from './portalTickets'
import {
  CUSTOMER_UPLOAD_TAG_PREFIX,
  CUSTOMER_VISIBLE_ATTACHMENT_TAG,
  SUPPORT_TICKET_ATTACHMENT_ENTITY_ID,
  customerUploadTag,
} from './attachments'

const logger = createLogger('staff').child({ component: 'lib/support/portalAttachments' })

export type PortalAttachmentsApi = {
  Attachment: typeof import('@open-mercato/core/modules/attachments/data/entities').Attachment
  AttachmentPartition: typeof import('@open-mercato/core/modules/attachments/data/entities').AttachmentPartition
  attachmentPartitionVisibility: typeof import('@open-mercato/core/modules/attachments/lib/partitionScope').attachmentPartitionVisibility
  indexAttachmentPartitions: typeof import('@open-mercato/core/modules/attachments/lib/partitionScope').indexAttachmentPartitions
  resolveAttachmentPartition: typeof import('@open-mercato/core/modules/attachments/lib/partitionScope').resolveAttachmentPartition
  StorageDriverFactory: typeof import('@open-mercato/core/modules/attachments/lib/drivers').StorageDriverFactory
  checkAttachmentAccess: typeof import('@open-mercato/core/modules/attachments/lib/access').checkAttachmentAccess
  attachmentCrudEvents: typeof import('@open-mercato/core/modules/attachments/lib/crud').attachmentCrudEvents
  attachmentCrudIndexer: typeof import('@open-mercato/core/modules/attachments/lib/crud').attachmentCrudIndexer
  readAttachmentMetadata: typeof import('@open-mercato/core/modules/attachments/lib/metadata').readAttachmentMetadata
  slugifyAttachmentFileName: typeof import('@open-mercato/core/modules/attachments/lib/imageUrls').slugifyAttachmentFileName
  clearAttachmentThumbnailCache: typeof import('@open-mercato/core/modules/attachments/lib/thumbnailCache').clearAttachmentThumbnailCache
  isMultipartRequestWithinUploadLimit: typeof import('@open-mercato/core/modules/attachments/lib/upload-limits').isMultipartRequestWithinUploadLimit
  parseMultipartFormDataWithinUploadLimit: typeof import('@open-mercato/core/modules/attachments/lib/upload-limits').parseMultipartFormDataWithinUploadLimit
  isMultipartUploadLimitError: typeof import('@open-mercato/core/modules/attachments/lib/upload-limits').isMultipartUploadLimitError
  resolveAttachmentMaxBytes: typeof import('@open-mercato/core/modules/attachments/lib/upload-limits').resolveAttachmentMaxBytes
  isScopedAttachmentUploadError: typeof import('@open-mercato/core/modules/attachments/lib/scoped-upload-service').isScopedAttachmentUploadError
  removeAttachmentRecord: typeof import('@open-mercato/core/modules/attachments/lib/storageReferences').removeAttachmentRecord
}

export const portalSupportAttachmentItemSchema = z.object({
  id: z.string().uuid(),
  fileName: z.string(),
  fileSize: z.number(),
  mimeType: z.string().nullable(),
  downloadUrl: z.string(),
  uploadedByCustomer: z.boolean(),
  canDelete: z.boolean(),
  createdAt: z.string().nullable(),
})

export type PortalSupportAttachmentItem = z.infer<typeof portalSupportAttachmentItemSchema>

/**
 * Staff keeps no static edge to the attachments module: it is loaded on demand and a
 * deployment without it reads as "attachments unavailable" (`null`). The attachments
 * code always ships in `@open-mercato/core`, so availability is decided by whether the
 * app registered the `attachments:attachment` entity, not by whether the import works.
 */
export async function loadPortalAttachmentsApi(): Promise<PortalAttachmentsApi | null> {
  if (!getEntityIds(false).attachments?.attachment) return null
  try {
    const [entities, drivers, access, crud, metadataLib, imageUrls, thumbnails, limits, uploadService, storageReferences, partitions] = await Promise.all([
      import('@open-mercato/core/modules/attachments/data/entities'),
      import('@open-mercato/core/modules/attachments/lib/drivers'),
      import('@open-mercato/core/modules/attachments/lib/access'),
      import('@open-mercato/core/modules/attachments/lib/crud'),
      import('@open-mercato/core/modules/attachments/lib/metadata'),
      import('@open-mercato/core/modules/attachments/lib/imageUrls'),
      import('@open-mercato/core/modules/attachments/lib/thumbnailCache'),
      import('@open-mercato/core/modules/attachments/lib/upload-limits'),
      import('@open-mercato/core/modules/attachments/lib/scoped-upload-service'),
      import('@open-mercato/core/modules/attachments/lib/storageReferences'),
      import('@open-mercato/core/modules/attachments/lib/partitionScope'),
    ])
    return {
      Attachment: entities.Attachment,
      AttachmentPartition: entities.AttachmentPartition,
      attachmentPartitionVisibility: partitions.attachmentPartitionVisibility,
      indexAttachmentPartitions: partitions.indexAttachmentPartitions,
      resolveAttachmentPartition: partitions.resolveAttachmentPartition,
      StorageDriverFactory: drivers.StorageDriverFactory,
      checkAttachmentAccess: access.checkAttachmentAccess,
      attachmentCrudEvents: crud.attachmentCrudEvents,
      attachmentCrudIndexer: crud.attachmentCrudIndexer,
      readAttachmentMetadata: metadataLib.readAttachmentMetadata,
      slugifyAttachmentFileName: imageUrls.slugifyAttachmentFileName,
      clearAttachmentThumbnailCache: thumbnails.clearAttachmentThumbnailCache,
      isMultipartRequestWithinUploadLimit: limits.isMultipartRequestWithinUploadLimit,
      parseMultipartFormDataWithinUploadLimit: limits.parseMultipartFormDataWithinUploadLimit,
      isMultipartUploadLimitError: limits.isMultipartUploadLimitError,
      resolveAttachmentMaxBytes: limits.resolveAttachmentMaxBytes,
      isScopedAttachmentUploadError: uploadService.isScopedAttachmentUploadError,
      removeAttachmentRecord: storageReferences.removeAttachmentRecord,
    }
  } catch (err) {
    logger.warn('staff portal support attachments module unavailable', { err })
    return null
  }
}

export function readAttachmentTags(api: PortalAttachmentsApi, attachment: AttachmentEntity): string[] {
  return api.readAttachmentMetadata(attachment.storageMetadata).tags ?? []
}

export function portalAttachmentAuth(scope: SupportPortalScope) {
  return { sub: scope.auth.sub, tenantId: scope.tenantId, orgId: scope.organizationId, email: scope.auth.email }
}

export function serializePortalAttachment(
  api: PortalAttachmentsApi,
  attachment: AttachmentEntity,
  taskId: string,
  customerUserId: string,
  canManage = false,
): PortalSupportAttachmentItem {
  const tags = readAttachmentTags(api, attachment)
  return {
    id: attachment.id,
    fileName: attachment.fileName,
    fileSize: attachment.fileSize,
    mimeType: attachment.mimeType ?? null,
    downloadUrl: `/api/staff/portal/support-tickets/${encodeURIComponent(taskId)}/attachments?attachmentId=${encodeURIComponent(attachment.id)}`,
    uploadedByCustomer: tags.some((tag) => tag.startsWith(CUSTOMER_UPLOAD_TAG_PREFIX)),
    canDelete: canManage && tags.includes(customerUploadTag(customerUserId)),
    createdAt: attachment.createdAt ? attachment.createdAt.toISOString() : null,
  }
}

/**
 * The files of a ticket the customer may see: tagged `customer-visible` and passing
 * the attachments module's own access check. Internal staff files are never returned.
 * `canManage` is whether the caller holds `portal.support_tickets.manage`; without it
 * no item reports `canDelete`, matching the DELETE route's own feature check.
 */
export async function listCustomerVisibleAttachments(
  api: PortalAttachmentsApi,
  scope: SupportPortalScope,
  taskId: string,
  canManage = false,
): Promise<PortalSupportAttachmentItem[]> {
  const decryptionScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const attachments = await findWithDecryption(
    scope.em,
    api.Attachment,
    { entityId: SUPPORT_TICKET_ATTACHMENT_ENTITY_ID, recordId: taskId, ...decryptionScope },
    { orderBy: { createdAt: 'ASC' } },
    decryptionScope,
  )
  const codes = Array.from(new Set(attachments.map((attachment) => attachment.partitionCode)))
  const partitions = codes.length
    ? await scope.em.find(api.AttachmentPartition, { code: { $in: codes }, ...api.attachmentPartitionVisibility(decryptionScope) })
    : []
  const partitionFor = api.indexAttachmentPartitions(partitions)
  const auth = portalAttachmentAuth(scope)
  return attachments
    .filter((attachment) => {
      const partition = partitionFor(attachment.partitionCode, attachment)
      if (!partition) return false
      if (!readAttachmentTags(api, attachment).includes(CUSTOMER_VISIBLE_ATTACHMENT_TAG)) return false
      return api.checkAttachmentAccess(auth, attachment, partition, { requireAuthForPublic: true }).ok
    })
    .map((attachment) => serializePortalAttachment(api, attachment, taskId, scope.auth.sub, canManage))
}
