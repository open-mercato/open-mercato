import {
  registerEntityMergeParticipant,
  type EntityMergeParticipantInput,
  type EntityMergeParticipantPreflight,
  type EntityMergeParticipantPreview,
  type EntityMergeParticipantResult,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { CustomerCreditAccount, CustomerGroupMembership, CustomerPurchaseApproval } from '../data/entities'

const PARTICIPANT_ID = 'customer_groups.memberships'
const LABEL = 'customer_groups.customerMerge.participantLabel'

export async function previewCustomerGroupMemberships(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreview> {
  const scope = { tenantId: input.tenantId, $or: [{ organizationId: input.organizationId }, { organizationId: null }], deletedAt: null }
  const sourceCount = await input.em.count(CustomerGroupMembership, { ...scope, customerId: input.sourceId })
  const survivorCount = await input.em.count(CustomerGroupMembership, { ...scope, customerId: input.survivorId })
  const overlaps = await input.em.execute<Array<{ id: string }>>(`
    select source.id from customer_group_memberships source
    where source.tenant_id = ? and (source.organization_id = ? or source.organization_id is null)
      and source.customer_id = ? and source.deleted_at is null
      and exists (select 1 from customer_group_memberships target
        where target.tenant_id = source.tenant_id and target.group_id = source.group_id
          and (target.organization_id = ? or target.organization_id is null)
          and target.customer_id = ? and target.deleted_at is null)
  `, [input.tenantId, input.organizationId, input.sourceId, input.organizationId, input.survivorId])
  return { participantId: PARTICIPANT_ID, label: LABEL, sourceCount, survivorCount, overlapCount: overlaps.length }
}

export async function preflightCustomerCreditAccounts(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreflight> {
  const accounts = await input.em.count(CustomerCreditAccount, {
    tenantId: input.tenantId, organizationId: input.organizationId, customerId: input.sourceId, deletedAt: null,
  })
  const blockers = accounts > 0
    ? [{ participantId: PARTICIPANT_ID, code: 'customer_groups.credit_account', label: 'customer_groups.customerMerge.creditAccount' }]
    : []
  return { blockers, confirmations: [], choices: [], notes: [] }
}

export async function mergeCustomerGroupMemberships(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantResult> {
  const duplicates = await input.em.execute<Array<{ id: string }>>(`
    update customer_group_memberships source set deleted_at = now(), updated_at = now()
    where source.tenant_id = ? and (source.organization_id = ? or source.organization_id is null)
      and source.customer_id = ? and source.deleted_at is null
      and exists (select 1 from customer_group_memberships target
        where target.tenant_id = source.tenant_id and target.group_id = source.group_id
          and (target.organization_id = ? or target.organization_id is null)
          and target.customer_id = ? and target.deleted_at is null)
    returning source.id
  `, [input.tenantId, input.organizationId, input.sourceId, input.organizationId, input.survivorId])
  const moved = await input.em.nativeUpdate(CustomerGroupMembership, {
    tenantId: input.tenantId,
    $or: [{ organizationId: input.organizationId }, { organizationId: null }],
    customerId: input.sourceId,
  }, { customerId: input.survivorId, updatedAt: new Date() })
  await input.em.nativeUpdate(CustomerPurchaseApproval, {
    tenantId: input.tenantId, organizationId: input.organizationId, customerId: input.sourceId,
  }, { customerId: input.survivorId, updatedAt: new Date() })
  return { moved: moved - duplicates.length, deduplicated: duplicates.length }
}

export function registerCustomerGroupMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID,
    entityId: 'customers:customer_entity',
    previewFeatures: ['customer_groups.memberships.view'],
    preview: previewCustomerGroupMemberships,
    preflight: preflightCustomerCreditAccounts,
    merge: mergeCustomerGroupMemberships,
  })
}
