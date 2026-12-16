import {
  registerEntityMergeParticipant,
  type EntityMergeParticipantInput,
  type EntityMergeParticipantPreview,
  type EntityMergeParticipantResult,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { StaffTimeEntry, StaffTimeProject, StaffTimeTask, StaffTimeReport } from '../data/entities'

const PARTICIPANT_ID = 'staff.customer-refs'
const LABEL = 'staff.customerMerge.participantLabel'
const entities = [StaffTimeEntry, StaffTimeProject, StaffTimeTask, StaffTimeReport] as const

export async function previewStaffCustomerReferences(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreview> {
  let sourceCount = 0
  let survivorCount = 0
  for (const entity of entities) {
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId, deletedAt: null }
    sourceCount += await input.em.count<StaffTimeEntry | StaffTimeProject | StaffTimeTask | StaffTimeReport>(entity, { ...scope, customerId: input.sourceId })
    survivorCount += await input.em.count<StaffTimeEntry | StaffTimeProject | StaffTimeTask | StaffTimeReport>(entity, { ...scope, customerId: input.survivorId })
  }
  return { participantId: PARTICIPANT_ID, label: LABEL, sourceCount, survivorCount, overlapCount: 0 }
}

export async function mergeStaffCustomerReferences(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantResult> {
  let moved = 0
  for (const entity of entities) {
    moved += await input.em.nativeUpdate<StaffTimeEntry | StaffTimeProject | StaffTimeTask | StaffTimeReport>(entity, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      customerId: input.sourceId,
    }, { customerId: input.survivorId, updatedAt: new Date() })
  }
  return { moved, deduplicated: 0 }
}

export function registerStaffCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID,
    entityId: 'customers:customer_entity',
    previewFeatures: ['staff.timesheets.manage_all'],
    preview: previewStaffCustomerReferences,
    merge: mergeStaffCustomerReferences,
  })
}
