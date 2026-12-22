import { registerEntityMergeParticipant, type EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
import { AssistedSellingThread } from '../data/entities'

const PARTICIPANT_ID = 'assisted_selling.threads'

export async function previewAssistedSellingThreads(input: EntityMergeParticipantInput) {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const sourceCount = await input.em.count(AssistedSellingThread, { ...scope, customerId: input.sourceId })
  const survivorCount = await input.em.count(AssistedSellingThread, { ...scope, customerId: input.survivorId })
  return { participantId: PARTICIPANT_ID, label: 'assisted_selling.customerMerge.participantLabel', sourceCount, survivorCount, overlapCount: 0 }
}

export async function mergeAssistedSellingThreads(input: EntityMergeParticipantInput) {
  const moved = await input.em.nativeUpdate(AssistedSellingThread, {
    tenantId: input.tenantId, organizationId: input.organizationId, customerId: input.sourceId,
  }, { customerId: input.survivorId, updatedAt: new Date() })
  return { moved, deduplicated: 0 }
}

export function registerAssistedSellingCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({ id: PARTICIPANT_ID, entityId: 'customers:customer_entity', previewFeatures: ['assisted_selling.threads.view'], preview: previewAssistedSellingThreads, merge: mergeAssistedSellingThreads })
}
