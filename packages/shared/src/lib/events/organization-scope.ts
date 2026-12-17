type OrganizationEventSource = {
  tenantId?: string | null
  organizationId?: string | null
}

/** Project a producer's verified scope without forwarding the entity or widening an incomplete pair to its tenant. */
export function organizationEventScope(source: OrganizationEventSource | null | undefined) {
  const tenantId = source?.tenantId
  const organizationId = source?.organizationId
  return typeof tenantId === 'string' && tenantId.trim() && typeof organizationId === 'string' && organizationId.trim()
    ? { tenantId, organizationId }
    : { tenantId: null, organizationId: null }
}

/** Preserve a derived event's routing only if its data belongs to the verified subscriber scope. */
export function matchingOrganizationEventScope(
  source: OrganizationEventSource,
  event: OrganizationEventSource,
) {
  if (hasDatabaseInferredTenant(source)) return organizationEventScope(null)
  const matches = source.tenantId === event.tenantId && source.organizationId === event.organizationId
  return organizationEventScope(matches ? source : null)
}

/** @internal Events job envelope version whose producer marks database-inferred tenants. */
export const eventScopeProvenanceVersion = 1

/** @internal Marks a tenant that lacks proven producer scope, including a database-inferred tenant. */
export const databaseTenantInferred = { databaseTenantInferred: true } as const

/** @internal Read only from emit options or subscriber context, never the event payload. */
export function hasDatabaseInferredTenant(envelope: unknown): boolean {
  return typeof envelope === 'object' && envelope !== null
    && 'databaseTenantInferred' in envelope && envelope.databaseTenantInferred === true
}
