import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'

export type DetailReadScope = {
  tenantId: string
  /** Matches the organization scope the list query itself used. */
  organizationFilter: string | { $in: string[] } | null
  /**
   * Fallback organization for decryption only. `decryptEntitiesWithFallbackScope`
   * prefers each record's own tenant/organization and consults this only when the
   * record carries none, so a single value stays correct for multi-org reads.
   */
  decryptionOrganizationId: string | null
}

type DetailReadScopeContext = {
  auth?: { tenantId?: string | null; orgId?: string | null } | null
  organizationIds?: string[] | null
  selectedOrganizationId?: string | null
  organizationScope?: OrganizationScope | null
}

/**
 * Resolves the scope for an `afterList` detail re-fetch (the decryption pass).
 *
 * The list query is scoped by the full `organizationIds` array, so re-fetching by
 * a single organization silently drops decrypted fields for a multi-org user who
 * has not selected one. Returns null when no scope can be established, so callers
 * fail closed rather than reading across the tenant.
 */
export function resolveDetailReadScope(ctx: DetailReadScopeContext): DetailReadScope | null {
  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId || ctx.organizationIds?.length === 0) return null
  const organizationScope = ctx.organizationScope
  if (organizationScope && (organizationScope.tenantId !== tenantId
    || organizationScope.selectionRejected
    || organizationScope.allowedIds?.length === 0
    || organizationScope.filterIds?.length === 0)) return null

  const scopedOrganizationIds = Array.isArray(ctx.organizationIds) && ctx.organizationIds.length
    ? Array.from(new Set(ctx.organizationIds))
    : null
  const singleOrganizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  if (!scopedOrganizationIds && !singleOrganizationId) {
    if (!organizationScope
      || ctx.organizationIds !== null
      || ctx.selectedOrganizationId !== null
      || organizationScope.selectedId !== null
      || organizationScope.allowedIds !== null
      || organizationScope.filterIds !== null) return null
    return { tenantId, organizationFilter: null, decryptionOrganizationId: null }
  }

  return {
    tenantId,
    organizationFilter: scopedOrganizationIds
      ? { $in: scopedOrganizationIds }
      : (singleOrganizationId as string),
    decryptionOrganizationId: singleOrganizationId,
  }
}
