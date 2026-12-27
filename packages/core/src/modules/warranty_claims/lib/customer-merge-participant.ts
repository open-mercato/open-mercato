import {
  registerEntityMergeParticipant,
  type EntityMergeParticipantInput,
  type EntityMergeParticipantPreview,
  type EntityMergeParticipantResult,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { WarrantyClaim, WarrantyClaimRegistration } from '../data/entities'

const PARTICIPANT_ID = 'warranty_claims.customer'
const LABEL = 'warranty_claims.customerMerge.participantLabel'
const entities = [WarrantyClaim, WarrantyClaimRegistration] as const

export async function previewWarrantyCustomerReferences(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreview> {
  let sourceCount = 0
  let survivorCount = 0
  for (const entity of entities) {
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId, deletedAt: null }
    sourceCount += await input.em.count<WarrantyClaim | WarrantyClaimRegistration>(entity, { ...scope, customerId: input.sourceId })
    survivorCount += await input.em.count<WarrantyClaim | WarrantyClaimRegistration>(entity, { ...scope, customerId: input.survivorId })
  }
  return { participantId: PARTICIPANT_ID, label: LABEL, sourceCount, survivorCount, overlapCount: 0 }
}

export async function mergeWarrantyCustomerReferences(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantResult> {
  let moved = 0
  for (const entity of entities) {
    moved += await input.em.nativeUpdate<WarrantyClaim | WarrantyClaimRegistration>(entity, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      customerId: input.sourceId,
    }, { customerId: input.survivorId, updatedAt: new Date() })
  }
  return { moved, deduplicated: 0 }
}

export function registerWarrantyCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID,
    entityId: 'customers:customer_entity',
    previewFeatures: ['warranty_claims.claim.view'],
    preview: previewWarrantyCustomerReferences,
    merge: mergeWarrantyCustomerReferences,
  })
}
