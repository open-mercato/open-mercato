export type DataExitAccessContext = {
  tenantId: string | null
  isSuperAdmin: boolean
  allowedOrganizationIds: string[] | null
}

export type DataExitRunScopeRef = {
  tenantId: string
  organizationId?: string | null
}

export function hasAccessToAllOrganizations(
  ctx: DataExitAccessContext,
  tenantOrganizationIds: readonly string[],
): boolean {
  if (ctx.isSuperAdmin || ctx.allowedOrganizationIds === null) return true
  if (ctx.allowedOrganizationIds.length === 0) return false
  const allowed = new Set(ctx.allowedOrganizationIds)
  return tenantOrganizationIds.every((organizationId) => allowed.has(organizationId))
}

export function canAccessRunScope(
  run: DataExitRunScopeRef,
  ctx: DataExitAccessContext,
  tenantOrganizationIds: readonly string[],
): boolean {
  if (ctx.isSuperAdmin) return true
  if (!ctx.tenantId || run.tenantId !== ctx.tenantId) return false
  if (run.organizationId) {
    return ctx.allowedOrganizationIds === null || ctx.allowedOrganizationIds.includes(run.organizationId)
  }
  return hasAccessToAllOrganizations(ctx, tenantOrganizationIds)
}

export function buildRunListFilter(
  ctx: DataExitAccessContext,
  tenantOrganizationIds: readonly string[],
): Record<string, unknown> | null {
  if (ctx.isSuperAdmin) return {}
  if (!ctx.tenantId) return null
  const allOrganizations = hasAccessToAllOrganizations(ctx, tenantOrganizationIds)
  const allowedIds = ctx.allowedOrganizationIds === null ? null : new Set(ctx.allowedOrganizationIds)
  const organizationIds = tenantOrganizationIds.filter((id) => !allowedIds || allowedIds.has(id))
  if (allOrganizations) {
    return {
      tenantId: ctx.tenantId,
      $or: [{ organizationId: null }, { organizationId: { $in: organizationIds } }],
    }
  }
  if (organizationIds.length === 0) return null
  return { tenantId: ctx.tenantId, organizationId: { $in: organizationIds } }
}

export function resolveTargetTenantId(
  requestedTenantId: string | null | undefined,
  ctx: DataExitAccessContext,
): string | null {
  if (requestedTenantId && requestedTenantId !== ctx.tenantId) {
    return ctx.isSuperAdmin ? requestedTenantId : null
  }
  return ctx.tenantId
}
