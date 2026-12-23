export type DetailTenantAuthScope = {
  tenantId?: string | null
  isSuperAdmin?: boolean
}

export type DetailTenantScopeResult<TWhere extends Record<string, unknown>> =
  | { allowed: true; tenantId: string | null; where: TWhere & { tenantId?: string } }
  | { allowed: false; tenantId: null; where: null }

function normalizeTenantId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Resolve a structural tenant WHERE filter for detail/lookup queries.
 *
 * - Principals with a non-empty `tenantId` always get `{ ...baseWhere, tenantId }`.
 * - Only explicit `isSuperAdmin === true` principals with no `tenantId` may query without a tenant filter.
 * - All other principals with missing/null/blank `tenantId` are denied before any DB read or decryption.
 */
export function resolveDetailTenantScope<TWhere extends Record<string, unknown>>(
  baseWhere: TWhere,
  auth: DetailTenantAuthScope | null | undefined,
): DetailTenantScopeResult<TWhere> {
  const tenantId = normalizeTenantId(auth?.tenantId)

  if (tenantId) {
    return { allowed: true, tenantId, where: { ...baseWhere, tenantId } }
  }

  if (auth?.isSuperAdmin === true) {
    return { allowed: true, tenantId: null, where: { ...baseWhere } }
  }

  return { allowed: false, tenantId: null, where: null }
}
