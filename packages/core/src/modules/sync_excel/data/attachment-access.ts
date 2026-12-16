import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type {
  AttachmentAccessInput,
  AttachmentAccessResolver,
  ProtectedAttachmentTarget,
} from '@open-mercato/core/modules/attachments'
import { SyncExcelUpload } from './entities'

export const SYNC_EXCEL_ATTACHMENT_ENTITY_ID = 'sync_excel:upload'
const resolverId = 'sync_excel.upload-attachments'
const uuidSchema = z.string().uuid()

async function uploadExistsInScope(
  input: AttachmentAccessInput,
  uploadId: string,
): Promise<boolean> {
  const { subject, container, cache, signal } = input
  const { tenantId, organizationId } = subject
  if (!tenantId || !organizationId || !uuidSchema.safeParse(uploadId).success || signal.aborted) {
    return false
  }
  const cacheKey = JSON.stringify(['sync_excel_upload', tenantId, organizationId, uploadId])
  let pending = cache.get(cacheKey) as Promise<boolean> | undefined
  if (!pending) {
    pending = (async () => {
      const em = input.em ?? container.resolve<EntityManager>('em')
      const upload = await findOneWithDecryption(
        em,
        SyncExcelUpload,
        { id: uploadId, tenantId, organizationId },
        { fields: ['id'] },
        { tenantId, organizationId },
      )
      return Boolean(upload) && !signal.aborted
    })()
    cache.set(cacheKey, pending)
  }
  return pending
}

export const attachmentAccessResolvers: AttachmentAccessResolver[] = [
  {
    id: resolverId,
    targetPartition: '*',
    targetEntity: SYNC_EXCEL_ATTACHMENT_ENTITY_ID,
    async resolve(input) {
      const requiredFeatures =
        input.action === 'delete' || input.action === 'reassign' || input.action === 'create'
          ? ['sync_excel.run']
          : ['sync_excel.view']
      if (
        !authorizeFeatures(requiredFeatures, {
          grantedFeatures: input.subject.userFeatures,
          unrestricted: input.subject.isSuperAdmin,
        })
      ) {
        return { ok: false, status: 403, reason: 'sync_excel_access_denied' }
      }

      const targets = input.targets.filter(
        (target) => target.entityId === SYNC_EXCEL_ATTACHMENT_ENTITY_ID,
      )
      if (!targets.length || targets.some((target) => !uuidSchema.safeParse(target.recordId).success)) {
        return { ok: false, status: 404, reason: 'upload_not_found' }
      }

      const requireEvery = input.action !== 'read' && input.action !== 'render'
      let visible = false
      for (const target of targets) {
        const exists = await uploadExistsInScope(input, target.recordId)
        if (!exists && requireEvery) {
          return { ok: false, status: 404, reason: 'upload_not_found' }
        }
        if (exists) visible = true
      }
      return visible ? { ok: true } : { ok: false, status: 404, reason: 'upload_not_found' }
    },
  },
]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = [
  {
    resolverId,
    targetPartition: '*',
    targetEntity: SYNC_EXCEL_ATTACHMENT_ENTITY_ID,
  },
]
