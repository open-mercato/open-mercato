import { registerEntityMergeParticipant, type EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ExternalConversation } from '../data/entities'

const PARTICIPANT_ID = 'communication_channels.contact-person'

export async function previewConversationCustomerReferences(input: EntityMergeParticipantInput) {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const rows = await findWithDecryption(input.em, ExternalConversation, { ...scope, contactPersonId: { $in: [input.sourceId, input.survivorId] } }, { fields: ['id', 'contactPersonId'] }, scope)
  return { participantId: PARTICIPANT_ID, label: 'communication_channels.customerMerge.participantLabel', sourceCount: rows.filter((row) => row.contactPersonId === input.sourceId).length, survivorCount: rows.filter((row) => row.contactPersonId === input.survivorId).length, overlapCount: 0 }
}

export async function mergeConversationCustomerReferences(input: EntityMergeParticipantInput) {
  const moved = await input.em.nativeUpdate(ExternalConversation, { tenantId: input.tenantId, organizationId: input.organizationId, contactPersonId: input.sourceId }, { contactPersonId: input.survivorId, updatedAt: new Date() })
  return { moved, deduplicated: 0 }
}

export function registerConversationCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({ id: PARTICIPANT_ID, entityId: 'customers:customer_entity', previewFeatures: ['communication_channels.admin'], preview: previewConversationCustomerReferences, merge: mergeConversationCustomerReferences })
}
