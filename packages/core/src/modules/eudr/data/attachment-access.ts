import type { EntityManager } from '@mikro-orm/postgresql'
import type { AttachmentAccessResolver, ProtectedAttachmentTarget } from '@open-mercato/core/modules/attachments'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { EudrDueDiligenceStatement } from './entities'

const targetEntity = 'eudr:eudr_evidence_submission'
const id = 'eudr.evidence-documents'

// Keep the original stored object resolvable by id, even when live evidence is
// unlinked. Never copy file bytes into JSON or disclose a backend storage path.
export const attachmentAccessResolvers: AttachmentAccessResolver[] = [{
  id,
  targetEntity,
  targetPartition: '*',
  async resolve(input) {
    const { tenantId, organizationId, isSuperAdmin, userFeatures } = input.subject
    const write = ['delete', 'reassign', 'create'].includes(input.action)
    if (!tenantId || !organizationId || input.attachment.tenantId !== tenantId
      || input.attachment.organizationId !== organizationId
      || !authorizeFeatures([write ? 'eudr.submissions.manage' : 'eudr.submissions.view'], {
        grantedFeatures: userFeatures, unrestricted: isSuperAdmin,
      })) return { ok: false, status: 403, reason: 'eudr_submission_access_denied' }
    if (input.action === 'delete' || input.action === 'reassign') {
      const em = input.em ?? input.container.resolve<EntityManager>('em')
      const retained = await em.count(EudrDueDiligenceStatement, {
        tenantId, organizationId, filedDocumentIds: { $contains: [input.attachment.id] },
      })
      if (retained) return { ok: false, status: 403, reason: 'eudr_document_retained' }
    }
    return { ok: true }
  },
}]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = [
  { resolverId: id, targetPartition: '*', targetEntity },
]
