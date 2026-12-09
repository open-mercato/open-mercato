import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type {
  AttachmentAccessInput,
  AttachmentAccessResolver,
  ProtectedAttachmentTarget,
} from '@open-mercato/core/modules/attachments'
import { SyncExcelUpload } from '../data/entities'

const uploadIdSchema = z.string().uuid()
const resolverId = 'sync_excel.upload-attachments'
const partitionCode = 'privateAttachments'
const uploadEntityId = 'sync_excel:upload'

async function canViewUploads(input: AttachmentAccessInput, uploadIds: string[]): Promise<boolean> {
  const { subject, container, cache, signal } = input
  const { tenantId, organizationId } = subject
  if (!tenantId || !organizationId || signal.aborted) return false
  if (!authorizeFeatures(['sync_excel.view'], {
    grantedFeatures: subject.userFeatures,
    unrestricted: subject.isSuperAdmin,
  })) return false
  const cacheKeyFor = (uploadId: string) => JSON.stringify(['sync_excel_upload', tenantId, organizationId, uploadId])
  const lookups: Promise<boolean>[] = []
  const uncachedIds: string[] = []
  for (const uploadId of new Set(uploadIds)) {
    const cached = cache.get(cacheKeyFor(uploadId)) as Promise<boolean> | undefined
    if (cached) lookups.push(cached)
    else uncachedIds.push(uploadId)
  }
  if (uncachedIds.length > 0) {
    const foundIds = (async () => {
      const em = container.resolve<EntityManager>('em')
      const uploads = await findWithDecryption(
        em,
        SyncExcelUpload,
        { id: { $in: uncachedIds }, organizationId, tenantId },
        undefined,
        { tenantId, organizationId },
      )
      return new Set(uploads.map((upload) => upload.id))
    })()
    for (const uploadId of uncachedIds) {
      const pending = foundIds.then((ids) => ids.has(uploadId))
      cache.set(cacheKeyFor(uploadId), pending)
      lookups.push(pending)
    }
  }
  const results = await Promise.all(lookups)
  return results.every(Boolean)
}

export const attachmentAccessResolvers: AttachmentAccessResolver[] = [{
  id: resolverId,
  targetPartition: partitionCode,
  targetEntity: uploadEntityId,
  async resolve(input) {
    const targets = input.targets.filter((target) => target.entityId === uploadEntityId)
    if (targets.some((target) => !uploadIdSchema.safeParse(target.recordId).success)) {
      return { ok: false, status: 404, reason: 'sync_excel_upload_not_found' }
    }
    if (targets.length === 0) return { ok: true }
    if (!(await canViewUploads(input, targets.map((target) => target.recordId)))) {
      return { ok: false, status: 404, reason: 'sync_excel_upload_not_found' }
    }
    return { ok: true }
  },
}]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = [{
  resolverId,
  targetPartition: partitionCode,
  targetEntity: uploadEntityId,
}]
