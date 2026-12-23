import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EudrEvidenceSubmission, EudrPlot } from '../data/entities'
import { emitSubmissionReindex, type AttachmentSubscriberContext } from '../subscribers/recompute-completeness-on-attachment-created'
import { computeSubmissionCompleteness } from './completeness'
import { linkedDocuments, matchesPlots } from './evidence'

export async function refreshPlotSubmissions(
  payload: { id?: string; tenantId?: string; organizationId?: string },
  ctx: AttachmentSubscriberContext,
) {
  const { id, tenantId, organizationId } = payload
  if (!id || !tenantId || !organizationId) return
  const scope = { tenantId, organizationId }
  // Isolate this subscriber's projection flush from the originating command.
  const em = ctx.resolve<EntityManager>('em').fork()
  const records = await findWithDecryption(em, EudrEvidenceSubmission, {
    ...scope, deletedAt: null, plotIds: { $contains: [id] },
  }, undefined, scope)
  if (!records.length) return
  const plotIds = [...new Set(records.flatMap((record) => record.plotIds ?? []))]
  const plots = await findWithDecryption(em, EudrPlot, {
    ...scope, id: { $in: plotIds }, deletedAt: null, isActive: true,
  }, undefined, scope)
  const byId = new Map(plots.map((plot) => [plot.id, plot]))
  const documents = await linkedDocuments(em, records, scope)
  const changed: EudrEvidenceSubmission[] = []
  for (const record of records) {
    const ids = record.plotIds ?? []
    const valid = matchesPlots(record, byId)
    const { score, missingFields } = computeSubmissionCompleteness(record, {
      activePlotCount: valid ? ids.length : 0,
      linkedAttachmentCount: documents.get(record.id)?.length ?? 0,
    })
    if (record.completenessScore === score && JSON.stringify(record.missingFields) === JSON.stringify(missingFields)) continue
    record.completenessScore = score
    record.missingFields = missingFields
    changed.push(record)
  }
  if (!changed.length) return
  await em.flush()
  await Promise.all(changed.map((record) => emitSubmissionReindex(ctx, record)))
}
