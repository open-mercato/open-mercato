import { registerEntityMergeParticipant, type EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
import { mergeMessageDealObjects, previewMessageDealObjects } from './deal-merge-participant'

const PARTICIPANT_ID = 'messages.customer-objects'
const LABEL = 'messages.customerMerge.participantLabel'

export async function previewMessageCustomerReferences(input: EntityMergeParticipantInput) {
  const previews = []
  for (const reference of (input.relatedRecords ?? []).flatMap((reference) => [{ ...input, entityId: reference.entityId }, { ...input, ...reference }])) {
    previews.push(await previewMessageDealObjects(reference, reference.entityId === 'customers:customer_person_profile' ? 'person' : 'company'))
  }
  return { participantId: PARTICIPANT_ID, label: LABEL, sourceCount: previews.reduce((sum, row) => sum + row.sourceCount, 0), survivorCount: previews.reduce((sum, row) => sum + row.survivorCount, 0), overlapCount: previews.reduce((sum, row) => sum + row.overlapCount, 0) }
}

export async function mergeMessageCustomerReferences(input: EntityMergeParticipantInput) {
  let moved = 0
  let deduplicated = 0
  for (const reference of (input.relatedRecords ?? []).flatMap((reference) => [{ ...input, entityId: reference.entityId }, { ...input, ...reference }])) {
    const result = await mergeMessageDealObjects(reference, reference.entityId === 'customers:customer_person_profile' ? 'person' : 'company')
    moved += result.moved
    deduplicated += result.deduplicated
  }
  return { moved, deduplicated }
}

export function registerMessageCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID, entityId: 'customers:customer_entity',
    previewFeatures: ['messages.manage'],
    preview: previewMessageCustomerReferences,
    merge: mergeMessageCustomerReferences,
  })
}
