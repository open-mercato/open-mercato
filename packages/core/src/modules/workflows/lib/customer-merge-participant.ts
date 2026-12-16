import { registerEntityMergeParticipant, type EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
import { mergeWorkflowDealTaskBindings, previewWorkflowDealTaskBindings } from './deal-merge-participant'

const PARTICIPANT_ID = 'workflows.customer-task-bindings'
const LABEL = 'workflows.customerMerge.participantLabel'

function bindingReferences(input: EntityMergeParticipantInput): EntityMergeParticipantInput[] {
  return [input, ...(input.relatedRecords ?? []).flatMap((profile) => [
    { ...input, entityId: profile.entityId },
    { ...input, ...profile },
  ])]
}

export async function previewWorkflowCustomerReferences(input: EntityMergeParticipantInput) {
  const previews = []
  for (const reference of bindingReferences(input)) {
    previews.push(await previewWorkflowDealTaskBindings(reference))
  }
  return { participantId: PARTICIPANT_ID, label: LABEL, sourceCount: previews.reduce((sum, row) => sum + row.sourceCount, 0), survivorCount: previews.reduce((sum, row) => sum + row.survivorCount, 0), overlapCount: previews.reduce((sum, row) => sum + row.overlapCount, 0) }
}

export async function mergeWorkflowCustomerReferences(input: EntityMergeParticipantInput) {
  let moved = 0
  let deduplicated = 0
  for (const reference of bindingReferences(input)) {
    const result = await mergeWorkflowDealTaskBindings(reference)
    moved += result.moved
    deduplicated += result.deduplicated
  }
  return { moved, deduplicated }
}

export function registerWorkflowCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID, entityId: 'customers:customer_entity',
    previewFeatures: ['workflows.tasks.view_all'],
    preview: previewWorkflowCustomerReferences,
    merge: mergeWorkflowCustomerReferences,
  })
}
