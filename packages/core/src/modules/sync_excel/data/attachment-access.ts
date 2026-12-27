import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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

      const { tenantId, organizationId } = input.subject
      if (!tenantId || !organizationId || input.signal.aborted) {
        return { ok: false, status: 404, reason: 'upload_not_found' }
      }
      const scope = { tenantId, organizationId }
      const uploadIds = [...new Set(targets.map((target) => target.recordId.toLowerCase()))]
      const keyFor = (id: string) => JSON.stringify(['sync_excel_upload', tenantId, organizationId, id])
      const uncachedIds = uploadIds.filter((id) => !input.cache.has(keyFor(id)))
      if (uncachedIds.length > 0) {
        const em = input.em ?? input.container.resolve<EntityManager>('em')
        const foundIds = findWithDecryption(
          em, SyncExcelUpload, { ...scope, id: { $in: uncachedIds } }, { fields: ['id'] }, scope,
        ).then((uploads) => new Set(uploads.map((upload) => upload.id)))
        for (const id of uncachedIds) {
          input.cache.set(keyFor(id), foundIds.then((found) => found.has(id)))
        }
      }
      const matches = await Promise.all(uploadIds.map((id) => input.cache.get(keyFor(id)) as Promise<boolean>))
      const requireEvery = input.action !== 'read' && input.action !== 'render'
      const visible = !input.signal.aborted && (requireEvery ? matches.every(Boolean) : matches.some(Boolean))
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
