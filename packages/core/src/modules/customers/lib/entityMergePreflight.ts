import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  collectEntityMergePreflight, listEntityMergeParticipants,
  type EntityMergeParticipantInput, type EntityMergeCallerFeatureCheck,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { resolveAuthActorId } from './interactionRequestContext'

export const CUSTOMER_MERGE_PARTICIPANTS = [
  'sales.customer-documents', 'documents.customer-links', 'attachments.customer-records',
  'messages.customer-objects', 'workflows.customer-task-bindings', 'communication_channels.contact-person',
  'cart.customer', 'staff.customer-refs', 'warranty_claims.customer', 'catalog.customer-prices',
  'customer_groups.memberships', 'translations.entity', 'customer_accounts.portal-users', 'integrations.external-mappings',
] as const

export function customerMergeFeatureCheck(ctx: CommandRuntimeContext, organizationId: string): EntityMergeCallerFeatureCheck {
  return async (required) => {
    if (!required.length) return true
    if (!ctx.auth || !ctx.container.hasRegistration('rbacService')) return false
    const rbac = ctx.container.resolve('rbacService') as RbacService
    return rbac.userHasAllFeatures(resolveAuthActorId(ctx.auth), [...required], { tenantId: ctx.auth.tenantId, organizationId })
  }
}

export async function customerMergePreflight(input: EntityMergeParticipantInput) {
  const preflight = await collectEntityMergePreflight(input)
  const registered = new Set(listEntityMergeParticipants(input.entityId).map((participant) => participant.id))
  if (CUSTOMER_MERGE_PARTICIPANTS.some((id) => !registered.has(id))) {
    preflight.blockers.push({ participantId: 'customers', code: 'participant_coverage_missing', label: 'customers.merge.errors.participant_coverage_missing' })
  }
  return preflight
}
