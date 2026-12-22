import type { EntityManager } from '@mikro-orm/postgresql'
import { EudrEvidenceSubmission } from '../data/entities'
import { recomputeSubmissionCompletenessFromAttachmentPayload, type AttachmentSubscriberContext } from '../subscribers/recompute-completeness-on-attachment-created'

export async function refreshPlotSubmissions(
  payload: { id?: string; tenantId?: string; organizationId?: string },
  ctx: AttachmentSubscriberContext,
) {
  const { id, tenantId, organizationId } = payload
  if (!id || !tenantId || !organizationId) return
  const em = ctx.resolve<EntityManager>('em').fork()
  const records = await em.find(EudrEvidenceSubmission, {
    tenantId, organizationId, deletedAt: null, plotIds: { $contains: [id] },
  }, { fields: ['id'] })
  for (const record of records) {
    await recomputeSubmissionCompletenessFromAttachmentPayload({
      tenantId, organizationId, recordId: record.id, entityId: 'eudr:eudr_evidence_submission',
    }, ctx)
  }
}
