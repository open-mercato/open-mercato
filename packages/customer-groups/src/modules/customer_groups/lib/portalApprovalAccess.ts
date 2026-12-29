// The one portal visibility rule (spec §9 portal table): an approval is visible only inside the
// caller's company; a holder of the portal decide feature sees every request of that company,
// anyone else only the requests they made. The list turns it into a WHERE, the detail, decide
// and withdraw routes check single rows with the predicate.

export type PortalApprovalPrincipal = {
  tenantId: string
  organizationId: string
  customerEntityId: string
  customerUserId: string
  canDecide: boolean
}

export type PortalApprovalSubjectFacts = {
  customerId: string
  requestedBy: { actorType: 'customer_user' | 'staff_user'; actorId: string }
}

export function isApprovalVisibleToPortalPrincipal(
  principal: PortalApprovalPrincipal,
  approval: PortalApprovalSubjectFacts,
): boolean {
  if (approval.customerId !== principal.customerEntityId) return false
  if (principal.canDecide) return true
  return approval.requestedBy.actorType === 'customer_user' && approval.requestedBy.actorId === principal.customerUserId
}

export function buildPortalApprovalListWhere(principal: PortalApprovalPrincipal): Record<string, unknown> {
  const where: Record<string, unknown> = {
    tenantId: principal.tenantId,
    organizationId: principal.organizationId,
    customerId: principal.customerEntityId,
  }
  if (!principal.canDecide) {
    where.requestedByActorType = 'customer_user'
    where.requestedByActorId = principal.customerUserId
  }
  return where
}
