import { registerEntityMergeParticipant, type EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
import { mergeAttachmentDealRecords, previewAttachmentDealRecords } from './deal-merge-participant'
import { AttachmentPartition } from '../data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { requiresAttachmentAccessScan } from './access-query'
import { attachmentPartitionVisibility } from './partitionScope'

const PARTICIPANT_ID = 'attachments.customer-records'
const LABEL = 'attachments.customerMerge.participantLabel'

export async function previewAttachmentCustomerReferences(input: EntityMergeParticipantInput) {
  const previews = []
  for (const reference of [input, ...(input.relatedRecords ?? []).map((reference) => ({ ...input, ...reference }))]) {
    previews.push(await previewAttachmentDealRecords(reference))
  }
  return { participantId: PARTICIPANT_ID, label: LABEL, sourceCount: previews.reduce((sum, row) => sum + row.sourceCount, 0), survivorCount: previews.reduce((sum, row) => sum + row.survivorCount, 0), overlapCount: previews.reduce((sum, row) => sum + row.overlapCount, 0) }
}

export async function mergeAttachmentCustomerReferences(input: EntityMergeParticipantInput) {
  let moved = 0
  let deduplicated = 0
  for (const reference of [input, ...(input.relatedRecords ?? []).map((reference) => ({ ...input, ...reference }))]) {
    const result = await mergeAttachmentDealRecords(reference)
    moved += result.moved
    deduplicated += result.deduplicated
  }
  return { moved, deduplicated }
}

export function registerAttachmentCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID, entityId: 'customers:customer_entity',
    previewFeatures: ['attachments.view'],
    previewAvailable: async ({ em, tenantId, organizationId }) => {
      if (requiresAttachmentAccessScan([])) return false
      const scope = { tenantId, organizationId }
      const partitions = await findWithDecryption(em, AttachmentPartition, attachmentPartitionVisibility(scope), { fields: ['accessResolverRequirements'] }, scope)
      return !requiresAttachmentAccessScan(partitions)
    },
    preview: previewAttachmentCustomerReferences,
    merge: mergeAttachmentCustomerReferences,
  })
}
