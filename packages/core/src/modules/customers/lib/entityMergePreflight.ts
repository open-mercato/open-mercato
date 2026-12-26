import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  collectEntityMergePreflight, listEntityMergeParticipants,
  type EntityMergeParticipantInput, type EntityMergeCallerFeatureCheck,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { COMPANY_HIERARCHY_MAX_DEPTH, subtreeHeight, walkAncestors } from './companyHierarchy'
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

export async function companyMergeHierarchyBlockerCodes(input: EntityMergeParticipantInput): Promise<Array<'hierarchy_cycle' | 'hierarchy_too_deep'>> {
  const { em, tenantId, organizationId } = input
  const survivorId = input.survivorId.toLowerCase()
  const sourceId = input.sourceId.toLowerCase()
  const scope = { tenantId, organizationId }
  const rows = await em.execute<Array<{ entity_id: string; parent_company_id: string | null }>>(
    'select entity_id, parent_company_id from customer_companies where entity_id in (?, ?) and tenant_id = ? and organization_id = ?',
    [survivorId, sourceId, tenantId, organizationId],
  )
  const parentOf = (id: string) => rows.find((row) => row.entity_id.toLowerCase() === id)?.parent_company_id?.toLowerCase() ?? null
  const chain = (await walkAncestors(em, { companyId: survivorId, ...scope })).map((id) => id.toLowerCase())
  if (chain.indexOf(sourceId) > 1) return ['hierarchy_cycle']
  const newParent = parentOf(survivorId) === sourceId ? parentOf(sourceId) : parentOf(survivorId)
  const ancestors = newParent ? (await walkAncestors(em, { companyId: newParent, ...scope })).length : 0
  const height = Math.max(await subtreeHeight(em, { companyId: survivorId, ...scope }), await subtreeHeight(em, { companyId: sourceId, ...scope }))
  return ancestors + height > COMPANY_HIERARCHY_MAX_DEPTH ? ['hierarchy_too_deep'] : []
}

export async function customerMergePreflight(input: EntityMergeParticipantInput, kind: 'person' | 'company' = 'person') {
  const preflight = await collectEntityMergePreflight(input)
  if (kind === 'company') {
    for (const code of await companyMergeHierarchyBlockerCodes(input)) {
      preflight.blockers.push({ participantId: 'customers', code, label: `customers.merge.errors.${code}` })
    }
  }
  const registered = new Set(listEntityMergeParticipants(input.entityId).map((participant) => participant.id))
  if (CUSTOMER_MERGE_PARTICIPANTS.some((id) => !registered.has(id))) {
    preflight.blockers.push({ participantId: 'customers', code: 'participant_coverage_missing', label: 'customers.merge.errors.participant_coverage_missing' })
  }
  return preflight
}
