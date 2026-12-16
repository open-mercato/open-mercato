import {
  registerEntityMergeParticipant,
  type EntityMergeParticipantInput,
  type EntityMergeParticipantPreflight,
  type EntityMergeParticipantPreview,
  type EntityMergeParticipantResult,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CustomerUser, CustomerUserInvitation } from '../data/entities'

const PARTICIPANT_ID = 'customer_accounts.portal-users'
const LABEL = 'customer_accounts.customerMerge.participantLabel'
const CONFIRMATION = 'customer_accounts.portal_transfer'

async function liveAccountCount(input: EntityMergeParticipantInput, customerId: string): Promise<number> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const links = [{ customerEntityId: customerId }, { personEntityId: customerId }]
  const users = await input.em.count(CustomerUser, { ...scope, $or: links, deletedAt: null })
  const invitations = await input.em.count(CustomerUserInvitation, {
    ...scope, $or: links, acceptedAt: null, cancelledAt: null, expiresAt: { $gt: new Date() },
  })
  return users + invitations
}

export async function previewCustomerPortalUsers(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreview> {
  const sourceCount = await liveAccountCount(input, input.sourceId)
  const survivorCount = await liveAccountCount(input, input.survivorId)
  return { participantId: PARTICIPANT_ID, label: LABEL, sourceCount, survivorCount, overlapCount: Math.min(sourceCount, survivorCount) }
}

export async function preflightCustomerPortalUsers(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreflight> {
  const { sourceCount, survivorCount } = await previewCustomerPortalUsers(input)
  const result: EntityMergeParticipantPreflight = { blockers: [], confirmations: [], choices: [], notes: [] }
  if (sourceCount > 0 && survivorCount > 0) {
    result.blockers.push({ participantId: PARTICIPANT_ID, code: 'customer_accounts.both_linked', label: 'customer_accounts.customerMerge.bothLinked' })
  } else if (sourceCount > 0) {
    result.confirmations.push({ participantId: PARTICIPANT_ID, code: CONFIRMATION, label: 'customer_accounts.customerMerge.confirmTransfer' })
  }
  return result
}

export async function mergeCustomerPortalUsers(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantResult> {
  const preflight = await preflightCustomerPortalUsers(input)
  if (preflight.blockers.length > 0) throw new CrudHttpError(409, { code: 'merge_blocked', blockers: preflight.blockers })
  if (preflight.confirmations.length > 0 && !input.decisionContext?.confirmations.includes(CONFIRMATION)) {
    throw new CrudHttpError(422, { code: 'merge_confirmation_required', confirmations: preflight.confirmations })
  }
  let moved = 0
  for (const table of ['customer_users', 'customer_user_invitations'] as const) {
    const timestamp = table === 'customer_users' ? ', updated_at = now()' : ''
    const liveRows = table === 'customer_users'
      ? 'deleted_at is null'
      : 'accepted_at is null and cancelled_at is null and expires_at > now()'
    const rows = await input.em.execute<Array<{ id: string }>>(`
      update ${table}
      set customer_entity_id = case when customer_entity_id = ? then ? else customer_entity_id end,
          person_entity_id = case when person_entity_id = ? then ? else person_entity_id end${timestamp}
      where tenant_id = ? and organization_id = ? and ${liveRows} and (customer_entity_id = ? or person_entity_id = ?)
      returning id
    `, [input.sourceId, input.survivorId, input.sourceId, input.survivorId,
      input.tenantId, input.organizationId, input.sourceId, input.sourceId])
    moved += rows.length
  }
  return { moved, deduplicated: 0 }
}

export function registerCustomerPortalMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID,
    entityId: 'customers:customer_entity',
    previewFeatures: ['customer_accounts.view'],
    preview: previewCustomerPortalUsers,
    preflight: preflightCustomerPortalUsers,
    merge: mergeCustomerPortalUsers,
  })
}
